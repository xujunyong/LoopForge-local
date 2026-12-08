// procwatch.js —— 对应 Go 文件：internal/procwatch/procwatch.go
//
// 文件作用与职责边界：
// 监控工作区准备阶段的长耗时外部命令（如 `git clone`、`docker build`）：
// 实时消费标准输出/错误流并按 `\n`/`\r` 切行与脱敏、节流推送进度事件给上下文观察者（`Observer`）、
// 在长时间无输出（`Stall`）或总超时（`Timeout`）时强杀进程组并包装为可识别的 `StoppedError`，
// 同时仅保留末尾 20 行输出避免错误信息膨胀。
//
// Go 与 JS 语法差异说明：
// - Go 的条件编译 `killGroup` 在运行时按 `process.platform === "win32"` 分发到 `group_windows.js` / `group_unix.js`；
// - Go 的 `time.Duration` 统一译为毫秒数；`DurationEnv` 支持解析 `ms`/`s`/`m`/`h` 复合 Go 时长字符串；
// - Go 的 `context.WithValue(ctx, observerKey{}, observer)` 译为在上下文对象上附加私有符号属性 `observerKey`。

"use strict";

const { killGroup: killGroupUnix } = require("./group_unix.js");
const { killGroup: killGroupWindows } = require("./group_windows.js");

const killGroup = process.platform === "win32" ? killGroupWindows : killGroupUnix;

const Started = "started";
const Progress = "progress";
const Completed = "completed";
const Failed = "failed";

/**
 * 单次受监控命令生命周期事件（对应 Go `Event` 结构体）。
 */
class Event {
  /**
   * 创建生命周期事件对象，按 Go 零值初始化字段。
   *
   * @param {Partial<Event>} [init={}] 可选初始字段值。
   * @returns {Event} 新的 `Event` 实例。
   */
  constructor(init = {}) {
    this.Stage = init.Stage ?? "";
    this.Kind = init.Kind ?? "";
    this.Message = init.Message ?? "";
    this.Elapsed = init.Elapsed ?? 0;
  }
}

const observerKey = Symbol("procwatch.observerKey");

/**
 * 将进度观察者回调绑定到上下文，供 `Run` 上报阶段事件。
 *
 * @param {Object | null} ctx 父上下文对象。
 * @param {function(Event): void} observer 事件观察者函数。
 * @returns {Object} 附加观察者后的子上下文。
 */
function WithObserver(ctx, observer) {
  const child = Object.create(ctx ?? null);
  child[observerKey] = observer;
  return child;
}

/**
 * 从上下文提取已绑定的事件观察者。
 *
 * @param {Object | null} ctx 上下文对象。
 * @returns {function(Event): void | null} 观察者函数或 `null`。
 */
function observerFrom(ctx) {
  return ctx && typeof ctx[observerKey] === "function" ? ctx[observerKey] : null;
}

/**
 * 单次受监控命令的运行选项（对应 Go `Options` 结构体）。
 */
class Options {
  /**
   * 创建命令监控选项对象，按 Go 零值初始化字段。
   *
   * @param {Partial<Options>} [init={}] 可选初始字段值。
   * @returns {Options} 新的 `Options` 实例。
   */
  constructor(init = {}) {
    this.Stage = init.Stage ?? "";
    this.Label = init.Label ?? "";
    this.Stall = init.Stall ?? 0;
    this.StallEnv = init.StallEnv ?? "";
    this.Timeout = init.Timeout ?? 0;
    this.TimeoutEnv = init.TimeoutEnv ?? "";
    this.Redact = init.Redact ?? null;
    this.OnLine = init.OnLine ?? null;
  }
}

const tailLines = 20;
const progressEvery = 10 * 1000;
const waitDelay = 5 * 1000;

const errStalled = new Error("procwatch: no output");
const errTimeout = new Error("procwatch: timeout");

/**
 * 命令因卡死或超时被看门狗中止时抛出的错误类型（对应 Go `StoppedError` 结构体）。
 * 调用方可借助 `Stopped(err)` 识别此类错误以跳过无意义重试。
 */
class StoppedError extends Error {
  /**
   * 创建 `StoppedError` 实例。
   *
   * @param {string} reason 中文停止原因说明。
   * @param {Error} err 底层原始错误。
   * @returns {StoppedError} 新的 `StoppedError` 实例。
   */
  constructor(reason, err) {
    super(`${reason}: ${err ? err.message : ""}`);
    this.name = "StoppedError";
    this.reason = reason;
    this.err = err;
    this.cause = err;
  }

  /**
   * 返回格式化后的完整错误信息（对应 Go `Error()` 方法）。
   *
   * @returns {string} 错误描述字符串。
   */
  Error() {
    return `${this.reason}: ${this.err ? this.err.message : ""}`;
  }

  /**
   * 返回底层原始错误（对应 Go `Unwrap()` 方法）。
   *
   * @returns {Error} 底层错误对象。
   */
  Unwrap() {
    return this.err;
  }
}

/**
 * 判断错误链中是否包含 `StoppedError`（即命令因卡死或超时被看门狗强杀）。
 *
 * @param {any} err 待检查错误对象。
 * @returns {boolean} 是否为看门狗中止错误。
 */
function Stopped(err) {
  let cur = err;
  while (cur != null) {
    if (cur instanceof StoppedError) {
      return true;
    }
    cur = cur.cause;
  }
  return false;
}

/**
 * 在共享的 `opts.Timeout` 预算内执行多阶段准备工作函数；超时失败时包装为 `StoppedError`。
 *
 * @param {Object | null} ctx 父上下文对象。
 * @param {Options} opts 监控选项。
 * @param {function(Object): void} work 实际工作回调。
 * @returns {void} 无返回值；失败时抛出错误。
 */
function WithinTimeout(ctx, opts, work) {
  if ((opts.Timeout ?? 0) <= 0) {
    work(ctx);
    return;
  }
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(errTimeout), opts.Timeout);
  try {
    work(controller.signal);
  } catch (err) {
    if (!Stopped(err)) {
      throw stopError(controller.signal.reason, opts, Date.now() - started, err);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 启动并等待受监控的外部命令完成，返回脱敏后的末尾 20 行输出；
 * 失败时按卡死/超时/调用方截止原因包装错误并通过观察者上报 `Failed` 事件。
 *
 * @param {Object | null} ctx 执行上下文（可携带 `Observer`）。
 * @param {function(AbortSignal): Object} build 构造待运行命令对象的工厂函数。
 * @param {Options} opts 监控选项。
 * @returns {string} 脱敏后的命令末尾输出。
 */
function Run(ctx, build, opts) {
  const observer = observerFrom(ctx);
  const emit = (kind, message, elapsed) => {
    if (observer != null) {
      observer(new Event({ Stage: opts.Stage, Kind: kind, Message: message, Elapsed: elapsed }));
    }
  };
  const controller = new AbortController();
  if (ctx && typeof ctx.addEventListener === "function") {
    ctx.addEventListener("abort", () => controller.abort(ctx.reason), { once: true });
  }
  let timeoutTimer = null;
  if ((opts.Timeout ?? 0) > 0) {
    timeoutTimer = setTimeout(() => controller.abort(errTimeout), opts.Timeout);
  }
  const started = Date.now();
  const out = new lineWriter({ redact: opts.Redact, last: started });
  out.onLine = (line, now) => {
    if (typeof opts.OnLine === "function") {
      opts.OnLine(line);
    }
    if (now - out.lastEmit < progressEvery) {
      return;
    }
    out.lastEmit = now;
    emit(Progress, opts.Label + "：" + line, now - started);
  };
  const cmd = build(controller.signal);
  killGroup(cmd);
  cmd.Stdout = out;
  cmd.Stderr = out;
  cmd.WaitDelay = waitDelay;
  emit(Started, "正在" + opts.Label, 0);

  let stopStall = null;
  if ((opts.Stall ?? 0) > 0) {
    stopStall = watchStall(controller.signal, (cause) => controller.abort(cause), out, opts.Stall);
  }
  let err = null;
  try {
    cmd.Run();
  } catch (e) {
    err = e;
  } finally {
    if (typeof stopStall === "function") {
      stopStall();
    }
    if (timeoutTimer != null) {
      clearTimeout(timeoutTimer);
    }
  }
  out.flush();
  const elapsed = Date.now() - started;
  if (err && err.code === "ERR_WAIT_DELAY") {
    err = null;
  }
  const tail = out.tail();
  if (err == null) {
    emit(Completed, `${opts.Label} 完成，耗时 ${roundDuration(elapsed)}`, elapsed);
    return tail;
  }
  err = stopError(controller.signal.reason, opts, elapsed, err);
  emit(Failed, failureMessage(opts.Label, elapsed, err, tail), elapsed);
  throw err;
}

/**
 * 若取消原因表明命令由无输出卡死、自身超时或调用方截止时间中止，则将错误包装为 `StoppedError`。
 *
 * @param {any} cause 上下文取消原因。
 * @param {Options} opts 监控选项。
 * @param {number} elapsed 已运行毫秒数。
 * @param {Error} err 原始错误。
 * @returns {Error} 包装后的 `StoppedError` 或原错误。
 */
function stopError(cause, opts, elapsed, err) {
  if (cause === errStalled) {
    return new StoppedError(
      `${opts.Label} 已 ${roundDuration(opts.Stall)} 没有任何输出，判定卡住并停止${settingHint(opts.StallEnv)}`,
      err
    );
  }
  if (cause === errTimeout) {
    return new StoppedError(
      `${opts.Label} 超过 ${roundDuration(opts.Timeout)} 仍未完成，已停止${settingHint(opts.TimeoutEnv)}`,
      err
    );
  }
  if (cause && (cause.name === "AbortError" || cause.code === "DEADLINE_EXCEEDED")) {
    return new StoppedError(`${opts.Label} 在调用方时限内没有完成（已运行 ${roundDuration(elapsed)}），已停止`, err);
  }
  return err;
}

/**
 * 拼装 `Failed` 事件展示文案（错误摘要 + 末尾最多 3 行输出）。
 *
 * @param {string} label 命令中文标签。
 * @param {number} elapsed 已运行毫秒数。
 * @param {Error} err 错误对象。
 * @param {string} tail 命令末尾输出。
 * @returns {string} 失败事件文案。
 */
function failureMessage(label, elapsed, err, tail) {
  let message = `${label} 失败（耗时 ${roundDuration(elapsed)}）：${err ? err.message : ""}`;
  const last = lastLines(tail, 3);
  if (last !== "") {
    message += "\n" + last;
  }
  return message;
}

/**
 * 启动无输出卡死看门狗定时器：当距离最后一次收到输出达到 `stall` 毫秒时触发取消。
 *
 * @param {AbortSignal} signal 命令取消信号。
 * @param {function(Error): void} cancel 带原因取消函数。
 * @param {lineWriter} out 行写入器（记录最后活跃时间戳）。
 * @param {number} stall 无输出卡死阈值（毫秒）。
 * @returns {function(): void} 停止看门狗的清理函数。
 */
function watchStall(signal, cancel, out, stall) {
  let tick = Math.min(Math.floor(stall / 4), 1000);
  if (tick <= 0) {
    tick = 1;
  }
  const timer = setInterval(() => {
    if (signal && signal.aborted) {
      clearInterval(timer);
      return;
    }
    if (Date.now() - out.lastActivity() >= stall) {
      clearInterval(timer);
      cancel(errStalled);
    }
  }, tick);
  return () => clearInterval(timer);
}

/**
 * 构造环境变量调整提示后缀。
 *
 * @param {string} env 环境变量名。
 * @returns {string} 提示后缀或空字符串。
 */
function settingHint(env) {
  if (!env) {
    return "";
  }
  return `（可用 ${env} 调整）`;
}

/**
 * 从环境变量读取 Go 时长格式（如 `"10m"`、`"30s"`）；`"0"` 表示禁用，缺失或非法时回退默认值。
 *
 * @param {string} name 环境变量名。
 * @param {number} def 默认时长（毫秒）。
 * @returns {number} 解析后的毫秒数。
 */
function DurationEnv(name, def) {
  const raw = (process.env[name] ?? "").trim();
  if (raw === "") {
    return def;
  }
  if (raw === "0") {
    return 0;
  }
  const parsed = parseGoDurationMs(raw);
  if (parsed == null || parsed < 0) {
    return def;
  }
  return parsed;
}

/**
 * 解析 Go `time.ParseDuration` 格式的时长字符串为毫秒数；格式非法时返回 `null`。
 *
 * @param {string} raw 时长字符串（如 `"1h30m"`、`"500ms"`）。
 * @returns {number | null} 毫秒数或 `null`。
 */
function parseGoDurationMs(raw) {
  const units = { ns: 1e-6, us: 1e-3, µs: 1e-3, ms: 1, s: 1000, m: 60000, h: 3600000 };
  const re = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g;
  let total = 0;
  let matched = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    total += parseFloat(m[1]) * units[m[2]];
    matched += m[0].length;
  }
  if (matched !== raw.length || matched === 0) {
    return null;
  }
  return total;
}

/**
 * 将毫秒时长按 Go `Duration.Round` 风格格式化为简洁可读字符串（小于 1 秒保留毫秒，否则取整秒）。
 *
 * @param {number} ms 毫秒数。
 * @returns {string} 格式化后的时长文本。
 */
function roundDuration(ms) {
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}h${m}m${s}s`;
  }
  if (m > 0) {
    return `${m}m${s}s`;
  }
  return `${s}s`;
}

/**
 * 截取多行文本的最后 `n` 行。
 *
 * @param {string} text 原始多行文本。
 * @param {number} n 保留行数。
 * @returns {string} 末尾 `n` 行文本。
 */
function lastLines(text, n) {
  const lines = (text ?? "").split("\n");
  return lines.slice(Math.max(0, lines.length - n)).join("\n");
}

/**
 * 按 `\n`/`\r` 切行、脱敏并仅保留末尾 20 行与最后输出时间的缓冲写入器（对应 Go `lineWriter` 结构体）。
 */
class lineWriter {
  /**
   * 创建行写入器实例，按 Go 零值初始化字段。
   *
   * @param {Partial<lineWriter>} [init={}] 可选初始字段值。
   * @returns {lineWriter} 新的 `lineWriter` 实例。
   */
  constructor(init = {}) {
    this.redact = init.redact ?? null;
    this.onLine = init.onLine ?? null;
    this.pending = "";
    this.lines = [];
    this.last = init.last ?? 0;
    this.lastEmit = init.lastEmit ?? 0;
  }

  /**
   * 写入字节块或字符串，按换行/回车切分并更新最后活跃时间戳。
   *
   * @param {Buffer | string} p 待写入数据。
   * @returns {number} 写入的字节长度。
   */
  Write(p) {
    const str = Buffer.isBuffer(p) ? p.toString("utf8") : String(p ?? "");
    const now = Date.now();
    this.last = now;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch === "\n" || ch === "\r") {
        this.endLine(now);
        continue;
      }
      this.pending += ch;
    }
    return Buffer.byteLength(str, "utf8");
  }

  /**
   * 结束当前行缓冲：去空白、脱敏、合并同类百分比进度计数器、维护末尾 20 行并触发 `onLine`。
   *
   * @param {number} now 当前毫秒时间戳。
   * @returns {void} 无返回值。
   */
  endLine(now) {
    let line = this.pending.trim();
    this.pending = "";
    if (line === "") {
      return;
    }
    if (typeof this.redact === "function") {
      line = this.redact(line);
    }
    const n = this.lines.length;
    if (n > 0 && sameCounter(this.lines[n - 1], line)) {
      this.lines[n - 1] = line;
    } else {
      this.lines.push(line);
      if (this.lines.length > tailLines) {
        this.lines = this.lines.slice(this.lines.length - tailLines);
      }
    }
    if (typeof this.onLine === "function") {
      this.onLine(line, now);
    }
  }

  /**
   * 冲刷未换行的残留缓冲内容。
   *
   * @returns {void} 无返回值。
   */
  flush() {
    this.endLine(Date.now());
  }

  /**
   * 返回保留的末尾输出行拼接文本。
   *
   * @returns {string} 多行输出字符串。
   */
  tail() {
    return this.lines.join("\n");
  }

  /**
   * 返回最后一次收到输出的时间戳（毫秒）。
   *
   * @returns {number} 毫秒时间戳。
   */
  lastActivity() {
    return this.last;
  }
}

/**
 * 判断新输出行是否与上一行属于同一百分比进度计数器（如 `Receiving objects: 27% ...`）。
 *
 * @param {string} previous 上一行文本。
 * @param {string} line 当前行文本。
 * @returns {boolean} 是否为同一进度计数器。
 */
function sameCounter(previous, line) {
  const i = line.indexOf(": ");
  if (i <= 0 || !line.slice(i).includes("%")) {
    return false;
  }
  return previous.startsWith(line.slice(0, i + 2));
}

module.exports = {
  Started,
  Progress,
  Completed,
  Failed,
  Event,
  WithObserver,
  Options,
  WithinTimeout,
  Run,
  StoppedError,
  Stopped,
  DurationEnv,
};
