// managed_cli.js —— 对应 Go 文件：internal/runner/managed_cli.go
//
// 文件作用与职责边界：
// 负责 Runner 侧托管 CLI（managed CLI）的领取协调、运行级清单锁定（pin）、
// 任务可执行路径与防自更新环境变量解析，以及托管运行时探测与任务结束时的租约释放。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(d *Daemon) ...` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `d.mu.Lock()` / `Unlock()` 在单线程 JS 中略去；
// - Go 的 `(val1, val2, error)`（如 `claimTask`）译为成功返回二元组 `[val1, val2]`、失败 `throw Error`；
// - Go 的 `(string, bool)`（如 `managedBinary`、`taskProviderBinary`）译为 `[string, boolean]` 二元组；
// - Go 的 `defer lease.Close()` 译为 `try ... finally`。

"use strict";

const { BeginClaim } = require("../managedcli/coordinator.js");
const { PinInventory, ReadInventory } = require("../managedcli/manifest.js");
const { AutoUpdateEnvironment } = require("../managedcli/providers.js");
const { Daemon } = require("./daemon.js"); // 待翻译

/**
 * 已领取任务的托管 CLI 使用状态（对应 Go `managedTask` 结构体）。
 * 保存领取租约、锁定的版本清单以及清单锁定阶段发生的错误，确保已领取任务以失败结束而非丢弃。
 */
class managedTask {
  /**
   * 创建托管任务状态实例，按 Go 零值初始化字段。
   *
   * @param {Partial<managedTask>} [init={}] 可选初始字段值。
   * @returns {managedTask} 新的 `managedTask` 实例。
   */
  constructor(init = {}) {
    this.lease = init.lease ?? null;
    this.inventory = init.inventory ?? null;
    this.err = init.err ?? null;
  }
}

/**
 * 协调托管 CLI 领取租约并向控制面领取一条任务；领取成功后按运行键锁定 CLI 版本清单并记录租约。
 * 使用场景：Daemon 领取循环调用，用于在托管 CLI 激活更新与任务执行之间保持版本一致性。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string[]} providers 当前在线支持的提供商列表。
 * @param {number} capacity 当前可领取的剩余并发槽位数。
 * @returns {[Object | null, boolean]} 返回 `[task, found]` 二元组；领取或协调失败时抛出异常。
 */
Daemon.prototype.claimTask = function claimTask(ctx, providers, capacity) {
  if (this.cfg.ManagedCLIRoot === "") {
    return this.claimTaskUncoordinated(ctx, providers, capacity);
  }
  let lease;
  try {
    lease = BeginClaim(ctx, this.cfg.ManagedCLIRoot);
  } catch (err) {
    throw new Error(`managed CLI claim coordination: ${err.message}`, { cause: err });
  }
  let task;
  let found;
  try {
    [task, found] = this.claimTaskUncoordinated(ctx, providers, capacity);
  } catch (err) {
    lease.Close();
    throw err;
  }
  if (!found || task == null) {
    lease.Close();
    return [task, found];
  }
  // 兼容旧版 WaitForTask 与 Claim，两者均保留使用租约直到任务完成。
  const state = new managedTask({ lease });
  try {
    state.inventory = PinInventory(this.cfg.ManagedCLIRoot, this.managedRunKey(task));
  } catch (err) {
    state.err = err;
  }
  if (this.managedTasks == null) {
    this.managedTasks = {};
  }
  this.managedTasks[task.ID] = state;
  return [task, true];
};

/**
 * 生成用于托管 CLI 清单锁定的运行级唯一键（格式：`<runnerID>:<runID>`）。
 * 使用场景：`claimTask` 锁定本次运行对应的托管 CLI 清单时调用。
 *
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @returns {string} 组合后的运行级锁定键。
 */
Daemon.prototype.managedRunKey = function managedRunKey(task) {
  let runID = task.RunID;
  if (runID === "" && task.Invocation != null) {
    runID = task.Invocation.RunID;
  }
  if (runID === "") {
    runID = task.ID;
  }
  return this.runnerID() + ":" + runID;
};

/**
 * 按任务 ID 读取对应的托管 CLI 任务状态。
 * 使用场景：任务执行阶段查询已锁定的托管 CLI 清单与错误状态。
 *
 * @param {string} taskID 任务 ID。
 * @returns {managedTask | null} 对应的托管任务状态对象；不存在时返回 `null`。
 */
Daemon.prototype.managedTaskState = function managedTaskState(taskID) {
  return (this.managedTasks && this.managedTasks[taskID]) ?? null;
};

/**
 * 查找指定提供商在默认提供商规格表中的默认二进制名称。
 * 使用场景：判断任务是否覆写了自定义可执行文件路径或确定 Docker 沙箱内的默认 CLI 名称。
 *
 * @param {string} provider 提供商标识（如 `"codex"`、`"claude-code"`）。
 * @returns {string} 默认二进制名称；未匹配时返回空字符串。
 */
function defaultProviderBinary(provider) {
  const { defaultProviders } = require("./detect.js"); // 待翻译
  for (const spec of defaultProviders) {
    if (spec.Kind === provider) {
      return spec.Binary;
    }
  }
  return "";
}

/**
 * 解析当前任务在宿主机原生执行时应使用的托管 CLI 可执行文件路径。
 * 使用场景：任务准备启动执行器进程或构建环境变量时，判断是否命中已锁定的托管 CLI。
 *
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @returns {[string, boolean]} 返回 `[binaryPath, ok]` 二元组；未启用托管或不可用时返回 `["", false]`。
 */
Daemon.prototype.managedBinary = function managedBinary(task) {
  const { runnerTaskSandboxDriver } = require("./daemon.js"); // 待翻译
  if (this.cfg.ManagedCLIRoot === "" || runnerTaskSandboxDriver(task).toLowerCase() === "docker") {
    return ["", false];
  }
  if (((this.cfg.ExtraBinaries && this.cfg.ExtraBinaries[task.Provider]) ?? "").trim() !== "") {
    return ["", false];
  }
  if (task.Invocation != null) {
    const binary = (task.Invocation.Executor.Binary ?? "").trim();
    if (binary !== "" && binary !== defaultProviderBinary(task.Provider)) {
      return ["", false];
    }
  }
  const state = this.managedTaskState(task.ID);
  if (state == null || state.err != null) {
    return ["", false];
  }
  return state.inventory.BinaryFor(task.Provider);
};

/**
 * 解析当前任务最终使用的提供商 CLI 可执行文件路径；若锁定清单为空则回退到宿主机传统路径而不使用刷新后的托管目录。
 * 使用场景：Runner 为任务组装执行命令前解析提供商 CLI 二进制路径。
 *
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @returns {[string, boolean]} 返回 `[binaryPath, ok]` 二元组。
 */
Daemon.prototype.taskProviderBinary = function taskProviderBinary(task) {
  const { runnerTaskSandboxDriver } = require("./daemon.js"); // 待翻译
  const { lookupCLI, providerBinaryPath } = require("./detect.js"); // 待翻译
  const [binary, ok] = this.managedBinary(task);
  if (ok) {
    return [binary, true];
  }
  if (this.cfg.ManagedCLIRoot !== "") {
    let defaultBin = defaultProviderBinary(task.Provider);
    if (runnerTaskSandboxDriver(task).toLowerCase() === "docker") {
      return [defaultBin, defaultBin !== ""];
    }
    const explicit = ((this.cfg.ExtraBinaries && this.cfg.ExtraBinaries[task.Provider]) ?? "").trim();
    if (explicit !== "") {
      defaultBin = explicit;
    }
    if (defaultBin !== "") {
      return lookupCLI(defaultBin);
    }
  }
  return providerBinaryPath(this.currentRuntimes(), task.Provider);
};

/**
 * 当任务使用托管 CLI 执行时，返回该提供商对应的禁止自动更新环境变量映射。
 * 使用场景：启动受管 CLI 子进程前注入额外环境变量。
 *
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @returns {Object.<string, string> | null} 环境变量映射对象；未使用托管 CLI 时返回 `null`。
 */
Daemon.prototype.taskManagedEnvironment = function taskManagedEnvironment(task) {
  const [, managed] = this.managedBinary(task);
  if (managed) {
    return AutoUpdateEnvironment(task.Provider);
  }
  return null;
};

/**
 * 返回任务实际使用的执行器定义副本；若命中托管 CLI 则将 `Binary` 替换为托管二进制路径。
 * 使用场景：构建任务执行命令规格时获取最终执行器定义。
 *
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @returns {Object} 执行器定义对象（`domain.ExecutorDefinition`）。
 */
Daemon.prototype.invocationExecutor = function invocationExecutor(task) {
  const executor = { ...task.Invocation.Executor };
  const [binary, ok] = this.managedBinary(task);
  if (ok) {
    executor.Binary = binary;
  }
  return executor;
};

/**
 * 在持有托管 CLI 使用租约期间读取当前清单并探测宿主机可用运行时列表，防止探测与新版本激活竞争。
 * 使用场景：Daemon 启用 `ManagedCLIRoot` 后刷新本地运行时清单时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @returns {Object[]} 探测到的运行时列表（`domain.RunnerRuntime[]`）。
 */
Daemon.prototype.detectManagedRuntimes = function detectManagedRuntimes(ctx) {
  const { detectRuntimes } = require("./detect.js"); // 待翻译
  const lease = BeginClaim(ctx, this.cfg.ManagedCLIRoot);
  try {
    const inventory = ReadInventory(this.cfg.ManagedCLIRoot);
    // 在执行 --version 探测期间保持租约，避免激活流程与探测并发竞争。
    return detectRuntimes(ctx, this.cfg.ExtraBinaries, inventory);
  } finally {
    lease.Close();
  }
};

/**
 * 从内存映射移除已结束任务的托管状态并关闭其使用租约。
 * 使用场景：任务完成、失败或取消后清理托管 CLI 占用状态时调用。
 *
 * @param {string} taskID 任务 ID。
 * @returns {void} 无返回值。
 */
Daemon.prototype.releaseManagedTask = function releaseManagedTask(taskID) {
  const state = this.managedTasks ? this.managedTasks[taskID] : null;
  if (this.managedTasks) {
    delete this.managedTasks[taskID];
  }
  if (state != null) {
    try {
      state.lease.Close();
    } catch (err) {
      console.log(`task ${taskID} release managed CLI lease: ${err.message}`);
    }
  }
};

module.exports = {
  managedTask,
  defaultProviderBinary,
};
