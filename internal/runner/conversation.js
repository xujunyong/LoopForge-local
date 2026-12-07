// conversation.js —— 对应 Go 文件：internal/runner/conversation.go
//
// 文件作用与职责边界：
// 负责在 Runner 侧处理控制面发来的原生对话进程操作请求（`conversationProcess`）：
// 校验会话键与工作区约束、为非运行工作区（托管/本地 CLI）或运行工作区（Docker/native 沙箱与读写门禁）
// 构造沙箱工厂回调，并委托 `conversationProcesses.Handle` 执行具体进程生命周期管理。
//
// Go 与 JS 语法差异说明：
// - Go 的 `errors.As(err, &stateErr)` 译为 `err instanceof ConversationStateError`；
// - Go 的 `(runtime.Sandbox, func(), error)` 工厂回调译为成功返回 `[sandbox, release]` 二元组、失败 `throw Error`；
// - Go 的 `lockConversationWorkspace` 2 秒定时轮询 `gate.TryLock()` 保留同步轮询结构，避免 `async/await` 传染调用链。

"use strict";

const path = require("node:path");

const { ConversationSandboxDriver } = require("../domain/assets.js");
const {
  RunnerWorkspaceResponse,
  WorkspaceErrorConversationState,
} = require("../domain/runner_workspace.js");
const { BeginClaim } = require("../managedcli/coordinator.js");
const { ReadInventory } = require("../managedcli/manifest.js");
const { ConversationStateError } = require("../runtime/conversation_assets.js");
const { ConversationProcessRequest } = require("../runtime/conversation_process.js");
const { ConfigureConversationSandbox } = require("../runtime/conversation_sandbox.js");
const { EnsureWorkspacePreparation } = require("../runtime/workspace_preparation.js");
const { Daemon } = require("./daemon.js");

const conversationKeyPattern = /^[a-f0-9]{64}$/;

/**
 * 处理单次原生对话进程工作区请求，校验参数、构造环境工厂并交由会话进程池执行。
 * 使用场景：工作区请求分发器收到对话进程操作请求时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {Object} request 工作区请求对象（`domain.RunnerWorkspaceRequest`）。
 * @returns {RunnerWorkspaceResponse} 工作区响应对象（成功时携带结果载荷，失败时包含状态码与错误信息）。
 */
Daemon.prototype.conversationProcess = function conversationProcess(ctx, request) {
  const { lookupCLI, providerBinaryPath } = require("./detect.js");
  const { defaultProviderBinary } = require("./managed_cli.js"); // 尚未转写
  const { runnerWorkspaceError, runnerWorkspacePayload } = require("./workspace.js"); // 尚未转写
  const { onceRelease } = require("./workspace_preparation.js"); // 尚未转写

  let req;
  try {
    const raw = Buffer.isBuffer(request.Conversation)
      ? request.Conversation.toString("utf8")
      : request.Conversation;
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    req = new ConversationProcessRequest(parsed ?? {});
  } catch {
    return new RunnerWorkspaceResponse({ Status: 400, Error: "invalid conversation process request" });
  }
  if (!conversationKeyPattern.test(req.SessionKey)) {
    return new RunnerWorkspaceResponse({ Status: 400, Error: "invalid conversation process request" });
  }

  let root = path.join(this.cfg.DefaultWorkspaceRoot, ".conversations", req.SessionKey);
  if (req.Transient) {
    if (request.RunID !== "") {
      return new RunnerWorkspaceResponse({ Status: 400, Error: "transient processes cannot use a run workspace" });
    }
    root = path.join(this.cfg.DefaultWorkspaceRoot, ".conversations", ".transient", req.SessionKey);
  }

  let workspace = "";
  if (request.RunID !== "") {
    try {
      workspace = this.runnerWorkspaceRoot(request);
    } catch (err) {
      return runnerWorkspaceError(err);
    }
    if (request.Sandbox == null || !ConversationSandboxDriver(request.Sandbox.Profile.Driver)) {
      return new RunnerWorkspaceResponse({ Status: 400, Error: "对话工作区只支持 Docker 或 native 沙箱" });
    }
  }

  const forward = this.conversationForward;
  if (forward == null) {
    return runnerWorkspaceError(new Error("conversation control channel unavailable"));
  }

  let factory;
  if (request.RunID === "") {
    factory = (envCtx, _nativeRoot) => {
      let lease = null;
      let inventory = null;
      if (this.cfg.ManagedCLIRoot !== "") {
        try {
          lease = BeginClaim(envCtx, this.cfg.ManagedCLIRoot);
          inventory = ReadInventory(this.cfg.ManagedCLIRoot);
        } catch (err) {
          if (lease != null && typeof lease.Close === "function") {
            try {
              lease.Close();
            } catch {
              // 忽略租约关闭错误
            }
          }
          throw err;
        }
      }
      const release = () => {
        if (lease != null && typeof lease.Close === "function") {
          try {
            lease.Close();
          } catch {
            // 忽略租约关闭错误
          }
        }
      };
      const provider = req.Command.Provider;
      let binary = this.cfg.ExtraBinaries ? (this.cfg.ExtraBinaries[provider] ?? "").trim() : "";
      if (binary === "" && inventory != null && typeof inventory.BinaryFor === "function") {
        [binary] = inventory.BinaryFor(provider);
      }
      if (binary === "") {
        [binary] = providerBinaryPath(this.currentRuntimes(), provider);
      }
      if (binary === "") {
        [binary] = lookupCLI(defaultProviderBinary(provider));
      }
      if (binary === "") {
        release();
        throw new Error(`执行机器未安装 CLI ${provider}`);
      }
      req.Command.Argv[0] = binary;
      return [null, release];
    };
  } else {
    factory = (envCtx, nativeRoot) => {
      const gate = this.requestGate(request);
      lockConversationWorkspace(envCtx, gate);
      let task;
      try {
        task = this.workspaceSandboxTask(workspace, request);
      } catch (err) {
        gate.Unlock();
        throw err;
      }
      let sb;
      let release;
      try {
        [sb, release] = this.acquireTaskSandbox(envCtx, task);
      } catch (err) {
        gate.Unlock();
        throw err;
      }
      try {
        ConfigureConversationSandbox(envCtx, sb, nativeRoot);
        const execution = this.workspaceExecutionSandbox(envCtx, sb, request);
        EnsureWorkspacePreparation(envCtx, execution, request.Workflow, request.Repositories, null);
      } catch (err) {
        release();
        gate.Unlock();
        throw err;
      }
      // 运行中的对话阻止重建与快照导出（写锁），同时允许其自身的交付任务以读锁共享沙箱。
      gate.Unlock();
      gate.RLock();
      const finish = onceRelease(release, () => gate.RUnlock());
      return [sb, finish];
    };
  }

  let result;
  try {
    result = this.conversationProcesses.Handle(ctx, root, workspace, request.Sandbox, req, forward, factory);
  } catch (err) {
    const response = runnerWorkspaceError(err);
    if (err instanceof ConversationStateError) {
      response.Code = WorkspaceErrorConversationState;
    }
    return response;
  }
  return runnerWorkspacePayload(result);
};

/**
 * 在最多 2 秒内轮询尝试获取工作区写锁（`gate.TryLock()`），等待被抢占的后台导出释放门禁。
 * 使用场景：运行工作区内的对话进程启动创建沙箱前调用，避免与快照导出冲突。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {Object} gate 工作区读写门禁对象（需支持 `TryLock()`）。
 * @returns {void} 获取成功无返回值；上下文取消或超时则抛出错误。
 */
function lockConversationWorkspace(ctx, gate) {
  const { newWorkspaceBusyError } = require("./workspace_edit_gate.js"); // 尚未转写
  const deadline = Date.now() + 2 * 1000;
  while (true) {
    if (ctx && ctx.aborted) {
      throw ctx.reason ?? new Error("context canceled");
    }
    if (gate.TryLock()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw newWorkspaceBusyError("workspace is in use");
    }
  }
}

module.exports = {
  conversationKeyPattern,
  lockConversationWorkspace,
};
