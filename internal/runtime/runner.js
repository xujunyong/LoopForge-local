"use strict";

/**
 * @file internal/runtime/runner.js
 * @description 对应 Go 源文件 `internal/runtime/runner.go`。
 * 实现工作流 Agent 节点的执行器调度主流程（`ExecutorRunner.Run`）与远端 CLI Runner 预编译入口
 * （`ExecutorRunner.PrepareRemote`），同时提供任务提示词落盘、输出按 UTF-8 字符边界截断、
 * 最大轮次超限识别、命令行参数过滤与沙箱驱动识别等公共辅助函数。
 *
 * Go -> JS 语法与结构差异说明：
 * - `provider.js` 与 `provider_codex.js` 顶层引用了本文件的 `hasArg` / `dropArgWithValue`，
 *   为避免加载期循环依赖，本文件在函数内延迟 `require("./provider.js")` 与 `require("./provider_codex.js")`。
 * - `Run` 中的 `go func()` 监听 `adapter.Completed()` 与 2.5s 排空定时器，使用 `AbortController` 与 `setTimeout` 实现并标记为 `async`。
 * - Go 多返回值 `(string, error)` 按规范译为成功返回字符串、失败抛出 `Error`（例如 `ErrMaxTurns`）。
 */

const fs = require("fs");
const path = require("path");
const { TelemetryEvent } = require("../domain/run.js");
const { ToolObservation } = require("../domain/observability.js");
const { AutoUpdateEnvironment } = require("../managedcli/providers.js");
const { ProvisionMCPAssets } = require("./mcp_provision.js");
const { pinNativeExecutorCLI, withBwrapManagedCLI } = require("./managed_cli.js");
const { BrowserWantedForExecutor, EnsureSandboxBrowser } = require("./browser.js");
const { materializeInvocationForDriver } = require("./materialize.js");
const { writeMockGateResult } = require("./gate_mcp.js");
const { writeManagedFile } = require("./managed_files.js");
const { hookExecutionEnvironment, startHookObservation } = require("./hooks.js");
const { WithCommandEnvironment } = require("./remote_sandbox.js");
const { sandboxIsolationEnv } = require("./sandbox_manager.js"); // 待翻译
const { CommandSpec, InvocationOptions } = require("./runtime.js"); // 待翻译

/** 单次执行器可见输出保留的最大字节数（32 KiB）。 */
const maxExecutorOutputBytes = 32 << 10;

/** 执行器达到最大轮次上限时抛出的哨兵错误。 */
const ErrMaxTurns = new Error("executor reached max turns");

/**
 * 工作流节点执行器调度器，负责本地沙箱执行与远端 CLI Runner 命令预编译。
 * 对应 Go `ExecutorRunner`。
 */
class ExecutorRunner {
  /**
   * 构造执行器调度器实例。
   */
  constructor() {}

  /**
   * 在指定沙箱内完整执行一次 Agent 节点调用：准备 MCP/托管 CLI/浏览器资产、物化运行配置、
   * 构造命令并启动协议与 Hook 观测，最终返回裁剪后的可见输出。
   *
   * @param {AbortSignal | null} signal - 取消信号（对应 Go `context.Context`）。
   * @param {object} sb - 目标执行沙箱（`Sandbox`）。
   * @param {string} invocationID - 本次调用唯一标识。
   * @param {object} ex - 执行器定义（`domain.ExecutorDefinition`）。
   * @param {object} agent - Agent 定义（`domain.AgentDefinition`）。
   * @param {object} assets - Agent 资产包（`domain.AgentAssetBundle`）。
   * @param {string} prompt - 编译后的节点任务提示词。
   * @param {InvocationOptions} options - 调用选项。
   * @param {((event: object) => void) | null} sink - 遥测事件接收回调。
   * @returns {Promise<string>} 裁剪后的执行器可见输出；失败或达到最大轮次时抛出 `Error`。
   */
  async Run(signal, sb, invocationID, ex, agent, assets, prompt, options, sink) {
    // 延迟 require 打破与 provider.js / provider_codex.js 的同包循环依赖。
    const { providerForKind, providerInvocation, maxArgvPromptBytes } = require("./provider.js");
    const { withCodexIsolationEnv } = require("./provider_codex.js");

    const provider = providerForKind(ex.Kind);
    ProvisionMCPAssets(signal, sb, sb.Workspace(), assets, sink);
    const driver = sandboxDriver(sb);
    const [binary, cliLease] = pinNativeExecutorCLI(signal, driver, options.RunID, ex);
    try {
      const execCopy = { ...ex };
      if (binary !== "") {
        execCopy.Binary = binary;
      }
      const optsCopy = new InvocationOptions(options);
      if (optsCopy.BrowserMCP == null && BrowserWantedForExecutor(execCopy.Kind)) {
        optsCopy.BrowserMCP = EnsureSandboxBrowser(signal, sb, sb.Workspace(), optsCopy.RunID, sink);
      }
      const compiled = materializeInvocationForDriver(
        sb.Workspace(),
        invocationID,
        execCopy,
        agent,
        assets,
        optsCopy,
        driver
      );
      let builtinResult = "";
      let handled = false;
      let builtinErr = null;
      try {
        [builtinResult, handled] = await provider.RunBuiltin(signal, agent, prompt, sink);
      } catch (err) {
        handled = true;
        builtinErr = err;
      }
      if (handled) {
        const id = (optsCopy.ResumeSessionID ?? "").trim();
        if (id !== "" && (agent.Prompt ?? "").includes("[[mock:session=lost]]")) {
          return `{"type":"error","error":"No conversation found with session ID: ${id}"}`;
        }
        if (builtinErr == null && mockShouldSubmitGate(sb.Workspace(), agent, optsCopy)) {
          writeMockGateResult(sb.Workspace(), optsCopy.GateResultPath, agent);
          if (sink != null) {
            let sessionID = (optsCopy.ResumeSessionID ?? "").trim();
            if (sessionID === "") {
              sessionID = "mock-" + agent.ID;
            }
            sink(
              new TelemetryEvent({
                Category: "tool",
                Name: "tool.call",
                Phase: "finish",
                Message: "submit_gate_result 完成",
                SessionID: sessionID,
                Tool: new ToolObservation({
                  Name: "submit_gate_result",
                  Operation: "tool.result",
                  Success: true,
                }),
              })
            );
          }
        }
        if (builtinErr != null) {
          throw builtinErr;
        }
        return builtinResult;
      }
      const promptRel = writeTaskPromptFile(sb.Workspace(), compiled.RuntimeRoot, prompt);
      if (Buffer.byteLength(prompt, "utf8") > maxArgvPromptBytes) {
        appendTaskPromptToSystemFile(sb.Workspace(), compiled.AgentRoot, prompt);
      }
      let command = provider.Prepare(
        new providerInvocation({
          Executor: execCopy,
          Compiled: compiled,
          Prompt: prompt,
          PromptFile: promptRel,
          Driver: driver,
          Options: optsCopy,
        })
      );
      command = withBwrapManagedCLI(command, driver);
      if (cliLease != null) {
        command = WithCommandEnvironment(command, AutoUpdateEnvironment(command.Provider));
      }
      if ((command.Provider ?? "").toLowerCase() === "codex") {
        const overlay = {};
        for (const [key, value] of Object.entries(sandboxIsolationEnv(sb) ?? {})) {
          overlay[key] = value;
        }
        if (driver === "local") {
          overlay["GIT_CEILING_DIRECTORIES"] = path.dirname(sb.Workspace());
        }
        command.Argv = withCodexIsolationEnv(command.Argv, overlay);
      }
      if (compiled.HookOutput !== "") {
        command.HookOutput = compiled.HookOutput;
      }
      command = WithCommandEnvironment(command, hookExecutionEnvironment(optsCopy.Repositories));
      const adapter = provider.Protocol(execCopy, sink);

      const execController = new AbortController();
      const onParentAbort = () => execController.abort(signal.reason);
      if (signal) {
        if (signal.aborted) {
          execController.abort(signal.reason);
        } else {
          signal.addEventListener("abort", onParentAbort, { once: true });
        }
      }
      const execCtx = execController.signal;
      let stopObservation = () => {};
      let stopHookObservation = () => {};
      let drainTimer = null;
      try {
        stopObservation = provider.StartObservation(execCtx, compiled, sink);
        stopHookObservation = startHookObservation(execCtx, compiled, sink);
        // 部分 CLI 的 Hook 子进程在协议已输出终态结果后仍保持存活，给予短暂 stdout 排空窗口后终止进程。
        Promise.resolve(adapter.Completed()).then(() => {
          if (execCtx.aborted) {
            return;
          }
          drainTimer = setTimeout(() => {
            execController.abort(new Error("protocol completed drain timeout"));
          }, 2500);
        });
        let raw = "";
        let execErr = null;
        try {
          raw = await sb.Exec(execCtx, command, (line) => adapter.Handle(line));
        } catch (err) {
          execErr = err;
        }
        let output = (adapter.VisibleOutput() ?? "").trim();
        if (adapter.Failed()) {
          if (isMaxTurnsBudget(adapter.Result(), raw, execErr)) {
            adapter.emit(
              new TelemetryEvent({
                Category: "lifecycle",
                Name: "agent.completed",
                Phase: "finish",
                Level: "warn",
                Message: "executor reached max turns; waiting for human retry decision",
              })
            );
            throw ErrMaxTurns;
          }
          if (execErr == null) {
            execErr = executorReportedError(adapter.Result(), raw);
          }
          throw execErr;
        }
        if (output !== "") {
          return clipExecutorOutput(output);
        }
        if (!adapter.Finished()) {
          if (execErr == null) {
            // CodeBuddy 在 max-turns 或 Hook 排空后常以退出码 0 结束且未发出终态 result 帧，
            // 此时交付物可能已落盘，交由门禁验证作为唯一判定依据。
            adapter.emit(
              new TelemetryEvent({
                Category: "lifecycle",
                Name: "agent.completed",
                Phase: "finish",
                Level: "warn",
                Message: "executor exited without terminal result; deferring to gate verification",
              })
            );
            return clipExecutorOutput((raw ?? "").trim());
          }
          throw execErr;
        }
        if (execErr != null) {
          throw execErr;
        }
        return clipExecutorOutput(raw);
      } finally {
        if (drainTimer != null) {
          clearTimeout(drainTimer);
        }
        stopHookObservation();
        stopObservation();
        execController.abort();
        if (signal) {
          signal.removeEventListener("abort", onParentAbort);
        }
      }
    } finally {
      if (cliLease != null) {
        cliLease.Close();
      }
    }
  }

  /**
   * 为远端 CLI Runner 机器物化 Agent 资产视图并编译出封闭的 CLI 命令规格。
   * 本方法不执行进程、不申请控制面凭据（Agent CLI 凭据保留在 Runner 本机）。
   *
   * @param {string} workspace - Runner 任务工作区目录路径。
   * @param {RemoteInvocation} inv - 远端调用输入。
   * @returns {Promise<PreparedRemote>} 预编译结果（内置执行结果或待拉起的命令规格）；失败时抛出 `Error`。
   */
  async PrepareRemote(workspace, inv) {
    // 延迟 require 打破与 provider.js 的同包循环依赖。
    const { providerForKind, providerInvocation, maxArgvPromptBytes } = require("./provider.js");

    const provider = providerForKind(inv.Executor.Kind);
    let driver = (inv.Driver ?? "").trim();
    if (driver === "" || driver === "local") {
      // driver="runner" 保留宿主 CLI 自身的登录态：不使用私有 HOME 也不附加用户配置隔离标志。
      driver = "runner";
    }
    const compiled = materializeInvocationForDriver(
      workspace,
      inv.InvocationID,
      inv.Executor,
      inv.Agent,
      inv.Assets,
      inv.Options,
      driver
    );
    const [result, handled] = await provider.RunBuiltin(null, inv.Agent, inv.Prompt, null);
    if (handled) {
      if (mockShouldSubmitGate(workspace, inv.Agent, inv.Options)) {
        writeMockGateResult(workspace, inv.Options.GateResultPath, inv.Agent);
      }
      return new PreparedRemote({ Builtin: true, BuiltinResult: result });
    }
    const promptRel = writeTaskPromptFile(workspace, compiled.RuntimeRoot, inv.Prompt);
    if (Buffer.byteLength(inv.Prompt, "utf8") > maxArgvPromptBytes) {
      appendTaskPromptToSystemFile(workspace, compiled.AgentRoot, inv.Prompt);
    }
    let command = provider.Prepare(
      new providerInvocation({
        Executor: inv.Executor,
        Compiled: compiled,
        Prompt: inv.Prompt,
        PromptFile: promptRel,
        Driver: driver,
        Options: inv.Options,
      })
    );
    if (compiled.HookOutput !== "") {
      command.HookOutput = compiled.HookOutput;
    }
    command = WithCommandEnvironment(command, hookExecutionEnvironment(inv.Options.Repositories));
    return new PreparedRemote({ Command: withBwrapManagedCLI(command, driver) });
  }
}

/**
 * 创建新的 `ExecutorRunner` 实例。
 *
 * @returns {ExecutorRunner} 执行器调度器实例。
 */
function NewExecutorRunner() {
  return new ExecutorRunner();
}

/**
 * 描述 CLI Runner 守护进程在任务工作区内重建单次 Agent 节点调用所需的自包含输入。
 * 对应 Go `RemoteInvocation`。
 */
class RemoteInvocation {
  /**
   * 构造远端调用输入对象。
   *
   * @param {object} [init={}] - 初始化字段。
   * @param {string} [init.InvocationID=""] - 调用 ID。
   * @param {object} [init.Executor={}] - 执行器定义。
   * @param {object} [init.Agent={}] - Agent 定义。
   * @param {object} [init.Assets={}] - Agent 资产包。
   * @param {string} [init.Prompt=""] - 完整编译后的提示词正文。
   * @param {InvocationOptions} [init.Options] - 调用选项。
   * @param {string} [init.Driver=""] - 目标 Runner 机器上使用的沙箱驱动名称。
   */
  constructor(init = {}) {
    this.InvocationID = init.InvocationID ?? "";
    this.Executor = init.Executor ?? {};
    this.Agent = init.Agent ?? {};
    this.Assets = init.Assets ?? {};
    this.Prompt = init.Prompt ?? "";
    this.Options = init.Options ?? new InvocationOptions();
    this.Driver = init.Driver ?? "";
  }
}

/**
 * 描述远端调用预编译结果：内置执行器（如 mock）直接返回结果，否则通过 `Command` 持有待拉起的 CLI 命令。
 * 对应 Go `PreparedRemote`。
 */
class PreparedRemote {
  /**
   * 构造预编译结果对象。
   *
   * @param {object} [init={}] - 初始化字段。
   * @param {boolean} [init.Builtin=false] - 是否为内置执行器结果。
   * @param {string} [init.BuiltinResult=""] - 内置执行器产出的结果文本。
   * @param {CommandSpec} [init.Command] - 待在 Runner 任务工作区拉起的命令规格。
   */
  constructor(init = {}) {
    this.Builtin = init.Builtin ?? false;
    this.BuiltinResult = init.BuiltinResult ?? "";
    this.Command = init.Command ?? new CommandSpec();
  }
}

/**
 * 判断模拟执行器本次是否应自动写入门禁结果文件（支持会话丢失测试标记及首次省略恢复测试夹具）。
 *
 * @param {string} workspace - 工作区目录路径。
 * @param {object} agent - Agent 定义（`domain.AgentDefinition`）。
 * @param {InvocationOptions} options - 调用选项。
 * @returns {boolean} 需要写入模拟门禁结果返回 `true`，否则返回 `false`。
 */
function mockShouldSubmitGate(workspace, agent, options) {
  if ((options.GateResultPath ?? "").trim() === "") {
    return false;
  }
  if ((agent.Prompt ?? "").includes("[[mock:session=lost]]")) {
    // 首次调用省略门禁文件以触发引擎 resume；resume 报告会话丢失后，下一次全新启动发现标记文件再提交。
    const marker = path.join(workspace, ".agentflow-mock-lost-session");
    try {
      fs.statSync(marker);
    } catch {
      try {
        fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
      } catch {
        // 忽略标记目录创建错误
      }
      try {
        fs.writeFileSync(marker, Buffer.from("1"), { mode: 0o600 });
      } catch {
        // 忽略标记文件写入错误
      }
      return false;
    }
    return (options.ResumeSessionID ?? "").trim() === "";
  }
  // 该夹具故意省略首次终态门禁提交，以覆盖引擎的同会话恢复路径。
  return agent.ID !== "submit-gate-agent" || (options.ResumeSessionID ?? "").trim() !== "";
}

/**
 * 将节点任务提示词写入运行目录下的 `task-prompt.md` 文件，并返回使用正斜杠的相对路径。
 *
 * @param {string} workspace - 工作区根目录路径。
 * @param {string} runtimeRel - 运行时相对目录路径。
 * @param {string} prompt - 任务提示词正文。
 * @returns {string} 写入文件的相对路径（正斜杠分隔）；失败时抛出 `Error`。
 */
function writeTaskPromptFile(workspace, runtimeRel, prompt) {
  const rel = path.join(runtimeRel, "task-prompt.md").replaceAll("\\", "/");
  const fullPath = path.join(workspace, ...rel.split("/"));
  fs.mkdirSync(path.dirname(fullPath), { recursive: true, mode: 0o700 });
  writeManagedFile(workspace, fullPath, Buffer.from(prompt, "utf8"), 0o600);
  return rel;
}

/**
 * 当任务提示词超过单参数字节上限时，将其正文追加到 Agent 目录下的 `agent-system.md` 末尾。
 *
 * @param {string} workspace - 工作区根目录路径。
 * @param {string} agentRel - Agent 视图相对目录路径。
 * @param {string} prompt - 任务提示词正文。
 * @returns {void} 无返回值；打开或写入文件失败时抛出 `Error`。
 */
function appendTaskPromptToSystemFile(workspace, agentRel, prompt) {
  const fullPath = path.join(workspace, ...agentRel.split("/"), "agent-system.md");
  const fd = fs.openSync(fullPath, fs.constants.O_APPEND | fs.constants.O_WRONLY, 0o600);
  try {
    fs.writeSync(fd, `\n\n# 本次节点任务书\n\n${prompt}\n`, null, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 将字符串 `s` 截断至最多 `n` 字节，且避免从 UTF-8 多字节字符中间切开；
 * 最多回退 `utf8.UTFMax - 1`（3）字节，防止畸形输入导致结果被清空。
 *
 * @param {string} s - 原始字符串。
 * @param {number} n - 最大允许字节数。
 * @returns {string} 按字符边界安全截断后的字符串。
 */
function clipOnRuneBoundary(s, n) {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= n) {
    return s;
  }
  const utfMax = 4;
  let end = n;
  for (let i = 0; i < utfMax - 1 && end > 0 && (buf[end] & 0xc0) === 0x80; i++) {
    end--;
  }
  if ((buf[end] & 0xc0) === 0x80) {
    // 非合法 UTF-8 序列边界时保留原字节切点。
    end = n;
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * 对执行器输出去除首尾空白，并在超过 32 KiB 上限时按字符边界截断并附加截断提示。
 *
 * @param {string} s - 原始输出文本。
 * @returns {string} 裁剪后的输出文本。
 */
function clipExecutorOutput(s) {
  s = (s ?? "").trim();
  const totalBytes = Buffer.byteLength(s, "utf8");
  if (totalBytes <= maxExecutorOutputBytes) {
    return s;
  }
  return clipOnRuneBoundary(s, maxExecutorOutputBytes) + `\n… [output truncated, ${totalBytes} bytes]`;
}

/**
 * 判断执行器失败是否源于达到最大轮次预算限制（进程本身无退出错误且输出中包含 max turns 字样）。
 *
 * @param {string} adapterResult - 协议适配器解析的终态结果文本。
 * @param {string} raw - 进程原始输出文本。
 * @param {Error | null} processErr - 进程执行返回的错误。
 * @returns {boolean} 命中最大轮次超限时返回 `true`，否则返回 `false`。
 */
function isMaxTurnsBudget(adapterResult, raw, processErr) {
  if (processErr != null) {
    return false;
  }
  const blob = (adapterResult + "\n" + raw).toLowerCase();
  return blob.includes("max turns") || blob.includes("max-turns") || blob.includes("maximum turns");
}

/**
 * 从协议适配器结果与原始输出中提炼面向调用方的执行器错误对象（识别 401 未授权并截断过长首行）。
 *
 * @param {string} adapterResult - 协议适配器解析的结果文本。
 * @param {string} raw - 进程原始输出文本。
 * @returns {Error} 归一化后的错误对象。
 */
function executorReportedError(adapterResult, raw) {
  const blob = adapterResult + "\n" + raw;
  const lower = blob.toLowerCase();
  if (lower.includes("401") && lower.includes("unauthorized")) {
    return new Error("executor reported an error: 401 Unauthorized");
  }
  let msg = (adapterResult ?? "").trim();
  if (msg === "") {
    return new Error("executor reported an error");
  }
  const nl = msg.indexOf("\n");
  if (nl >= 0) {
    msg = msg.slice(0, nl);
  }
  if (msg.length > 240) {
    msg = msg.slice(0, 240);
  }
  return new Error(`executor reported an error: ${msg}`);
}

/**
 * 判断命令行参数数组中是否包含指定的标志或参数值。
 *
 * @param {string[]} values - 命令行参数数组。
 * @param {string} wanted - 待查找的目标参数字符串。
 * @returns {boolean} 包含返回 `true`，否则返回 `false`。
 */
function hasArg(values, wanted) {
  return (values ?? []).includes(wanted);
}

/**
 * 从命令行参数数组中移除所有命中指定标志及其对应值的参数项，
 * 同时支持 `"--flag value"` 与 `"--flag=value"` 两种写法。
 *
 * @param {string[]} values - 原始命令行参数数组。
 * @param {...string} flags - 需要移除的标志名列表。
 * @returns {string[]} 过滤后的新命令行参数数组。
 */
function dropArgWithValue(values, ...flags) {
  const out = [];
  let skip = false;
  for (const value of values ?? []) {
    if (skip) {
      skip = false;
      continue;
    }
    if (flags.includes(value)) {
      skip = true;
      continue;
    }
    if (flags.some((flag) => value.startsWith(flag + "="))) {
      continue;
    }
    out.push(value);
  }
  return out;
}

/**
 * 获取沙箱实例声明的驱动名称；若沙箱未实现 `Driver()` 或返回空字符串，则保守回退为 `"local"`。
 *
 * @param {object | null} sb - 沙箱实例（`Sandbox`）。
 * @returns {string} 沙箱驱动名称。
 */
function sandboxDriver(sb) {
  if (sb != null && typeof sb.Driver === "function") {
    const driver = (sb.Driver() ?? "").trim();
    if (driver !== "") {
      return driver;
    }
  }
  // 未声明驱动的沙箱早于文件系统隔离机制，保留保守的 local 兼容策略。
  return "local";
}

module.exports = {
  ExecutorRunner,
  NewExecutorRunner,
  RemoteInvocation,
  PreparedRemote,
  mockShouldSubmitGate,
  writeTaskPromptFile,
  appendTaskPromptToSystemFile,
  maxExecutorOutputBytes,
  clipOnRuneBoundary,
  clipExecutorOutput,
  ErrMaxTurns,
  isMaxTurnsBudget,
  executorReportedError,
  hasArg,
  dropArgWithValue,
  sandboxDriver,
};
