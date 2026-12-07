// exec.js —— 对应 Go 文件：internal/runner/exec.go
//
// 文件作用与职责边界：
// 负责 Runner 执行单个沙箱命令（`executeSandboxProcess`）或宿主机子进程（`executeProcess`）的完整生命周期：
// 流式采集 stdout/stderr 与协议观察事件、按批幂等上报控制面、维持任务租约续期与控制面取消响应、
// 按独立进程组终止子进程树，以及汇总任务最终退出码与可见输出。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Mutex` 在单线程 JS 中直接略去；
// - Go 的 `goroutine` + `select` 事件循环（输出管道、租约续期、控制面兜底轮询、WebSocket 取消信号）
//   以 `async/await`、定时器与 `Promise` 表达；
// - Go 的 `(d *Daemon)` 跨文件方法挂载在 `Daemon.prototype` 上。

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const readline = require("node:readline");

const {
  RunnerTaskFailed,
  RunnerTaskSuccess,
  RunnerTaskCanceled,
  RunnerTaskDesiredCancel,
  RunnerTaskEvent,
} = require("../domain/runner.js");
const { TelemetryEvent } = require("../domain/run.js");
const { NewProtocolObserver } = require("../runtime/protocol.js");
const { ErrUnauthorized } = require("./client.js");
const { Daemon } = require("./daemon.js");

const eventFlushInterval = 500;
const resultTailBytes = 32 << 10;
const cancelGrace = 10 * 1000;
const leaseRenewInterval = 30 * 1000;
const controlFallbackInterval = 1000;

/**
 * Runner 任务输出事件批量缓冲与上报器（对应 Go `eventBatcher` 结构体）。
 * 服务端按 `(task_id, seq)` 去重，因此上报失败的批次会放回队首随下次刷新重试。
 */
class eventBatcher {
  /**
   * 创建事件批量缓冲器，按 Go 零值初始化字段。
   *
   * @param {Partial<eventBatcher>} [init={}] 可选初始字段值。
   * @returns {eventBatcher} 新的 `eventBatcher` 实例。
   */
  constructor(init = {}) {
    this.taskID = init.taskID ?? "";
    this.client = init.client ?? null;
    this.seq = init.seq ?? 0;
    this.size = init.size ?? 0;
    this.buf = init.buf ?? [];
    this.tail = init.tail ?? [];
    this.observer = init.observer ?? null;
  }

  /**
   * 追加一条带递增序号和 UTC 时间戳的任务事件到发送缓冲区。
   * 使用场景：记录 stdout/stderr/system/observation 事件。
   *
   * @param {string} typ 事件类型（`"stdout"` / `"stderr"` / `"system"` / `"observation"`）。
   * @param {string} data 事件文本载荷。
   * @returns {void} 无返回值。
   */
  add(typ, data) {
    this.seq += 1;
    this.buf.push(new RunnerTaskEvent({ Seq: this.seq, Type: typ, Data: data, Ts: new Date() }));
    this.size += Buffer.byteLength(data, "utf8");
    if (typ === "stdout") {
      this.tail.push(data);
    }
  }

  /**
   * 写入单行进程输出并在存在协议观察器时转发给 `ProtocolObserver.Handle`。
   * 使用场景：管道读取回调与沙箱 `EventSink` 回调。
   *
   * @param {string} typ 事件类型。
   * @param {string} line 单行文本，空串忽略。
   * @returns {void} 无返回值。
   */
  addLine(typ, line) {
    if (line === "") {
      return;
    }
    this.add(typ, line);
    if (this.observer != null && (typ === "stdout" || typ === "stderr")) {
      const level = typ === "stderr" ? "error" : "info";
      this.observer.Handle(
        new TelemetryEvent({
          Category: "process",
          Name: "process." + typ,
          Phase: "progress",
          Level: level,
          Message: line,
          Timestamp: new Date(),
        })
      );
    }
  }

  /**
   * 将结构化 `TelemetryEvent` 序列化为 JSON 并作为 `"observation"` 事件入队（跳过普通 `process.stdout`）。
   * 使用场景：协议观察器解析出结构化事件或进程启停遥测时调用。
   *
   * @param {TelemetryEvent} event 遥测事件对象。
   * @returns {void} 无返回值。
   */
  addObservation(event) {
    // 纯 stdout 已通过原始 runner 通道传输；服务端会将非协议行转为进程观察事件，JSONL 帧归一化后丢弃。
    if (event.Name === "process.stdout") {
      return;
    }
    if (event.Timestamp == null) {
      event.Timestamp = new Date();
    }
    let raw;
    try {
      raw = JSON.stringify(event);
    } catch (err) {
      this.add("system", "encode observation: " + err.message);
      return;
    }
    this.add("observation", raw);
  }

  /**
   * 通知协议观察器命令已结束，冲刷尾部的缓冲状态。
   * 使用场景：子进程或沙箱执行退出后、最后一次 `flush` 前调用。
   *
   * @param {boolean} success 执行是否成功。
   * @returns {void} 无返回值。
   */
  finalizeProtocol(success) {
    if (this.observer != null) {
      this.observer.Finalize(success);
    }
  }

  /**
   * 将当前缓冲事件批量发送到控制面；发送失败时重新放回队列头部等待下次幂等重试。
   * 使用场景：定时刷新以及任务结束前最终落盘。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @returns {void} 无返回值。
   */
  flush(ctx) {
    const pending = this.buf;
    this.buf = [];
    this.size = 0;
    if (pending.length === 0) {
      return;
    }
    try {
      this.client.SendEvents(ctx, this.taskID, pending);
    } catch {
      // 发送失败放回队首；依赖 (task_id, seq) 幂等去重。
      this.buf = [...pending, ...this.buf];
      this.size = 0;
      for (const ev of this.buf) {
        this.size += Buffer.byteLength(ev.Data ?? "", "utf8");
      }
    }
  }

  /**
   * 返回拼接后的 stdout 尾部文本（最多保留 `resultTailBytes` 字节）。
   * 使用场景：进程结束后作为 `taskResult` 的原始回退文本。
   *
   * @returns {string} 截断后的 stdout 尾部字符串。
   */
  result() {
    let joined = this.tail.join("\n");
    if (Buffer.byteLength(joined, "utf8") > resultTailBytes) {
      const buf = Buffer.from(joined, "utf8");
      joined = buf.subarray(buf.length - resultTailBytes).toString("utf8");
    }
    return joined;
  }

  /**
   * 读取协议观察器提取的最终可见输出文本。
   * 使用场景：`taskResult` 优先选取结构化协议结果。
   *
   * @returns {string} 去首尾空白的可见输出文本。
   */
  visibleOutput() {
    if (this.observer == null) {
      return "";
    }
    return (this.observer.VisibleOutput() ?? "").trim();
  }

  /**
   * 构造上报给控制面的任务结果文本：优先协议可见输出（超限时头部截断并附带字节数提示），否则回退原始输出尾部。
   * 使用场景：`executeSandboxProcess` 与 `executeProcess` 组装 `execResult.result`。
   *
   * @param {string} rawFallback 原始 stdout 回退文本。
   * @returns {string} 任务结果摘要文本。
   */
  taskResult(rawFallback) {
    const text = this.visibleOutput();
    if (text !== "") {
      const buf = Buffer.from(text, "utf8");
      if (buf.length <= resultTailBytes) {
        return text;
      }
      return buf.subarray(0, resultTailBytes).toString("utf8") + `\n… [output truncated, ${buf.length} bytes]`;
    }
    return tailString(rawFallback, resultTailBytes);
  }
}

/**
 * 截取字符串末尾不超过 `limit` 字节的尾部子串。
 * 使用场景：`taskResult` 限制回退输出体积。
 *
 * @param {string} value 原始字符串。
 * @param {number} limit 最大字节数。
 * @returns {string} 截断后的尾部字符串。
 */
function tailString(value, limit) {
  const buf = Buffer.from(value ?? "", "utf8");
  if (buf.length <= limit) {
    return value ?? "";
  }
  return buf.subarray(buf.length - limit).toString("utf8");
}

/**
 * 为指定任务创建事件批量上报器，若任务包含 `Invocation` 则同时初始化对应执行器的协议观察器。
 * 使用场景：`executeSandboxProcess`、`executeProcess` 与 `executeMock` 启动前调用。
 *
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @param {Object} client 控制面客户端（`Client`）。
 * @returns {eventBatcher} 初始化后的事件批量上报器。
 */
function newEventBatcher(task, client) {
  const b = new eventBatcher({ taskID: task.ID, client });
  if (task.Invocation != null) {
    b.observer = NewProtocolObserver(task.Invocation.Executor, (ev) => b.addObservation(ev));
  }
  return b;
}

/**
 * 任务执行结果对象（对应 Go `execResult` 结构体），用于汇总并上报给控制面。
 */
class execResult {
  /**
   * 创建执行结果对象，按 Go 零值初始化字段。
   *
   * @param {Partial<execResult>} [init={}] 可选初始字段值。
   * @returns {execResult} 新的 `execResult` 实例。
   */
  constructor(init = {}) {
    this.status = init.status ?? "";
    this.exitCode = init.exitCode ?? 0;
    this.result = init.result ?? "";
    this.errMsg = init.errMsg ?? "";
    this.outputs = init.outputs ?? null;
  }
}

/**
 * 在执行机沙箱中运行预编译命令，同时维持任务租约续期、监听控制面取消信号并流式回传事件。
 * 使用场景：任务绑定了沙箱（local / bwrap / seatbelt / docker）时由 `executeTerminal` 或 `executeInvocation` 调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @param {Object} sandbox 沙箱实例（`runtime.Sandbox`）。
 * @param {Object} command 命令规格对象（`runtime.CommandSpec`）。
 * @returns {Promise<execResult>} 异步返回最终执行结果。
 */
Daemon.prototype.executeSandboxProcess = async function executeSandboxProcess(ctx, task, sandbox, command) {
  const { taskLeaseManaged } = require("./task_lease.js");
  const batcher = newEventBatcher(task, this.client);
  try {
    this.client.StartTask(ctx, task.ID);
  } catch (err) {
    return new execResult({ status: RunnerTaskFailed, errMsg: `start: ${err.message}` });
  }
  const execController = new AbortController();
  let canceled = false;
  const triggerCancel = (reasonText) => {
    if (canceled) {
      return;
    }
    canceled = true;
    if (reasonText) {
      batcher.addLine("system", reasonText);
    }
    execController.abort(new Error(reasonText || "runner stopped"));
  };

  const onCtxAbort = () => triggerCancel("");
  if (ctx) {
    if (ctx.aborted) {
      onCtxAbort();
    } else {
      ctx.addEventListener("abort", onCtxAbort, { once: true });
    }
  }

  const sink = (event) => {
    if (event.Name === "process.stdout") {
      batcher.addLine("stdout", event.Message);
    } else if (event.Name === "process.stderr") {
      batcher.addLine("stderr", event.Message);
    } else {
      batcher.addObservation(event);
      batcher.addLine("system", event.Message);
    }
  };

  const flushTimer = setInterval(() => batcher.flush(ctx), eventFlushInterval);
  const renewTimer = setInterval(() => {
    if (taskLeaseManaged(ctx)) {
      return;
    }
    try {
      const resp = this.client.RenewLease(ctx, task.ID);
      if (resp != null && (resp.DesiredState ?? "").toLowerCase() === RunnerTaskDesiredCancel.toLowerCase()) {
        triggerCancel("cancel requested by platform");
      }
    } catch {
      // 忽略单次续期网络错误，等待下个周期重试。
    }
  }, leaseRenewInterval);
  const controlTimer = setInterval(() => {
    try {
      const resp = this.client.TaskControl(ctx, task.ID);
      if (resp != null && (resp.DesiredState ?? "").toLowerCase() === RunnerTaskDesiredCancel.toLowerCase()) {
        triggerCancel("cancel requested by platform");
      }
    } catch {
      // 忽略单次控制轮询错误。
    }
  }, controlFallbackInterval);

  const unsubscribeControl =
    typeof this.onTaskControl === "function"
      ? this.onTaskControl(task.ID, (desiredState) => {
          if ((desiredState ?? "").toLowerCase() === RunnerTaskDesiredCancel.toLowerCase()) {
            triggerCancel("cancel requested by platform");
          }
        })
      : () => {};

  try {
    let output = "";
    let execErr = null;
    try {
      output = await Promise.resolve(sandbox.Exec(execController.signal, command, sink));
    } catch (err) {
      execErr = err;
      output = err?.output ?? "";
    }
    batcher.finalizeProtocol(execErr == null);
    batcher.flush(null);
    const result = new execResult({ result: batcher.taskResult(output) });
    if (canceled) {
      result.status = RunnerTaskCanceled;
      result.errMsg = "runner stopped";
      return result;
    }
    result.exitCode = exitCode(execErr);
    if (execErr != null) {
      result.status = RunnerTaskFailed;
      result.errMsg = execErr.message;
    } else {
      result.status = RunnerTaskSuccess;
    }
    return result;
  } finally {
    clearInterval(flushTimer);
    clearInterval(renewTimer);
    clearInterval(controlTimer);
    unsubscribeControl();
    if (ctx) {
      ctx.removeEventListener("abort", onCtxAbort);
    }
    execController.abort();
  }
};

/**
 * 在独立进程组中直接启动宿主机子进程，流式采集输出、维护租约与取消控制，并在取消时终止整棵进程树。
 * 使用场景：任务未配置沙箱时直接在本机执行 CLI 或脚本命令。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @param {string[]} argv 可执行文件与参数列表。
 * @param {...Object.<string, string>} extraEnv 额外注入的任务作用域环境变量映射。
 * @returns {Promise<execResult>} 异步返回最终执行结果。
 */
Daemon.prototype.executeProcess = async function executeProcess(ctx, task, argv, ...extraEnv) {
  const { taskLeaseManaged } = require("./task_lease.js");
  const batcher = newEventBatcher(task, this.client);
  try {
    this.client.StartTask(ctx, task.ID);
  } catch (err) {
    if (err === ErrUnauthorized) {
      return new execResult({ status: RunnerTaskFailed, errMsg: "runner session rejected" });
    }
    return new execResult({ status: RunnerTaskFailed, errMsg: `start: ${err.message}` });
  }

  const dir = this.taskWorkspace(task);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  } catch (err) {
    return new execResult({ status: RunnerTaskFailed, errMsg: `workspace ${dir}: ${err.message}` });
  }

  let envPairs = Object.entries(process.env).map(([k, v]) => `${k}=${v ?? ""}`);
  for (const envMap of extraEnv) {
    for (const [key, value] of Object.entries(envMap ?? {})) {
      envPairs = upsertProcessEnv(envPairs, key, value);
    }
  }
  const envObj = {};
  for (const kv of envPairs) {
    const idx = kv.indexOf("=");
    if (idx >= 0) {
      envObj[kv.slice(0, idx)] = kv.slice(idx + 1);
    }
  }

  const spawnOpts = {
    cwd: dir,
    env: envObj,
    stdio: ["ignore", "pipe", "pipe"],
  };
  setProcessGroup(spawnOpts);

  let child;
  try {
    child = spawn(argv[0], argv.slice(1), spawnOpts);
  } catch (err) {
    return new execResult({ status: RunnerTaskFailed, errMsg: `spawn ${argv[0]}: ${err.message}` });
  }

  const pid = child.pid ?? 0;
  batcher.addLine("system", `spawned pid=${pid} workspace=${dir}`);
  batcher.addObservation(
    new TelemetryEvent({
      Category: "process",
      Name: "process.started",
      Phase: "start",
      Message: `spawned pid=${pid} workspace=${dir}`,
    })
  );

  let processExited = false;
  let resolveProcessDone;
  const processDone = new Promise((resolve) => {
    resolveProcessDone = resolve;
  });

  const stdoutDone = streamPipe(child.stdout, "stdout", batcher);
  const stderrDone = streamPipe(child.stderr, "stderr", batcher);
  const exitPromise = new Promise((resolve) => {
    child.once("error", (err) => resolve({ err }));
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve({ err: null });
      } else {
        const exitErr = new Error(signal ? `signal: ${signal}` : `exit status ${code}`);
        exitErr.exitCode = code ?? -1;
        resolve({ err: exitErr });
      }
    });
  });

  let processErr = null;
  Promise.all([stdoutDone, stderrDone, exitPromise]).then(([, , outcome]) => {
    processErr = outcome.err;
    processExited = true;
    resolveProcessDone();
  });

  let canceled = false;
  let unauthorizedAbort = false;
  let resolveUnauthorized;
  const unauthorizedPromise = new Promise((resolve) => {
    resolveUnauthorized = resolve;
  });

  const triggerCancel = (reasonText) => {
    if (canceled) {
      return;
    }
    canceled = true;
    if (reasonText) {
      batcher.addLine("system", reasonText);
    }
    terminateProcessGroup(child, processDone, () => processExited);
  };

  const onCtxAbort = () => triggerCancel("");
  if (ctx) {
    if (ctx.aborted) {
      onCtxAbort();
    } else {
      ctx.addEventListener("abort", onCtxAbort, { once: true });
    }
  }

  const flushTimer = setInterval(() => batcher.flush(ctx), eventFlushInterval);
  const renewTimer = setInterval(() => {
    if (taskLeaseManaged(ctx)) {
      return;
    }
    try {
      const resp = this.client.RenewLease(ctx, task.ID);
      if (resp != null && (resp.DesiredState ?? "").toLowerCase() === RunnerTaskDesiredCancel.toLowerCase()) {
        triggerCancel("cancel requested by platform");
      }
    } catch (err) {
      if (err === ErrUnauthorized) {
        unauthorizedAbort = true;
        resolveUnauthorized();
      }
    }
  }, leaseRenewInterval);
  const controlTimer = setInterval(() => {
    try {
      const resp = this.client.TaskControl(ctx, task.ID);
      if (resp != null && (resp.DesiredState ?? "").toLowerCase() === RunnerTaskDesiredCancel.toLowerCase()) {
        triggerCancel("cancel requested by platform");
      }
    } catch (err) {
      if (err === ErrUnauthorized) {
        unauthorizedAbort = true;
        resolveUnauthorized();
      }
    }
  }, controlFallbackInterval);

  const unsubscribeControl =
    typeof this.onTaskControl === "function"
      ? this.onTaskControl(task.ID, (desiredState) => {
          if ((desiredState ?? "").toLowerCase() === RunnerTaskDesiredCancel.toLowerCase()) {
            triggerCancel("cancel requested by platform");
          }
        })
      : () => {};

  try {
    await Promise.race([processDone, unauthorizedPromise]);
    if (unauthorizedAbort) {
      return new execResult({ status: RunnerTaskFailed, errMsg: "runner session rejected" });
    }
    const err = canceled ? null : processErr;
    const code = exitCode(err);
    const level = err != null ? "error" : "info";
    batcher.addObservation(
      new TelemetryEvent({
        Category: "process",
        Name: "process.finished",
        Phase: "finish",
        Level: level,
        Message: `executor exited ${code}`,
        Attributes: { exitCode: code },
      })
    );
    batcher.finalizeProtocol(err == null);
    batcher.flush(null);
    const result = new execResult({ result: batcher.taskResult(batcher.result()) });
    if (canceled) {
      result.status = RunnerTaskCanceled;
      result.errMsg = "runner stopped";
      return result;
    }
    result.exitCode = code;
    if (err != null) {
      result.status = RunnerTaskFailed;
      result.errMsg = err.message;
    } else {
      result.status = RunnerTaskSuccess;
    }
    return result;
  } finally {
    clearInterval(flushTimer);
    clearInterval(renewTimer);
    clearInterval(controlTimer);
    unsubscribeControl();
    if (ctx) {
      ctx.removeEventListener("abort", onCtxAbort);
    }
    if (!processExited) {
      terminateProcessGroup(child, processDone, () => processExited);
      await processDone;
    }
  }
};

/**
 * 逐行读取子进程输出流并写入 `eventBatcher`，忽略正常的管道关闭错误。
 * 使用场景：`executeProcess` 并发消费 stdout 与 stderr 管道。
 *
 * @param {import("node:stream").Readable | null} stream 可读管道流。
 * @param {string} typ 输出类型（`"stdout"` 或 `"stderr"`）。
 * @param {eventBatcher} batcher 事件批量缓冲器。
 * @returns {Promise<void>} 管道读取完成时 resolve。
 */
function streamPipe(stream, typ, batcher) {
  if (stream == null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on("line", (line) => {
      batcher.addLine(typ, line);
    });
    stream.on("error", (err) => {
      if (!isBenignStreamClose(err)) {
        batcher.addLine("system", `stream ${typ}: ${err.message}`);
      }
    });
    rl.on("close", () => resolve());
  });
}

/**
 * 判断流读取错误是否属于正常的管道/文件已关闭错误。
 * 使用场景：`streamPipe` 过滤进程退出时的良性关闭报错。
 *
 * @param {Error | null} err 错误对象。
 * @returns {boolean} 是否为良性流关闭错误。
 */
function isBenignStreamClose(err) {
  if (err == null) {
    return true;
  }
  if (err.code === "ERR_STREAM_PREMATURE_CLOSE" || err.code === "EPIPE") {
    return true;
  }
  const msg = String(err.message ?? err);
  return msg.includes("file already closed") || msg.includes("use of closed file");
}

/**
 * 从子进程错误对象中提取数值退出码：无错误返回 `0`，存在 `exitCode`/`status` 返回对应值，否则返回 `-1`。
 * 使用场景：`executeSandboxProcess` 与 `executeProcess` 记录退出码。
 *
 * @param {Error | null} err 执行错误对象。
 * @returns {number} 退出码整数。
 */
function exitCode(err) {
  if (err == null) {
    return 0;
  }
  if (typeof err.ExitCode === "function") {
    return err.ExitCode();
  }
  if (typeof err.exitCode === "number") {
    return err.exitCode;
  }
  if (typeof err.status === "number") {
    return err.status;
  }
  return -1;
}

/**
 * 在非 Windows 平台上为子进程开启独立进程组（`detached: true`），确保取消时可一并终止派生子进程。
 * 使用场景：`executeProcess` 调用 `spawn` 前配置启动选项。
 *
 * @param {Object} spawnOpts `child_process.spawn` 选项对象。
 * @returns {void} 无返回值。
 */
function setProcessGroup(spawnOpts) {
  if (process.platform === "win32") {
    return;
  }
  spawnOpts.detached = true;
}

/**
 * 向子进程组发送 `SIGTERM`，等待宽限期（`cancelGrace`）后若仍未退出则升级为 `SIGKILL`；Windows 直接终止子进程。
 * 使用场景：任务取消或守护进程退出时回收子进程树。
 *
 * @param {Object} child Node `ChildProcess` 实例。
 * @param {Promise<void>} processDone 进程完全退出并排空输出后的 Promise。
 * @param {function(): boolean} isExited 查询进程是否已退出的函数。
 * @returns {void} 无返回值。
 */
function terminateProcessGroup(child, processDone, isExited) {
  if (isExited() || child == null || child.pid == null) {
    return;
  }
  if (process.platform === "win32") {
    try {
      child.kill();
    } catch {
      // 忽略已退出进程错误。
    }
    return;
  }
  const pgid = -child.pid;
  try {
    process.kill(pgid, "SIGTERM");
  } catch {
    // 忽略进程组已退出错误。
  }
  const timer = setTimeout(() => {
    if (!isExited()) {
      try {
        process.kill(pgid, "SIGKILL");
      } catch {
        // 忽略进程组已退出错误。
      }
    }
  }, cancelGrace);
  processDone.finally(() => clearTimeout(timer));
}

/**
 * 在 `KEY=VALUE` 环境变量数组中更新或追加指定键的值，去重同名旧条目。
 * 使用场景：`executeProcess` 注入任务作用域凭据环境变量。
 *
 * @param {string[]} env 原始环境变量数组。
 * @param {string} key 目标变量名。
 * @param {string} value 目标变量值。
 * @returns {string[]} 更新后的新环境变量数组。
 */
function upsertProcessEnv(env, key, value) {
  const prefix = key + "=";
  const out = [];
  let found = false;
  for (const kv of env ?? []) {
    if (kv.startsWith(prefix)) {
      if (!found) {
        out.push(prefix + value);
        found = true;
      }
      continue;
    }
    out.push(kv);
  }
  if (!found) {
    out.push(prefix + value);
  }
  return out;
}

module.exports = {
  eventFlushInterval,
  resultTailBytes,
  cancelGrace,
  leaseRenewInterval,
  controlFallbackInterval,
  eventBatcher,
  newEventBatcher,
  execResult,
  tailString,
  exitCode,
  upsertProcessEnv,
};
