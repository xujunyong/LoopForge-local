// maintenance.js —— 对应 Go 文件：internal/runner/maintenance.go
//
// 文件作用与职责边界：
// 负责处理控制面发起的 Runner 本体更新与执行机 CLI 更新维护请求：
// 查询当前更新状态或可用版本、防止并发更新冲突、在后台异步执行 Runner 更新或 CLI 更新
//（优先原生自更新，其次托管 CLI 更新），并在需要重启时取消任务领取循环。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(d *Daemon) ...` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `sync.Mutex` / `sync.RWMutex` 在单线程 JS 中直接略去；`sync.WaitGroup` 以计数 `jobs` 对应；
// - Go 的 `go d.runMaintenance(...)` 后台协程以 `Promise.resolve().then(...)` 表达；
// - Go 的 `http.StatusBadRequest` / `http.StatusConflict` 对应数字 `400` / `409`；
// - Go 的 `time.Duration` 译为毫秒数。

"use strict";

const {
  RunnerRuntime,
  RuntimeCapabilityNativeUpdate,
  RuntimeCapabilityManagedUpdate,
} = require("../domain/runner.js");
const {
  RunnerWorkspaceResponse,
  RunnerMaintenanceResult,
} = require("../domain/runner_workspace.js");
const { NewManager } = require("../managedcli/updater.js");
const { cliUpdateManualResult } = require("./cli_update.js");
const { Daemon } = require("./daemon.js"); // 待翻译

const runnerMaintenanceKey = "runner";

/**
 * Runner 维护任务内存状态容器（对应 Go `runnerMaintenanceState` 结构体）。
 * 记录当前正在执行的维护键、各维护目标的最近结果以及后台维护作业计数。
 */
class runnerMaintenanceState {
  /**
   * 创建维护状态实例，按 Go 零值初始化字段。
   *
   * @param {Partial<runnerMaintenanceState>} [init={}] 可选初始字段值。
   * @returns {runnerMaintenanceState} 新的 `runnerMaintenanceState` 实例。
   */
  constructor(init = {}) {
    this.active = init.active ?? "";
    this.results = init.results ?? {};
    this.jobs = init.jobs ?? 0;
  }
}

/**
 * 在当前探测到的运行时列表中查找指定提供商且支持 CLI 更新的运行时描述。
 * 使用场景：响应 CLI 更新状态查询或执行 CLI 更新前校验该提供商是否支持更新。
 *
 * @param {string} provider 提供商标识。
 * @returns {[RunnerRuntime, boolean]} 返回 `[runtime, found]` 二元组。
 */
Daemon.prototype.cliUpdateRuntime = function cliUpdateRuntime(provider) {
  for (const rt of this.currentRuntimes()) {
    if (rt.Provider === provider && rt.SupportsCLIUpdate()) {
      return [rt, true];
    }
  }
  return [new RunnerRuntime(), false];
};

/**
 * 处理维护查询或执行请求，返回即时响应以及可选的后台启动回调。
 * 回调在应答发送后启动，使浏览器断开连接不会中断 CLI 更新或 Runner 重启。
 * 使用场景：控制面通过工作区维护接口查询更新状态或触发 Runner / CLI 更新时调用。
 *
 * @param {AbortSignal | null} ctx 本次请求上下文取消信号。
 * @param {AbortSignal | null} daemonCtx Daemon 生命周期上下文取消信号。
 * @param {Object | null} request 维护请求对象（`*domain.RunnerMaintenanceRequest`）。
 * @returns {[RunnerWorkspaceResponse, Function | null]} 返回 `[response, startCallback]` 二元组。
 */
Daemon.prototype.maintenanceResponse = function maintenanceResponse(ctx, daemonCtx, request) {
  const { runnerWorkspacePayload } = require("./workspace.js"); // 待翻译
  const { runnerVersion } = require("./daemon.js"); // 待翻译
  if (request == null) {
    return [new RunnerWorkspaceResponse({ Status: 400, Error: "缺少更新请求" }), null];
  }
  const provider = request.Provider;
  let key = runnerMaintenanceKey;
  let version = runnerVersion;
  let updateAvailable = true;
  if (provider !== "") {
    const [rt, available] = this.cliUpdateRuntime(provider);
    updateAvailable = available;
    key = provider;
    version = rt.Version;
  }

  if (!request.Apply) {
    const results = this.maintenance.results ?? {};
    const found = Object.prototype.hasOwnProperty.call(results, key);
    const result = results[key];
    if (found && (provider !== "" || request.StatusOnly || result.Status === "updating" || result.Status === "restarting")) {
      return [runnerWorkspacePayload(result), null];
    }
    if (provider !== "") {
      if (!updateAvailable) {
        return [runnerWorkspacePayload(cliUpdateManualResult()), null];
      }
      return [
        runnerWorkspacePayload(new RunnerMaintenanceResult({ Status: "ready", Current: version, CanUpdate: true })),
        null,
      ];
    }
    return [runnerWorkspacePayload(this.inspectRunnerUpdate(ctx)), null];
  }
  if (!updateAvailable) {
    return [new RunnerWorkspaceResponse({ Status: 409, Error: cliUpdateManualResult().Message }), null];
  }

  if (provider === "" && this.cfg.DisableAutoUpdate) {
    return [
      new RunnerWorkspaceResponse({ Status: 409, Error: "此 Runner 已关闭平台更新，请在执行机器上更新" }),
      null,
    ];
  }
  if (this.updateReady) {
    return [new RunnerWorkspaceResponse({ Status: 409, Error: "Runner 正在重启，请稍后重试" }), null];
  }
  if (this.maintenance.active !== "") {
    if (this.maintenance.active === key) {
      return [runnerWorkspacePayload(this.maintenance.results[key]), null];
    }
    return [new RunnerWorkspaceResponse({ Status: 409, Error: "此机器正在更新，请稍后重试" }), null];
  }
  if (this.maintenance.results == null) {
    this.maintenance.results = {};
  }
  const pending = new RunnerMaintenanceResult({ Status: "updating", Current: version });
  this.maintenance.results[key] = pending;
  this.maintenance.active = key;
  return [
    runnerWorkspacePayload(pending),
    () => {
      this.maintenance.jobs += 1;
      Promise.resolve().then(() => this.runMaintenance(daemonCtx, key, provider, version));
    },
  ];
};

/**
 * 对比当前 Runner 可执行文件与控制面期望构建的哈希，判断是否存在可用更新。
 * 使用场景：前端查询 Runner 维护状态（`Apply=false`）时检查是否有新版本。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @returns {RunnerMaintenanceResult} 检查结果（`current` / `available` / `failed`）。
 */
Daemon.prototype.inspectRunnerUpdate = function inspectRunnerUpdate(ctx) {
  const { runnerVersion } = require("./daemon.js"); // 待翻译
  const { currentRunnerExecutable } = require("./update.js"); // 待翻译
  try {
    const binary = currentRunnerExecutable();
    const [local, expected] = this.runnerUpdateHashes(ctx, binary);
    const result = new RunnerMaintenanceResult({ Status: "current", Current: runnerVersion });
    if (local.toLowerCase() !== expected.toLowerCase()) {
      result.Status = "available";
      result.CanUpdate = !this.cfg.DisableAutoUpdate;
      if (!result.CanUpdate) {
        result.Message = "此 Runner 已关闭平台更新，请在执行机器上更新";
      }
    }
    return result;
  } catch (err) {
    if (!(ctx && ctx.aborted)) {
      console.log(`runner maintenance check: ${err.message}`);
    }
    return new RunnerMaintenanceResult({
      Status: "failed",
      Current: runnerVersion,
      Message: "无法检查平台提供的 Runner 构建",
    });
  }
};

/**
 * 在后台执行一次 Runner 本体或指定 CLI 的更新，写入最终维护结果并在需要重启时停止领取新任务。
 * 使用场景：由 `maintenanceResponse` 返回的回调异步触发。
 *
 * @param {AbortSignal | null} ctx Daemon 上下文取消信号。
 * @param {string} key 维护状态键（`"runner"` 或提供商标识）。
 * @param {string} provider 提供商标识；为空表示更新 Runner 本体。
 * @param {string} version 更新前的当前版本号。
 * @returns {void} 无返回值。
 */
Daemon.prototype.runMaintenance = function runMaintenance(ctx, key, provider, version) {
  try {
    let result;
    const controller = new AbortController();
    const timeoutMs = provider === "" ? 7 * 60 * 1000 : 45 * 60 * 1000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    if (ctx && typeof ctx.addEventListener === "function") {
      if (ctx.aborted) {
        controller.abort();
      } else {
        ctx.addEventListener("abort", onAbort, { once: true });
      }
    }
    try {
      if (provider === "") {
        result = this.applyRunnerUpdate(controller.signal);
      } else {
        result = this.applyCLIUpdate(controller.signal, provider);
      }
    } finally {
      clearTimeout(timer);
      if (ctx && typeof ctx.removeEventListener === "function") {
        ctx.removeEventListener("abort", onAbort);
      }
    }
    result.Current = version;
    this.maintenance.results[key] = result;
    this.maintenance.active = "";
    if (result.Status === "restarting" && typeof this.cancelClaimLoop === "function") {
      this.cancelClaimLoop();
    }
  } finally {
    this.maintenance.jobs -= 1;
  }
};

/**
 * 按能力顺序执行指定提供商的 CLI 更新：优先尝试原生自更新，其次尝试托管 CLI 更新，均不可用时提示手动更新。
 * 使用场景：`runMaintenance` 处理提供商 CLI 更新任务时调用。
 *
 * @param {AbortSignal | null} ctx 带超时的上下文取消信号。
 * @param {string} provider 提供商标识。
 * @returns {RunnerMaintenanceResult} 更新结果对象。
 */
Daemon.prototype.applyCLIUpdate = function applyCLIUpdate(ctx, provider) {
  const [rt, ok] = this.cliUpdateRuntime(provider);
  if (!ok) {
    return cliUpdateManualResult();
  }
  if ((rt.Capabilities ?? []).includes(RuntimeCapabilityNativeUpdate)) {
    const result = this.applyNativeCLIUpdate(ctx, rt);
    if (result.Status !== "manual") {
      return result;
    }
  }
  if (this.cfg.ManagedCLIRoot !== "" && (rt.Capabilities ?? []).includes(RuntimeCapabilityManagedUpdate)) {
    return this.applyManagedCLIUpdate(ctx, provider);
  }
  return cliUpdateManualResult();
};

/**
 * 下载、校验并安装新版 Runner 可执行文件，返回重启中、已是最新或失败状态。
 * 使用场景：`runMaintenance` 处理 Runner 本体更新任务时调用。
 *
 * @param {AbortSignal | null} ctx 带超时的上下文取消信号。
 * @returns {RunnerMaintenanceResult} Runner 更新结果对象。
 */
Daemon.prototype.applyRunnerUpdate = function applyRunnerUpdate(ctx) {
  const { currentRunnerExecutable, errRunnerUpdateBusy } = require("./update.js"); // 待翻译
  try {
    const binary = currentRunnerExecutable();
    const updated = this.installRunnerUpdate(ctx, binary);
    if (updated) {
      return new RunnerMaintenanceResult({ Status: "restarting" });
    }
    return new RunnerMaintenanceResult({ Status: "current" });
  } catch (err) {
    if (err === errRunnerUpdateBusy || err.cause === errRunnerUpdateBusy) {
      return new RunnerMaintenanceResult({ Status: "failed", Message: "机器上有运行中的工作，请空闲后重试" });
    }
    console.log(`manual runner update: ${err.message}`);
    return new RunnerMaintenanceResult({
      Status: "failed",
      Message: "Runner 下载、校验或安装失败，请查看执行机器日志",
    });
  }
};

/**
 * 通过托管 CLI 管理器更新指定提供商的受管版本，成功后刷新宿主机运行时并唤醒心跳上报。
 * 使用场景：`applyCLIUpdate` 命中托管更新能力时调用。
 *
 * @param {AbortSignal | null} ctx 带超时的上下文取消信号。
 * @param {string} provider 提供商标识。
 * @returns {RunnerMaintenanceResult} 托管 CLI 更新结果对象。
 */
Daemon.prototype.applyManagedCLIUpdate = function applyManagedCLIUpdate(ctx, provider) {
  try {
    const manager = NewManager(this.cfg.ManagedCLIRoot);
    const report = manager.UpdateProvider(ctx, provider);
    if ((report.Results ?? []).length === 1) {
      const result = report.Results[0];
      switch (result.Status) {
        case "updated":
          this.refreshRuntimes(ctx);
          if (typeof this.wakeHeartbeat === "function") {
            this.wakeHeartbeat();
          }
          return new RunnerMaintenanceResult({ Status: "updated", Version: result.To });
        case "unchanged":
          return new RunnerMaintenanceResult({ Status: "current", Version: result.From });
        case "skipped":
          return new RunnerMaintenanceResult({ Status: "skipped", Message: "当前没有可安装的托管版本" });
        default:
          break;
      }
    }
    throw new Error("unexpected managed CLI update report");
  } catch (err) {
    console.log(`manual CLI update (${provider}): ${err.message}`);
    return new RunnerMaintenanceResult({ Status: "failed", Message: "CLI 更新失败，请查看执行机器日志" });
  }
};

module.exports = {
  runnerMaintenanceKey,
  runnerMaintenanceState,
};
