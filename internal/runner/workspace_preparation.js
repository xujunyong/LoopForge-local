// workspace_preparation.js —— 对应 Go 文件：internal/runner/workspace_preparation.go
//
// 文件作用与职责边界：
// 负责共享工作区的环境准备、准备状态查询、脚本完成后的准备戳记录、工作区交互终端打开
// （含并发群组工作区复用已准备环境）以及工作区执行沙箱的 Git/MCP 凭据装配。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(d *Daemon) ...` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `sync.Once` 译为闭包布尔标志 `done`，确保 `onceRelease` 仅执行一次释放回调；
// - Go 的 `sync.Map`（`d.workspacePreparing` / `d.workspacePreparation`）译为 `Map`；
// - Go 的 `context.WithCancel` / `context.WithTimeout` 译为 `AbortController` + `setTimeout`，返回 `[ctx, cancel]`；
// - Go 的 `defer` 译为 `try ... finally`；`(val, error)` 译为成功返回值、失败 `throw err`；
// - 为避免与 `workspace.js` 的潜在循环依赖，在函数内延迟 `require("./workspace.js")`。

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { AgentAssetBundle } = require("../domain/assets.js");
const { RunnerWorkspaceLayoutShared } = require("../domain/observability.js");
const { RunKindWorkspace } = require("../domain/run.js");
const { RunnerTask } = require("../domain/runner.js");
const {
  RunnerWorkspaceOperationPrepare,
  RunnerWorkspaceResponse,
} = require("../domain/runner_workspace.js");
const { WithoutUnprovisionableMCP, ProvisionMCPAssets } = require("../runtime/mcp_provision.js");
const { PrepareMCPServers } = require("../runtime/platform_mcp.js");
const { WithSandboxCredentials } = require("../runtime/remote_sandbox.js");
const { WithRepositoryCacheFor } = require("../runtime/repository_cache.js");
const { RunCredentials } = require("../runtime/runtime.js");
const {
  EnsureWorkspacePreparation,
  WorkspacePreparationStatus,
  ReadWorkspacePreparationStatus,
  WorkspacePreparationTrivial,
  WorkspacePreparationReusable,
  RecordWorkspacePreparation,
} = require("../runtime/workspace_preparation.js");
const { TerminalGitCredentials } = require("../runtime/workspace_terminal.js");
const { ReadSandboxEnvironmentIdentity } = require("../runtime/workspace_terminal_sandbox.js");
const { Daemon, checkoutInvocationRepositories, runnerTaskSandboxDriver } = require("./daemon.js"); // 待翻译
const {
  requestGateKey,
  newWorkspaceBusyError,
  workspaceBusyResponse,
  workspaceTerminalActiveResponse,
} = require("./workspace_edit_gate.js");

const runnerWorkspacePreparationTimeout = 15 * 60 * 1000;

/**
 * 根据控制面鉴权后的工作区请求构造沙箱任务描述符。
 * 控制面提供冻结的 Run 沙箱与工作流定义，浏览器侧不传递 shell 定义；
 * 拒绝旧版或不完整请求，避免回退到 Runner 宿主机环境的 shell。
 * 使用场景：工作区准备、状态查询、终端开启、浏览器启动与准备戳记录前校验并构建沙箱任务。
 *
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区操作请求。
 * @returns {import("../domain/runner.js").RunnerTask} 构造完成的沙箱任务对象；请求不合法或路径计算失败时抛出 `Error`。
 */
Daemon.prototype.workspaceSandboxTask = function workspaceSandboxTask(root, request) {
  if (request.WorkspaceLayout !== RunnerWorkspaceLayoutShared) {
    throw new Error(
      "legacy per-node workspace layout does not support environment preparation or sandbox terminals; file browsing remains available"
    );
  }
  if (request.Sandbox === null || request.Sandbox === undefined || request.Workflow === null || request.Workflow === undefined) {
    throw new Error("frozen run sandbox and workflow are required; upgrade the control plane before opening this workspace");
  }
  const relative = path.relative(this.cfg.DefaultWorkspaceRoot, root);
  return new RunnerTask({
    ID: "workspace-" + request.RunID,
    RunID: request.RunID,
    Provider: "terminal",
    Workspace: relative.split(path.sep).join("/"),
    Sandbox: request.Sandbox,
  });
};

/**
 * 将一组释放回调包装为最多执行一次的幂等释放函数（对应 Go `sync.Once`）。
 * 使用场景：沙箱引用释放与工作区读写围栏解锁可能在正常路径、错误路径或终端退出时被多次触发。
 *
 * @param {...(() => void)} callbacks 按顺序执行的释放回调函数列表（允许包含 `null`/`undefined`）。
 * @returns {() => void} 幂等释放函数。
 */
function onceRelease(...callbacks) {
  let done = false;
  return () => {
    if (done) {
      return;
    }
    done = true;
    for (const callback of callbacks) {
      if (typeof callback === "function") {
        callback();
      }
    }
  };
}

/**
 * 为工作区准备或终端准备流程构造派生上下文与取消函数。
 * 聊天式工作区（`RunKindWorkspace`）的显式准备操作随会话或控制信道取消而终止；其余操作套用 15 分钟超时。
 * 使用场景：`prepareRunnerWorkspace` 与 `handleRunnerWorkspaceTerminal` 入口处调用。
 *
 * @param {AbortSignal | null} ctx 父级上下文取消信号（`context.Context`）。
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区操作请求。
 * @returns {[AbortSignal, () => void]} 返回 `[ctx, cancel]` 二元组。
 */
function runnerWorkspacePreparationContext(ctx, request) {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(ctx.reason);
  if (ctx) {
    if (ctx.aborted) {
      controller.abort(ctx.reason);
    } else {
      ctx.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  if (request.Operation === RunnerWorkspaceOperationPrepare && request.RunKind === RunKindWorkspace) {
    // 控制面会随会话停止准备流程；控制连接断开时也会取消该工作。
    return [
      controller.signal,
      () => {
        if (ctx) {
          ctx.removeEventListener("abort", onParentAbort);
        }
        if (!controller.signal.aborted) {
          controller.abort(new Error("context canceled"));
        }
      },
    ];
  }
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(new Error("context deadline exceeded"));
    }
  }, runnerWorkspacePreparationTimeout);
  return [
    controller.signal,
    () => {
      clearTimeout(timer);
      if (ctx) {
        ctx.removeEventListener("abort", onParentAbort);
      }
      if (!controller.signal.aborted) {
        controller.abort(new Error("context canceled"));
      }
    },
  ];
}

/**
 * 执行共享工作区环境准备：检出仓库、获取或创建任务沙箱、装配 Git/MCP 凭据并运行工作区准备脚本。
 * 若同波次已有其他任务持有读围栏且现有环境状态为 `ready`，直接复用而不中断正在运行的成员。
 * 使用场景：响应 `RunnerWorkspaceOperationPrepare` 工作区请求。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区准备请求。
 * @returns {import("../domain/runner_workspace.js").RunnerWorkspaceResponse} 准备状态响应或错误响应。
 */
Daemon.prototype.prepareRunnerWorkspace = function prepareRunnerWorkspace(ctx, root, request) {
  const { runnerWorkspaceError, runnerWorkspacePayload } = require("./workspace.js");
  const [prepCtx, cancel] = runnerWorkspacePreparationContext(ctx, request);
  try {
    let task;
    try {
      task = this.workspaceSandboxTask(root, request);
    } catch (err) {
      return runnerWorkspaceError(err);
    }
    const gate = this.requestGate(request);
    const key = requestGateKey(request);
    if (!gate.TryLock()) {
      // 同波次的另一个任务（并行 SOP 分支、群组角色或共享检出中的子 SOP）持有读围栏。
      // 其正在使用的运行环境已包含所需准备戳，直接复用而不在运行成员下重跑脚本。
      if (gate.TryRLock()) {
        const state = this.runnerWorkspacePreparationStatus(prepCtx, root, request);
        gate.RUnlock();
        if (state.Status === "ready") {
          return runnerWorkspacePayload(state);
        }
      }
      if (
        !this.workspacePreparing.has(key) &&
        (this.workspaceTerminals.HasRunScope(request.RunID) ||
          (key !== request.RunID && this.workspaceTerminals.HasRunScope(key)))
      ) {
        return workspaceTerminalActiveResponse(
          "workspace is in use: a workspace terminal is still open; close it before continuing"
        );
      }
      return workspaceBusyResponse("workspace is in use; preparation waits for active execution or terminal to finish");
    }
    try {
      this.workspacePreparing.set(key, true);
      try {
        try {
          fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        } catch (err) {
          return runnerWorkspaceError(err);
        }
        const cacheCtx = WithRepositoryCacheFor(prepCtx, runnerTaskSandboxDriver(task));
        try {
          checkoutInvocationRepositories(cacheCtx, root, request.PreparationInvocation, request.RefreshCleanRepositories);
        } catch (err) {
          return runnerWorkspaceError(new Error(`prepare workspace repositories: ${err.message || err}`, { cause: err }));
        }
        let sb;
        let release;
        try {
          [sb, release] = this.acquireTaskSandbox(prepCtx, task);
        } catch (err) {
          return runnerWorkspaceError(err);
        }
        try {
          let execution;
          try {
            execution = this.workspaceExecutionSandbox(prepCtx, sb, request);
          } catch (err) {
            return runnerWorkspaceError(err);
          }
          try {
            const status = EnsureWorkspacePreparation(prepCtx, execution, request.Workflow, request.Repositories, null);
            return runnerWorkspacePayload(status);
          } catch (err) {
            return new RunnerWorkspaceResponse({ Status: 409, Error: err.message || String(err) });
          }
        } finally {
          release();
        }
      } finally {
        this.workspacePreparing.delete(key);
      }
    } finally {
      gate.Unlock();
    }
  } finally {
    cancel();
  }
};

/**
 * 处理工作区交互终端请求：非 `open` 操作直接转发到终端管理器；
 * `open` 操作校验终端授权有效期、加锁准备仓库与沙箱环境后打开带 Git 凭据的沙箱终端。
 * 使用场景：响应 `RunnerWorkspaceOperationTerminal` 请求。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录绝对路径。
 * @param {string} scope 终端所属作用域（形如 `<runID>:<ownerID>`）。
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区终端请求。
 * @param {boolean} concurrent 是否允许与运行中的群组/工作区任务并发编辑。
 * @returns {import("../runtime/workspace_terminal.js").TerminalResult} 终端操作结果；失败时抛出 `Error`。
 */
Daemon.prototype.handleRunnerWorkspaceTerminal = function handleRunnerWorkspaceTerminal(ctx, root, scope, request, concurrent) {
  if (request.Terminal.Operation !== "open") {
    return this.workspaceTerminals.HandleSandbox(ctx, null, scope, request.Terminal, null);
  }
  if (
    request.Terminal.ExpiresAt instanceof Date &&
    request.Terminal.ExpiresAt.getTime() !== 0 &&
    request.Terminal.ExpiresAt.getTime() <= Date.now()
  ) {
    throw new Error("terminal authorization has expired");
  }
  const [prepCtx, cancel] = runnerWorkspacePreparationContext(ctx, request);
  try {
    const task = this.workspaceSandboxTask(root, request);
    const gate = this.requestGate(request);
    const key = requestGateKey(request);
    if (!gate.TryLock()) {
      if (concurrent) {
        return this.openBusyGroupTerminal(prepCtx, root, scope, request, task);
      }
      throw newWorkspaceBusyError("workspace is in use; finish active execution before preparing the terminal");
    }
    const unlock = onceRelease(() => gate.Unlock());
    this.workspacePreparing.set(key, true);
    try {
      try {
        checkoutInvocationRepositories(
          WithRepositoryCacheFor(prepCtx, runnerTaskSandboxDriver(task)),
          root,
          request.PreparationInvocation
        );
      } catch (err) {
        unlock();
        throw new Error(`prepare workspace repositories: ${err.message || err}`, { cause: err });
      }
      let sb;
      let releaseSandbox;
      try {
        [sb, releaseSandbox] = this.acquireTaskSandbox(prepCtx, task);
      } catch (err) {
        unlock();
        throw err;
      }
      let release = onceRelease(releaseSandbox, unlock);
      let execution;
      try {
        execution = this.workspaceExecutionSandbox(prepCtx, sb, request);
      } catch (err) {
        release();
        throw err;
      }
      try {
        EnsureWorkspacePreparation(prepCtx, execution, request.Workflow, request.Repositories, null);
      } catch (err) {
        release();
        throw err;
      }
      if (concurrent) {
        // 群组成员可与用户并发写入，但其他准备或恢复操作不得使终端正在使用的环境失效。
        unlock();
        gate.RLock();
        release = onceRelease(releaseSandbox, () => gate.RUnlock());
      }
      try {
        return this.workspaceTerminals.HandleSandboxWithGit(
          prepCtx,
          execution,
          scope,
          request.Terminal,
          release,
          new TerminalGitCredentials({
            HTTPS: request.TerminalGitHTTPCredentials,
            SSHKeys: request.TerminalGitSSHKeys,
          })
        );
      } catch (err) {
        release();
        throw err;
      }
    } finally {
      this.workspacePreparing.delete(key);
    }
  } finally {
    cancel();
  }
};

/**
 * 为工作区准备与终端包装带有闭合 Git/MCP 凭据绑定的临时执行沙箱。
 * 该临时包装层不会被主动关闭：底层共享沙箱归 Run 沙箱注册表所有，并由调用方持有引用计数。
 * 使用场景：`prepareRunnerWorkspace`、`handleRunnerWorkspaceTerminal` 与会话流程创建执行沙箱时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {object} sb 底层共享沙箱实例（`runtime.Sandbox`）。
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区操作请求。
 * @returns {object} 绑定了凭据与 MCP 服务的执行沙箱包装对象；MCP 准备或下发失败时抛出 `Error`。
 */
Daemon.prototype.workspaceExecutionSandbox = function workspaceExecutionSandbox(ctx, sb, request) {
  const credentials = new RunCredentials();
  const inv = request.PreparationInvocation;
  if (inv !== null && inv !== undefined) {
    credentials.GitHTTPCredentials = inv.GitHTTPCredentials;
    credentials.GitSSHKeys = inv.GitSSHKeys;
    credentials.GitUserName = inv.GitUserName;
    credentials.GitUserEmail = inv.GitUserEmail;
    let servers = inv.MCPCallServers;
    if (!servers || servers.length === 0) {
      servers = inv.Assets.MCPServers;
    }
    let assets;
    try {
      [assets] = PrepareMCPServers(
        new AgentAssetBundle({ MCPServers: servers, MCPFiles: inv.Assets.MCPFiles }),
        this.mcpTarget(false)
      );
    } catch (err) {
      throw new Error(`prepare workspace MCP: ${err.message || err}`, { cause: err });
    }
    // 终端中 MCP 仅作为可选工具提供；若某 MCP 的安装脚本需要隔离沙箱，则在本地沙箱中跳过它，
    // 避免导致整个工作区不可用。
    let skipped;
    [assets, skipped] = WithoutUnprovisionableMCP(sb, assets);
    if (skipped && skipped.length > 0) {
      console.log(
        `workspace ${request.RunID}: skipped MCP ${skipped.join(", ")} (install script needs docker, bwrap or seatbelt)`
      );
    }
    try {
      ProvisionMCPAssets(ctx, sb, sb.Workspace(), assets, null);
    } catch (err) {
      throw new Error(`provision workspace MCP: ${err.message || err}`, { cause: err });
    }
    credentials.MCPServers = assets.MCPServers;
  }
  return WithSandboxCredentials(sb, credentials);
};

/**
 * 读取工作区当前环境准备就绪状态，不创建新沙箱，也不对群组成员可能正在修改的源文件重新计算哈希。
 * 仅当上次检查对应的沙箱代次仍存活且配置未变化时才视为可复用。
 * 使用场景：前端查询准备状态或并发准备时检查现有环境是否已就绪。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区请求。
 * @returns {import("../runtime/workspace_preparation.js").WorkspacePreparationStatus} 当前准备状态对象。
 */
Daemon.prototype.runnerWorkspacePreparationStatus = function runnerWorkspacePreparationStatus(ctx, root, request) {
  let state = new WorkspacePreparationStatus({ Status: "unprepared", Steps: [] });
  let task;
  try {
    task = this.workspaceSandboxTask(root, request);
  } catch (err) {
    state.Error = err.message || String(err);
    return state;
  }
  const [sb, release] = this.acquireExistingTaskSandbox(task);
  if (sb === null || sb === undefined) {
    state.Error = "工作区执行环境需要重新准备";
    return state;
  }
  try {
    state = ReadWorkspacePreparationStatus(root, sb.ID());
    if (state.Status === "preparing" && !this.workspacePreparing.has(requestGateKey(request))) {
      state.Status = "unprepared";
      state.Error = "上次工作区准备已中断，请重新准备";
    }
    if (state.Status !== "ready") {
      if (state.Status !== "preparing" && request.Workflow !== null && request.Workflow !== undefined && WorkspacePreparationTrivial(request.Workflow)) {
        return new WorkspacePreparationStatus({ Status: "ready", Steps: [] });
      }
      return state;
    }
    let epoch = "";
    let identityErr = null;
    try {
      epoch = ReadSandboxEnvironmentIdentity(ctx, sb);
    } catch (err) {
      identityErr = err;
    }
    if (identityErr !== null || !WorkspacePreparationReusable(state, request.Workflow, request.Repositories, epoch)) {
      state.Status = "unprepared";
      state.Error = "工作区执行环境或准备配置已变化，需要重新准备";
    }
    return state;
  } finally {
    release();
  }
};

/**
 * 在群组工作区已有成员运行（持有读围栏）时加入已准备好的沙箱打开交互终端。
 * 不得重跑准备脚本、不得在成员写入源码时重算哈希，也不得创建替代环境。
 * 使用场景：`handleRunnerWorkspaceTerminal` 在 `concurrent=true` 且写围栏不可获取时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录绝对路径。
 * @param {string} scope 终端所属作用域。
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区终端请求。
 * @param {import("../domain/runner.js").RunnerTask} task 对应的沙箱任务描述符。
 * @returns {import("../runtime/workspace_terminal.js").TerminalResult} 终端打开结果；环境未就绪或冲突时抛出 `Error`。
 */
Daemon.prototype.openBusyGroupTerminal = function openBusyGroupTerminal(ctx, root, scope, request, task) {
  const gate = this.requestGate(request);
  if (!gate.TryRLock()) {
    throw newWorkspaceBusyError("workspace preparation is in progress; retry after it finishes");
  }
  const [sb, releaseSandbox] = this.acquireExistingTaskSandbox(task);
  if (sb === null || sb === undefined) {
    gate.RUnlock();
    throw new Error("workspace environment is not prepared");
  }
  const release = onceRelease(releaseSandbox, () => gate.RUnlock());
  const state = ReadWorkspacePreparationStatus(root, sb.ID());
  let epoch = "";
  let identityErr = null;
  try {
    epoch = ReadSandboxEnvironmentIdentity(ctx, sb);
  } catch (err) {
    identityErr = err;
  }
  if (
    !WorkspacePreparationTrivial(request.Workflow) &&
    (identityErr !== null || !WorkspacePreparationReusable(state, request.Workflow, request.Repositories, epoch))
  ) {
    release();
    throw new Error("workspace environment changed; wait until active execution finishes before preparing");
  }
  const credentials = new RunCredentials();
  const inv = request.PreparationInvocation;
  if (inv !== null && inv !== undefined) {
    credentials.GitUserName = inv.GitUserName;
    credentials.GitUserEmail = inv.GitUserEmail;
  }
  try {
    return this.workspaceTerminals.HandleSandboxWithGit(
      ctx,
      WithSandboxCredentials(sb, credentials),
      scope,
      request.Terminal,
      release,
      new TerminalGitCredentials({
        HTTPS: request.TerminalGitHTTPCredentials,
        SSHKeys: request.TerminalGitSSHKeys,
      })
    );
  } catch (err) {
    release();
    throw err;
  }
};

/**
 * 为已按图位置执行完毕的普通 SOP 脚本记录工作区准备戳。
 * 仅对现有存活沙箱落盘准备戳，绝不新建沙箱并将其标记为就绪。
 * 使用场景：响应 `RunnerWorkspaceOperationPreparationRecord` 请求。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 准备记录请求。
 * @returns {import("../domain/runner_workspace.js").RunnerWorkspaceResponse} 更新后的准备状态响应或错误响应。
 */
Daemon.prototype.recordRunnerWorkspacePreparation = function recordRunnerWorkspacePreparation(ctx, root, request) {
  const { runnerWorkspaceError, runnerWorkspacePayload } = require("./workspace.js");
  let task;
  try {
    task = this.workspaceSandboxTask(root, request);
  } catch (err) {
    return runnerWorkspaceError(err);
  }
  const gate = this.requestGate(request);
  if (!gate.TryRLock()) {
    return workspaceBusyResponse("workspace preparation is in progress");
  }
  try {
    const [sb, release] = this.acquireExistingTaskSandbox(task);
    if (sb === null || sb === undefined) {
      return new RunnerWorkspaceResponse({
        Status: 409,
        Error: "the script execution environment is no longer available; cannot record it as prepared",
      });
    }
    try {
      let output = request.PreparationOutput || "";
      if (output.length > (32 << 10)) {
        output = output.slice(0, 32 << 10);
      }
      // 多个成功完成的群组脚本可能同时上报；在保留共享读围栏的同时，按归属键串行化准备戳合并，
      // 避免正在收尾的任务因持有读围栏而被误判为准备冲突。
      const key = requestGateKey(request);
      if (!this.workspacePreparation.has(key)) {
        this.workspacePreparation.set(key, {});
      }
      try {
        const state = RecordWorkspacePreparation(
          ctx,
          sb,
          request.Workflow,
          request.Repositories,
          request.PreparationNodeID,
          output
        );
        return runnerWorkspacePayload(state);
      } catch (err) {
        return new RunnerWorkspaceResponse({ Status: 409, Error: err.message || String(err) });
      }
    } finally {
      release();
    }
  } finally {
    gate.RUnlock();
  }
};

module.exports = {
  onceRelease,
  runnerWorkspacePreparationTimeout,
  runnerWorkspacePreparationContext,
};
