// workspace_edit_gate.js —— 对应 Go 文件：internal/runner/workspace_edit_gate.go
//
// 文件作用与职责边界：
// 负责 Runner 侧工作区读写围栏（gate）的归属键解析、按归属 Run 维护读写锁映射，
// 以及封装工作区忙碌错误（`workspaceBusyError`）与标准 409 冲突响应。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Map`（`d.workspaceGates`）译为 `Map`，每个键对应一个实现 `TryLock`/`Unlock`/`RLock`/`TryRLock`/`RUnlock` 的围栏状态对象；
// - Go 的 `(d *Daemon) workspaceGate/requestGate/taskGateKey` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `workspaceBusyError` 结构体实现 `Error` 接口，译为继承内置 `Error` 的类，以便 `isWorkspaceBusyError` 通过 `instanceof` 与 `cause` 链识别。

"use strict";

const path = require("node:path");

const { RunnerWorkspaceLayoutShared } = require("../domain/observability.js");
const {
  RunnerWorkspaceResponse,
  WorkspaceErrorBusy,
  WorkspaceErrorTerminalActive,
} = require("../domain/runner_workspace.js");
const { Daemon } = require("./daemon.js"); // 待翻译

/**
 * 获取或创建指定归属键对应的工作区读写围栏（`RWMutex` 语义）。
 * 键对应真正拥有工作区目录的 Run（而非发起请求的 Run）：子 SOP 在父级检出目录中执行，
 * 因此子 SOP 任务必须与父级的准备、恢复与快照操作互斥。
 * 使用场景：工作区文件读写、终端、准备、恢复、快照及任务执行加锁前调用。
 *
 * @param {string} key 工作区归属 Run ID 键。
 * @returns {{ TryLock: () => boolean, Unlock: () => void, RLock: () => void, TryRLock: () => boolean, RUnlock: () => void }} 读写围栏对象。
 */
Daemon.prototype.workspaceGate = function workspaceGate(key) {
  if (!this.workspaceGates.has(key)) {
    let locked = false;
    let readers = 0;
    this.workspaceGates.set(key, {
      TryLock() {
        if (locked || readers > 0) {
          return false;
        }
        locked = true;
        return true;
      },
      Unlock() {
        locked = false;
      },
      RLock() {
        readers++;
      },
      TryRLock() {
        if (locked) {
          return false;
        }
        readers++;
        return true;
      },
      RUnlock() {
        if (readers > 0) {
          readers--;
        }
      },
    });
  }
  return this.workspaceGates.get(key);
};

/**
 * 解析工作区请求对应的围栏归属键，解析规则与 `runnerWorkspaceRoot` 保持一致。
 * 使用场景：在共享工作区布局下优先使用 `WorkspaceRunID`，否则回退到 `RunID`。
 *
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区操作请求。
 * @returns {string} 规范化去空白后的工作区归属键。
 */
function requestGateKey(request) {
  if (request.WorkspaceLayout === RunnerWorkspaceLayoutShared) {
    const owner = String(request.WorkspaceRunID || "").trim();
    if (owner !== "") {
      return owner;
    }
  }
  return String(request.RunID || "").trim();
}

/**
 * 根据工作区请求获取对应的读写围栏对象。
 * 使用场景：处理工作区读写、准备、恢复、检查点与终端请求时获取围栏。
 *
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区操作请求。
 * @returns {{ TryLock: () => boolean, Unlock: () => void, RLock: () => void, TryRLock: () => boolean, RUnlock: () => void }} 读写围栏对象。
 */
Daemon.prototype.requestGate = function requestGate(request) {
  return this.workspaceGate(requestGateKey(request));
};

/**
 * 根据任务实际运行的工作区目录推导其围栏归属键：
 * 共享布局为 `runs/<owner>/workspace`，旧版按节点布局为 `runs/<run>/<node>`，
 * 两者均解析到请求所加锁的 Run 目录名；解析失败时回退为 `task.RunID`。
 * 使用场景：任务启动前为共享或独立工作区获取读/写围栏。
 *
 * @param {import("../domain/runner.js").RunnerTask} task 当前 Runner 任务。
 * @returns {string} 推导出的工作区围栏归属键。
 */
Daemon.prototype.taskGateKey = function taskGateKey(task) {
  try {
    const root = path.resolve(this.cfg.DefaultWorkspaceRoot);
    const workspace = path.resolve(this.taskWorkspace(task));
    const rel = path.relative(root, workspace);
    const parts = rel.split(path.sep).join("/").split("/");
    if (parts.length >= 2 && parts[0] === "runs" && parts[1] !== "" && parts[1] !== "." && parts[1] !== "..") {
      return parts[1];
    }
  } catch (_) {
    // 路径解析失败时回退至 task.RunID
  }
  return task.RunID;
};

/**
 * 表示瞬时工作区围栏冲突错误（对应 Go `workspaceBusyError`）。
 * 调用方可在当前持有者（任务、准备或快照）释放围栏后重试。
 */
class workspaceBusyError extends Error {
  /**
   * 创建工作区忙碌错误实例。
   *
   * @param {string} [message=""] 冲突提示信息。
   */
  constructor(message = "") {
    super(message);
    this.name = "workspaceBusyError";
    this.message = message;
  }

  /**
   * 返回错误消息字符串（对应 Go `Error() string` 方法）。
   *
   * @returns {string} 错误提示文本。
   */
  Error() {
    return this.message;
  }
}

/**
 * 构造一个 `workspaceBusyError` 错误对象。
 * 使用场景：尝试获取工作区围栏失败且允许调用方稍后重试时返回/抛出。
 *
 * @param {string} message 冲突提示信息。
 * @returns {workspaceBusyError} 工作区忙碌错误实例。
 */
function newWorkspaceBusyError(message) {
  return new workspaceBusyError(message);
}

/**
 * 判断错误对象（或其 `cause` 链中）是否包含 `workspaceBusyError`。
 * 使用场景：处理终端等操作失败时区分可重试的忙碌冲突与普通 409 业务错误。
 *
 * @param {unknown} err 待检查的错误对象。
 * @returns {boolean} 是否为工作区忙碌错误。
 */
function isWorkspaceBusyError(err) {
  let cur = err;
  while (cur) {
    if (cur instanceof workspaceBusyError) {
      return true;
    }
    cur = cur.cause;
  }
  return false;
}

/**
 * 构造 HTTP 409 工作区忙碌响应。
 * 使用场景：因并发任务、准备或快照持有围栏导致操作暂时无法执行时返回给控制面。
 *
 * @param {string} message 错误提示信息。
 * @returns {import("../domain/runner_workspace.js").RunnerWorkspaceResponse} 状态码为 409、错误码为 `WorkspaceErrorBusy` 的响应。
 */
function workspaceBusyResponse(message) {
  return new RunnerWorkspaceResponse({
    Status: 409,
    Code: WorkspaceErrorBusy,
    Error: message,
  });
}

/**
 * 构造 HTTP 409 工作区终端活跃冲突响应。
 * 此类冲突不能靠单纯等待自动恢复，需要用户先关闭正在占用的工作区终端。
 * 使用场景：执行恢复、快照或准备操作时检测到仍有未关闭的交互终端。
 *
 * @param {string} message 错误提示信息。
 * @returns {import("../domain/runner_workspace.js").RunnerWorkspaceResponse} 状态码为 409、错误码为 `WorkspaceErrorTerminalActive` 的响应。
 */
function workspaceTerminalActiveResponse(message) {
  return new RunnerWorkspaceResponse({
    Status: 409,
    Code: WorkspaceErrorTerminalActive,
    Error: message,
  });
}

module.exports = {
  requestGateKey,
  workspaceBusyError,
  newWorkspaceBusyError,
  isWorkspaceBusyError,
  workspaceBusyResponse,
  workspaceTerminalActiveResponse,
};
