// run_sandbox.js —— 对应 Go 文件：internal/runner/run_sandbox.go
//
// 文件作用与职责边界：
// 负责管理 Runner 侧按运行与沙箱定义复用的共享沙箱生命周期：
// 计算共享沙箱指纹键与容器名、组装任务沙箱规格与 CLI 状态需求、获取或复用共享沙箱、
// 在浏览器操作时刷新活跃时间，以及在运行结束、空闲超时或 Daemon 关闭时回收沙箱。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(d *Daemon) ...` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `sync.Mutex` / `sync.Once` 在单线程 JS 中分别略去或以闭包布尔标志表达；
// - Go 的 `time.Time` 译为 `Date`（零值 `null`）；`time.Duration` 译为毫秒数；
// - Go 的 `(runtime.Sandbox, func(), error)` 译为成功返回 `[sandbox, release]` 二元组、失败 `throw Error`。

"use strict";

const crypto = require("node:crypto");
const path = require("node:path");

const { SandboxDriverDocker } = require("../domain/assets.js");
const { RuntimeAuthLocal, RuntimeAuthPersonal } = require("../domain/runner.js");
const {
  SandboxRequirements,
  CLIStateRequirement,
  ProviderRequirements,
} = require("../runtime/provider.js");
const { OpenRemoteSandbox } = require("../runtime/remote_sandbox.js");
const { SandboxResources } = require("../runtime/sandbox_environment.js");
const { Daemon } = require("./daemon.js"); // 待翻译

// 共享沙箱空闲超时时长（30 分钟）：未收到 cleanup_run 的失败运行会在超时后自动回收，后续任务可基于同一工作区重建。
const runSandboxIdleTTL = 30 * 60 * 1000;

/**
 * 同一运行下按沙箱定义共享的沙箱条目（对应 Go `runSandbox` 结构体）。
 * 类似云端路径的持久化按运行容器，在运行清理、空闲回收或 Daemon 关闭时关闭。
 */
class runSandbox {
  /**
   * 创建共享沙箱条目，按 Go 零值初始化字段。
   *
   * @param {Partial<runSandbox>} [init={}] 可选初始字段值。
   * @returns {runSandbox} 新的 `runSandbox` 实例。
   */
  constructor(init = {}) {
    this.runID = init.runID ?? "";
    this.sandbox = init.sandbox ?? null;
    this.active = init.active ?? 0;
    this.lastUsed = init.lastUsed ?? null;
  }
}

/**
 * 获取任务执行所需的沙箱实例及使用完毕后的释放回调；共享检出任务按定义复用同一沙箱，其他任务创建一次性沙箱。
 * 使用场景：Daemon 启动沙箱化任务执行前调用，并在任务退出时调用返回的 `release` 回调。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @returns {[Object, Function]} 返回 `[sandbox, release]` 二元组；缺少冻结沙箱定义或打开失败时抛出异常。
 */
Daemon.prototype.acquireTaskSandbox = function acquireTaskSandbox(ctx, task) {
  if (task.Sandbox == null) {
    throw new Error("frozen run sandbox definition is required");
  }
  const [requirements, resources] = taskSandboxSpec(task);
  const [key, id, shared] = runSandboxKey(task, requirements, resources);
  if (!shared || this.cfg.DisableRunSandboxReuse) {
    const sandbox = OpenRemoteSandbox(
      ctx,
      task.ID,
      this.taskWorkspace(task),
      task.Sandbox.Profile,
      requirements,
      resources
    );
    return [
      sandbox,
      () => {
        try {
          sandbox.Close(null);
        } catch {
          // 忽略关闭错误，与 Go `_ = sandbox.Close(context.Background())` 一致。
        }
      },
    ];
  }
  if (this.runSandboxes == null) {
    this.runSandboxes = {};
  }
  let entry = this.runSandboxes[key];
  if (entry == null) {
    entry = new runSandbox({ runID: task.RunID });
    this.runSandboxes[key] = entry;
  }
  entry.active += 1;
  let released = false;
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    entry.active -= 1;
    entry.lastUsed = new Date();
  };
  if (entry.sandbox == null) {
    try {
      entry.sandbox = OpenRemoteSandbox(
        ctx,
        id,
        this.taskWorkspace(task),
        task.Sandbox.Profile,
        requirements,
        resources
      );
    } catch (err) {
      release();
      throw err;
    }
  }
  return [entry.sandbox, release];
};

/**
 * 关闭指定运行下的全部共享沙箱。
 * 使用场景：控制面下发 `cleanup_run` 清理运行资源时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} runID 运行 ID。
 * @returns {void} 无返回值。
 */
Daemon.prototype.closeRunSandboxes = function closeRunSandboxes(ctx, runID) {
  this.closeSharedSandboxes(ctx, (entry) => entry.runID === runID);
};

/**
 * 刷新指定运行下已释放共享沙箱的最近使用时间，防止用户正在操作面板浏览器时被空闲回收器误关。
 * 使用场景：面板浏览器产生交互操作时保活对应运行的共享沙箱。
 *
 * @param {string} runID 运行 ID。
 * @returns {void} 无返回值。
 */
Daemon.prototype.touchRunSandboxes = function touchRunSandboxes(runID) {
  for (const entry of Object.values(this.runSandboxes ?? {})) {
    if (entry.runID === runID && entry.lastUsed != null) {
      entry.lastUsed = new Date();
    }
  }
};

/**
 * 回收空闲时间超过指定阈值的共享沙箱。
 * 使用场景：Daemon 后台定时巡检调用，清理长期未活跃的共享沙箱容器。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {number} idle 允许的最大空闲时长（毫秒）。
 * @returns {void} 无返回值。
 */
Daemon.prototype.reapIdleRunSandboxes = function reapIdleRunSandboxes(ctx, idle) {
  const cutoff = new Date(Date.now() - idle);
  this.closeSharedSandboxes(
    ctx,
    (entry) => entry.active === 0 && entry.lastUsed != null && entry.lastUsed.getTime() < cutoff.getTime()
  );
};

/**
 * 在 Daemon 关闭时关闭全部共享沙箱，避免重启后残留无法追踪的容器。
 * 使用场景：Runner 进程优雅退出阶段调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @returns {void} 无返回值。
 */
Daemon.prototype.closeAllRunSandboxes = function closeAllRunSandboxes(ctx) {
  this.closeSharedSandboxes(ctx, () => true);
};

/**
 * 从共享沙箱表移除所有满足筛选条件的条目并逐个关闭其底层沙箱。
 * 使用场景：`closeRunSandboxes`、`reapIdleRunSandboxes`、`closeAllRunSandboxes` 的公共关闭实现。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {function(runSandbox): boolean} match 判断条目是否需要关闭的筛选函数。
 * @returns {void} 无返回值。
 */
Daemon.prototype.closeSharedSandboxes = function closeSharedSandboxes(ctx, match) {
  const entries = [];
  for (const [key, entry] of Object.entries(this.runSandboxes ?? {})) {
    if (match(entry)) {
      entries.push(entry);
      delete this.runSandboxes[key];
    }
  }
  for (const entry of entries) {
    if (entry.sandbox != null) {
      try {
        entry.sandbox.Close(ctx);
      } catch {
        // 忽略关闭错误，与 Go `_ = entry.sandbox.Close(ctx)` 一致。
      }
      entry.sandbox = null;
    }
  }
};

/**
 * 为共享工作区任务计算共享沙箱复用键与带 `rt-` 前缀的容器标识 ID；不满足共享条件时返回 `["", "", false]`。
 * 使用场景：`acquireTaskSandbox` 与 `acquireExistingTaskSandbox` 定位共享沙箱槽位。
 *
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @param {SandboxRequirements} requirements 沙箱能力需求。
 * @param {SandboxResources} resources 沙箱资源定义（如 Dockerfile）。
 * @returns {[string, string, boolean]} 返回 `[key, id, shared]` 三元组。
 */
function runSandboxKey(task, requirements, resources) {
  const runID = (task.RunID ?? "").trim();
  if (runID === "" || task.Sandbox == null || !sharedRunWorkspace(task.Workspace)) {
    return ["", "", false];
  }
  let spec;
  try {
    spec = JSON.stringify({
      Profile: task.Sandbox.Profile,
      Requirements: requirements,
      Resources: resources,
    });
  } catch {
    return ["", "", false];
  }
  const fingerprint = crypto.createHash("sha256").update(spec).digest("hex").slice(0, 12);
  return [`${runID}|${fingerprint}`, `rt-run-${containerSafe(runID)}-${fingerprint}`, true];
}

/**
 * 判断工作区相对路径是否为某次运行的共享检出目录（格式 `runs/<run>/workspace`）。
 * 使用场景：`runSandboxKey` 判定任务是否允许复用按运行共享的沙箱。
 *
 * @param {string} workspace 工作区相对路径。
 * @returns {boolean} 是否为标准运行共享检出路径。
 */
function sharedRunWorkspace(workspace) {
  const parts = path.posix.normalize(workspace).split("/");
  return (
    parts.length === 3 &&
    parts[0] === "runs" &&
    parts[1] !== "" &&
    parts[1] !== "." &&
    parts[1] !== ".." &&
    parts[2] === "workspace"
  );
}

/**
 * 将字符串中不符合 Docker 容器名字符集的字符替换为连字符 `-`。
 * 使用场景：`runSandboxKey` 拼接安全容器名后缀。
 *
 * @param {string} v 原始标识字符串（如运行 ID）。
 * @returns {string} 仅包含字母、数字、`-`、`_`、`.` 的安全字符串。
 */
function containerSafe(v) {
  let out = "";
  for (const ch of v) {
    const code = ch.charCodeAt(0);
    const ok =
      (code >= 97 && code <= 122) || // a-z
      (code >= 65 && code <= 90) || // A-Z
      (code >= 48 && code <= 57) || // 0-9
      ch === "-" ||
      ch === "_" ||
      ch === ".";
    out += ok ? ch : "-";
  }
  return out;
}

/**
 * 根据任务冻结的沙箱配置、提供商类型与认证模式构造沙箱能力需求与资源定义（Dockerfile）。
 * 使用场景：`acquireTaskSandbox` 与 `acquireExistingTaskSandbox` 打开或匹配沙箱前调用。
 *
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @returns {[SandboxRequirements, SandboxResources]} 返回 `[requirements, resources]` 二元组。
 */
function taskSandboxSpec(task) {
  const resources = new SandboxResources();
  if (task.Sandbox.Dockerfile != null) {
    resources.Dockerfile = task.Sandbox.Dockerfile;
  }
  // 兼容在 RunnerLoginRelay 字段引入前入队的旧任务，仍可按认证模式推断是否需要 Codex 登录中继。
  const codexLoginRelay =
    task.Invocation != null &&
    task.Invocation.CredentialSource === RuntimeAuthLocal &&
    task.Provider === "codex" &&
    (task.Sandbox.Profile.Driver ?? "").trim() === SandboxDriverDocker;
  const frozen = task.Sandbox.Requirements;
  if (frozen != null) {
    const requirements = new SandboxRequirements({
      PrivateHome: frozen.PrivateHome,
      BunFS: frozen.BunFS,
      RunnerLoginRelay: frozen.RunnerLoginRelay || codexLoginRelay,
    });
    for (const state of frozen.CLIStates ?? []) {
      requirements.CLIStates.push(
        new CLIStateRequirement({
          Directory: state.Directory,
          Files: [...(state.Files ?? [])],
        })
      );
    }
    return [requirements, resources];
  }
  const requirements = ProviderRequirements(task.Provider);
  requirements.RunnerLoginRelay = codexLoginRelay;
  if (task.Invocation != null && task.Invocation.CredentialSource !== RuntimeAuthPersonal) {
    switch (task.Provider) {
      case "codex":
        requirements.CLIStates = [new CLIStateRequirement({ Directory: ".codex" })];
        break;
      case "claude-code":
        requirements.CLIStates = [new CLIStateRequirement({ Directory: ".claude", Files: [".claude.json"] })];
        break;
      case "codebuddy":
        requirements.CLIStates = [new CLIStateRequirement({ Directory: ".codebuddy", Files: [".codebuddy.json"] })];
        break;
      default:
        break;
    }
  }
  return [requirements, resources];
}

/**
 * 仅借用已存在的匹配共享沙箱引用而不新建容器，防止状态读取操作在 Agent 仍占用上一代工作区时误建替代容器。
 * 使用场景：工作区终端、浏览器或状态探测等只读/附着操作复用现成共享沙箱时调用。
 *
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @returns {[Object | null, Function | null]} 返回 `[sandbox, release]` 二元组；无匹配运行中共享沙箱时返回 `[null, null]`。
 */
Daemon.prototype.acquireExistingTaskSandbox = function acquireExistingTaskSandbox(task) {
  const { onceRelease } = require("./workspace_preparation.js"); // 待翻译
  if (task.Sandbox == null || this.cfg.DisableRunSandboxReuse) {
    return [null, null];
  }
  const [requirements, resources] = taskSandboxSpec(task);
  const [key, , shared] = runSandboxKey(task, requirements, resources);
  if (!shared) {
    return [null, null];
  }
  const entry = this.runSandboxes ? this.runSandboxes[key] : null;
  if (entry == null) {
    return [null, null];
  }
  entry.active += 1;
  const release = onceRelease(() => {
    entry.active -= 1;
    entry.lastUsed = new Date();
  });
  const sb = entry.sandbox;
  if (sb == null) {
    release();
    return [null, null];
  }
  return [sb, release];
};

module.exports = {
  runSandboxIdleTTL,
  runSandbox,
  runSandboxKey,
  sharedRunWorkspace,
  containerSafe,
  taskSandboxSpec,
};
