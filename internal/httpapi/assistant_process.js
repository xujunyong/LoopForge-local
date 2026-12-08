"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_process.go
 * 职责边界：驱动本机与远端 Runner 上的对话 CLI 进程生命周期（prepare / resetAssets / sync /
 * start / write / poll / stop / discard），处理工作区沙箱租约、Git 凭据绑定、技能符号链接清理告警、
 * 辅助调用执行上下文，以及 Runner CLI 连通性测试。
 */

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Current: currentConfig } = require("../config/config.js");
const { AssistantModePlatform, AssistantModeWorkspace } = require("../domain/assistant.js");
const { ConversationSandboxDriver } = require("../domain/assets.js");
const { TelemetryEvent } = require("../domain/run.js");
const {
  RunnerStatusOnline,
  RunnerVersionConversationCLI,
  RunnerVersionCLISettings,
  RunnerVersionCodeBuddyBaseURL,
  RunnerVersionGitHTTP,
} = require("../domain/runner.js");
const {
  RunnerWorkspaceRequest,
  RunnerWorkspaceOperationConversationCLI,
  WorkspaceErrorConversationState,
} = require("../domain/runner_workspace.js");
const { WithSSHKnownHostsLookup } = require("../gitwork/ssh_known_hosts.js");
const { AgentCLIBinary } = require("../runtime/agent_cli.js");
const { CLIVersionEvent } = require("../runtime/cli_version.js");
const {
  ConversationAssetDirectory,
  ConversationAsset,
  ConversationStateError,
} = require("../runtime/conversation_assets.js");
const {
  ConversationProcessRequest,
  ConversationFile,
  ErrConversationNotStarted,
  ConversationCommandFor,
  NewConversationProcessID,
  ConversationStdinPath,
} = require("../runtime/conversation_process.js");
const { WithCommandEnvironment } = require("../runtime/remote_sandbox.js");
const { SessionGatewayEnv } = require("../runtime/git_credential_helper.js");
const { BindGitWorkspace } = require("../runtime/runtime.js");
const { AgentToolSession, agentToolSessions } = require("./agent_tool_session.js");
const { errAgentToolInvalidSession } = require("./agent_tool_catalog.js");
const { assistantDiagnosticsFrom, sanitizeAssistantDiagnostic } = require("./assistant_diagnostics.js");
const { assistantLimitedImageInput } = require("./assistant_engine_cli.js");
const {
  assistantEngineCodeBuddy,
  assistantEngineCodex,
  assistantEngineClaude,
  assistantDiscoveredModelsFor,
  assistantEngineBuiltinModels,
} = require("./assistant_engines.js");
const { errAssistantExecutionUnavailable } = require("./assistant_failure.js");
const { loadAssistantModels, personalCodeBuddyCatalog } = require("./assistant_models.js");
const { nativeApprovalPhase } = require("./assistant_native_approval.js");

const assistantHelperExecutionKey = Symbol("assistantHelperExecutionKey");
const maxConversationInputChunk = 1 << 20;

let conversationProcessStopTimeout = 30 * 1000;
let conversationProcessBusyMaxDelay = 3200;

/**
 * 辅助调用（如标题生成、摘要）在指定执行机器上运行时的绑定上下文。
 */
class assistantHelperExecution {
  /**
   * 构造辅助执行绑定对象。
   * @param {object} [init={}] 初始字段（h、owner、target）。
   */
  constructor(init = {}) {
    this.h = init.h || null;
    this.owner = init.owner || 0;
    this.target = init.target || null;
  }
}

/**
 * 若执行目标指定了 Runner，则在上下文中附加辅助执行绑定信息。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} ctx 基础上下文。
 * @param {number} owner 会话归属用户 ID。
 * @param {object|null} target 执行目标（domain.AssistantExecutionTarget）。
 * @returns {object} 附带绑定信息的上下文。
 */
function helperExecutionContext(ctx, owner, target) {
  if (!target || target.RunnerID === "") {
    return ctx;
  }
  return { ...(ctx || {}), [assistantHelperExecutionKey]: new assistantHelperExecution({ h: this, owner, target: { ...target } }) };
}

/**
 * 从上下文中提取辅助 CLI 执行器与是否启用执行机器本机登录态。
 * @param {object} ctx 上下文。
 * @param {string} root 临时会话根目录。
 * @param {number} actorID 发起用户 ID。
 * @param {string} engine CLI 引擎标识。
 * @returns {[Function|null, boolean]} [执行函数, 是否启用本机登录]。
 */
function helperCLIExecution(ctx, root, actorID, engine) {
  const { newAssistantSessionID } = require("./assistant_session.js"); // 尚未转写的同包文件，保留未来路径
  const bound = ctx && ctx[assistantHelperExecutionKey];
  if (!bound) {
    return [null, false];
  }
  const s = new AgentToolSession({
    ChatOwnerID: bound.owner,
    ChatSessionID: "helper-" + newAssistantSessionID(),
    ExecutionRunnerID: bound.target.RunnerID,
    RuntimeMode: AssistantModePlatform,
  });
  s.runnerLogin = bound.h.assistantUsesRunnerLogin(actorID, bound.target, engine);
  return [bound.h.conversationExecutor(s, root), s.runnerLogin];
}

/**
 * 构造绑定到特定会话与执行目标的对话 CLI 执行器函数，统一编排本地进程与远端 Runner RPC 生命周期。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {AgentToolSession} s 工具会话对象。
 * @param {string} root 本地暂存会话根目录。
 * @returns {Function} 异步/同步兼容的 CLI 执行函数 `(ctx, cwd, command, credentials, sink) => Promise<string>`。
 */
function conversationExecutor(s, root) {
  const { assistantControlScopeFrom } = require("./assistant_tasks.js"); // 尚未转写的同包文件，保留未来路径
  const { sopStopped } = require("./assistant_workspace.js"); // 尚未转写的同包文件，保留未来路径
  const { agentToolGateway, withAgentToolToken, agentToolMCPURL } = require("./agent_tool_gateway.js"); // 尚未转写的同包文件，保留未来路径

  return async (ctx, _cwd, command, credentials, sink) => {
    s.nativePhaseClosed = false;
    const phase = nativeApprovalPhase(s.Token);
    const generation = s.ctx ? assistantControlScopeFrom(s.ctx).GenerationID : "";
    let preparing = true;
    let stopDone = false;

    const wrapPreparing = (err) => {
      if (preparing && err) {
        const wrapped = new Error(`${ErrConversationNotStarted.message}: ${err.message}`);
        wrapped.cause = ErrConversationNotStarted;
        return wrapped;
      }
      return err;
    };

    try {
      const key = crypto.createHash("sha256").update(`${s.ChatOwnerID}/${s.ChatSessionID}`, "utf8").digest("hex");
      let request = new RunnerWorkspaceRequest({ Operation: RunnerWorkspaceOperationConversationCLI });
      let workspace = "";
      if (s.RuntimeMode === AssistantModeWorkspace) {
        const runID = s.workspaceRun();
        let [run, ok] = this.repo.RunState(runID);
        if (!ok) {
          throw new Error("工作区不存在");
        }
        if (run.ExecutionContext.ExecutionRunnerID !== s.ExecutionRunnerID) {
          throw new Error("工作区与会话不在同一执行机器");
        }
        if (!run.IsWorkspace() && !sopStopped(run)) {
          throw new Error("SOP 正在执行，请先暂停后接管工作区");
        }
        if (s.workspaceTurn) {
          ctx = s.workspaceTurn.lease(ctx, runID);
          [run, ok] = this.repo.RunState(runID);
          if (!ok) {
            throw new Error("工作区不存在");
          }
        }
        request = this.engine.TrustedWorkspaceRequest(runID, request);
        if (!request.Sandbox || !ConversationSandboxDriver(request.Sandbox.Profile.Driver)) {
          throw new Error("对话工作区只支持 Docker 或 native 沙箱");
        }
        if (s.ExecutionRunnerID === "") {
          const [localWs, reason] = this.engine.LocalRunWorkspace(run);
          if (!localWs) {
            throw new Error(`工作区暂不可用：${reason}`);
          }
          workspace = localWs;
        }
      }

      const call = async (callCtx, req) => {
        const preDispatchError = (err) => {
          if (req.Operation === "start") {
            const wrapped = new Error(`${ErrConversationNotStarted.message}: ${err.message}`);
            wrapped.cause = ErrConversationNotStarted;
            throw wrapped;
          }
          throw err;
        };
        req.SessionKey = key;
        req.Transient = Boolean(s.transient);
        req.SourceRoot = root;
        if (s.ExecutionRunnerID === "") {
          const forward = (toolCtx, token, body) => {
            const [bound, ok] = agentToolSessions.get(token);
            if (!ok || bound !== s) {
              throw errAgentToolInvalidSession;
            }
            const rpc = JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body || ""));
            const response = new agentToolGateway({ deps: this.deps }).handleRPC(withAgentToolToken(toolCtx, token), bound, rpc);
            if (!response) {
              return null;
            }
            return JSON.stringify(response);
          };
          let factory = null;
          if (request.RunID !== "") {
            factory = (envCtx, nativeRoot) => this.engine.AcquireConversationCLI(envCtx, request.RunID, nativeRoot);
          }
          callCtx = WithSSHKnownHostsLookup(callCtx, this.repo.PlatformSSHKnownHosts.bind(this.repo));
          try {
            return this.conversationProcesses.Handle(callCtx, root, workspace, request.Sandbox, req, forward, factory);
          } catch (err) {
            if (req.Operation === "start") {
              const wrapped = new Error(`${ErrConversationNotStarted.message}: ${err.message}`);
              wrapped.cause = ErrConversationNotStarted;
              throw wrapped;
            }
            throw err;
          }
        }
        if (!this.runnerControls) {
          preDispatchError(errAssistantExecutionUnavailable);
        }
        const [runner, ok] = this.repo.Runner(s.ExecutionRunnerID);
        if (!ok || runner.Status !== RunnerStatusOnline) {
          preDispatchError(errAssistantExecutionUnavailable);
        }
        if (!runner.SupportsConversationCLI()) {
          preDispatchError(new Error(`执行机器需升级至 ${RunnerVersionConversationCLI}`));
        }
        if ((s.runnerLogin || s.transient) && !runner.SupportsCLISettings()) {
          preDispatchError(new Error(`执行机器需升级至 ${RunnerVersionCLISettings} 才能使用对话本机登录和 CLI 测试`));
        }
        if (
          req.Command &&
          req.Command.Provider === assistantEngineCodeBuddy &&
          req.Command.Credentials &&
          req.Command.Credentials.CodeBuddy &&
          req.Command.Credentials.CodeBuddy.BaseURL !== "" &&
          !runner.SupportsCodeBuddyBaseURL()
        ) {
          preDispatchError(new Error(`执行机器需升级至 ${RunnerVersionCodeBuddyBaseURL} 才能使用 CodeBuddy Base URL`));
        }
        const envelope = new RunnerWorkspaceRequest({ ...request, Conversation: JSON.stringify(req) });
        let response;
        try {
          response = this.runnerControls.requestWorkspace(callCtx, s.ExecutionRunnerID, envelope);
          for (let delay = 50; response.Status === 429 && delay <= conversationProcessBusyMaxDelay; delay *= 2) {
            await new Promise((resolve) => setTimeout(resolve, delay));
            if (callCtx && callCtx.aborted) {
              throw new Error("context canceled");
            }
            response = this.runnerControls.requestWorkspace(callCtx, s.ExecutionRunnerID, envelope);
          }
        } catch (err) {
          const wrapped = new Error(`${errAssistantExecutionUnavailable.message}: ${err.message}`);
          wrapped.cause = errAssistantExecutionUnavailable;
          throw wrapped;
        }
        if (response.Error !== "") {
          const responseErr =
            response.Code === WorkspaceErrorConversationState
              ? new ConversationStateError(response.Error)
              : new Error(response.Error);
          if (req.Operation === "start") {
            const wrapped = new Error(`${ErrConversationNotStarted.message}: ${responseErr.message}`);
            wrapped.cause = ErrConversationNotStarted;
            throw wrapped;
          }
          throw responseErr;
        }
        return JSON.parse(Buffer.isBuffer(response.Payload) ? response.Payload.toString("utf8") : String(response.Payload || "{}"));
      };

      try {
        const prepared = await call(ctx, new ConversationProcessRequest({ Operation: "prepare" }));
        reportRemovedConversationSkillLinks(ctx, s.User, prepared.RemovedSkillLinks, s.Notify);
        if (command.Stdin instanceof assistantLimitedImageInput) {
          command = command.Stdin.fit(command, root, prepared.Root);
        }
        if (s.ExecutionRunnerID !== "") {
          let files = conversationInputFiles(root);
          await call(ctx, new ConversationProcessRequest({ Operation: "resetAssets" }));
          while (files.length > 0) {
            let n = 0;
            let bytes = 0;
            while (n < files.length && n < 32 && bytes + files[n].Data.length <= (10 << 20)) {
              bytes += files[n].Data.length;
              n++;
            }
            await call(ctx, new ConversationProcessRequest({ Operation: "sync", Files: files.slice(0, n) }));
            files = files.slice(n);
          }
        }
        command = WithCommandEnvironment(command, { AGENTFLOW_NATIVE_APPROVAL_URL: agentToolMCPURL(s.Token) });
        if (s.RuntimeMode === AssistantModeWorkspace) {
          [command, credentials] = this.bindWorkspaceGit(ctx, s, command, credentials);
        }
        const wire = ConversationCommandFor(command, credentials);
        wire.RunnerLogin = Boolean(s.runnerLogin);
        if (s.ExecutionRunnerID !== "") {
          wire.Argv[0] = assistantEngineBinary(command.Provider);
        }
        const id = NewConversationProcessID();

        const stopProcess = async () => {
          if (stopDone) {
            return;
          }
          stopDone = true;
          try {
            await waitConversationProcessStop(ctx, id, call, null);
          } catch (err) {
            const diag = assistantDiagnosticsFrom(ctx);
            if (diag) {
              diag.platform("cli.stop_abandoned", `停止原生进程超过 ${conversationProcessStopTimeout}ms 仍未确认（${err.message}），放弃等待`, s.User);
            }
          }
        };

        preparing = false;
        let started;
        try {
          started = await call(
            ctx,
            new ConversationProcessRequest({
              Operation: "start",
              ID: id,
              Command: wire,
              Token: s.Token,
              Gateway: currentConfig().AgentToolGateway,
              ReportVersion: assistantDiagnosticsFrom(ctx) !== null,
            })
          );
        } catch (err) {
          if (err && err.cause === ErrConversationNotStarted) {
            stopDone = true;
          }
          throw err;
        }

        try {
          if (command.Stdin) {
            const rootPath = ConversationStdinPath(root, command.Provider);
            const workspacePath = ConversationStdinPath(path.join(root, "ws"), command.Provider);
            const rawStdin = Buffer.isBuffer(command.Stdin)
              ? command.Stdin.toString("utf8")
              : typeof command.Stdin.Bytes === "function"
                ? command.Stdin.Bytes().toString("utf8")
                : String(command.Stdin || "");
            let rest = rawStdin;
            while (rest.length > 0) {
              const end = conversationInputChunkLen(rest, workspacePath, rootPath);
              await call(ctx, new ConversationProcessRequest({ Operation: "write", ID: started.ID, Data: rest.slice(0, end) }));
              rest = rest.slice(end);
            }
            await call(ctx, new ConversationProcessRequest({ Operation: "write", ID: started.ID, EOF: true }));
          }

          let after = 0;
          let versionReported = false;
          while (true) {
            if (ctx && ctx.aborted) {
              throw new Error("context canceled");
            }
            const result = await call(ctx, new ConversationProcessRequest({ Operation: "poll", ID: started.ID, After: after }));
            if (result.Done) {
              stopDone = true;
            }
            if (sink && !versionReported && result.CLIVersion) {
              sink(
                new TelemetryEvent({
                  Name: CLIVersionEvent,
                  Attributes: { version: result.CLIVersion, source: result.VersionSource },
                })
              );
              versionReported = true;
            }
            for (const event of result.Events || []) {
              if (sink) {
                sink(event);
              }
            }
            after = result.Sequence;
            if (result.Done) {
              s.noteGitScrubbed(result.GitScrubbed);
              if (result.Error) {
                if (result.NotStarted) {
                  const wrapped = new Error(`${ErrConversationNotStarted.message}: ${result.Error}`);
                  wrapped.cause = ErrConversationNotStarted;
                  throw wrapped;
                }
                throw new Error(result.Error);
              }
              return "";
            }
          }
        } finally {
          await stopProcess();
        }
      } finally {
        if (s.transient) {
          try {
            await call(null, new ConversationProcessRequest({ Operation: "discard" }));
          } catch (_) {}
        }
      }
    } catch (err) {
      throw wrapPreparing(err);
    } finally {
      s.nativePhaseClosed = true;
      if (this.repo && generation !== "") {
        try {
          this.repo.ReleaseNativeApprovals(s.ChatOwnerID, s.ChatSessionID, generation, phase);
        } catch (_) {}
      }
    }
  };
}

/**
 * 计算单次写入 stdin 的安全切片长度，避免在 UTF-8 字符中间或待重映射路径前缀中间截断。
 * @param {string} data 待发送字符串。
 * @param {...string} paths 需要避免在中间截断的路径前缀。
 * @returns {number} 本次切片的字符/字节边界长度。
 */
function conversationInputChunkLen(data, ...paths) {
  if (data.length <= maxConversationInputChunk) {
    return data.length;
  }
  let end = maxConversationInputChunk;
  for (const p of paths) {
    if (p && p.length > 1 && p.length < end) {
      const start = end - p.length + 1;
      const windowEnd = Math.min(data.length, end + p.length - 1);
      const i = data.slice(start, windowEnd).indexOf(p);
      if (i >= 0 && start + i < end) {
        end = start + i;
      }
    }
  }
  return end;
}

/**
 * 返回指定引擎在远端 Runner 上默认执行的二进制命令名。
 * @param {string} kind 引擎标识。
 * @returns {string} 二进制名称。
 */
function assistantEngineBinary(kind) {
  switch (kind) {
    case assistantEngineCodeBuddy:
      return "codebuddy";
    case assistantEngineCodex:
      return "codex";
    case assistantEngineClaude:
      return "claude";
    default:
      return AgentCLIBinary(kind);
  }
}

/**
 * 当技能目录中移除不安全符号链接时，向诊断日志与前端状态流上报汇总提示。
 * @param {object} ctx 上下文。
 * @param {object} user 当前用户对象。
 * @param {string[]|null} paths 被移除的符号链接路径列表。
 * @param {Function|null} notify 前端流通知回调。
 * @returns {void} 无返回值。
 */
function reportRemovedConversationSkillLinks(ctx, user, paths, notify) {
  const { truncateRunes } = require("./assistant.js");
  if (!paths || paths.length === 0) {
    return;
  }
  const maxDisplayedPaths = 5;
  const shown = paths.slice(0, maxDisplayedPaths).map((p) => JSON.stringify(truncateRunes(p, 250)));
  let summary = shown.join("、");
  if (paths.length > maxDisplayedPaths) {
    summary += ` 等 ${paths.length} 项`;
  }
  const message = `技能目录不支持符号链接。已移除链接并继续执行（${summary}）。`;
  const diag = assistantDiagnosticsFrom(ctx);
  if (diag) {
    diag.platform("conversation.skill_links_removed", message, user);
  }
  if (typeof notify === "function") {
    notify("thought", { kind: "status", text: sanitizeAssistantDiagnostic(message, user, 2048) });
  }
}

/**
 * 遍历本地会话根目录，收集允许同步给远端 Runner 的配置文件与资产文件（跳过符号链接与超 10MB 文件）。
 * @param {string} root 会话工作根目录。
 * @returns {ConversationFile[]} 待同步文件数组；超限或读取失败时抛出错误。
 */
function conversationInputFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      const rel = path.relative(root, fullPath).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (!ConversationAssetDirectory(rel)) {
          continue;
        }
        walk(fullPath);
        continue;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const [allowed, rewrite] = ConversationAsset(rel);
      if (!allowed) {
        continue;
      }
      const stat = fs.statSync(fullPath);
      if (stat.size > (10 << 20)) {
        throw new Error(`会话资产超过 10MB：${rel}`);
      }
      const data = fs.readFileSync(fullPath);
      out.push(new ConversationFile({ Path: rel, Data: data, Mode: stat.mode & 0o777, Rewrite: rewrite }));
    }
  };
  walk(root);
  return out;
}

/**
 * 将当前会话工具配置文件（MCPConfig 与 Settings）暂存到会话根目录下固定文件名中。
 * @param {string} root 会话根目录。
 * @param {object} files agentToolFiles 对象。
 * @returns {[string, string]} [暂存 MCP 配置路径, 暂存 Settings 路径]；失败时抛出错误。
 */
function stageConversationToolFiles(root, files) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const configPath = path.join(root, "current-mcp.json");
  const settingsPath = path.join(root, "current-settings.json");
  const pairs = [
    [files.MCPConfig, configPath],
    [files.Settings, settingsPath],
  ];
  for (const [source, target] of pairs) {
    const data = fs.readFileSync(source);
    fs.writeFileSync(target, data, { mode: 0o600 });
  }
  return [configPath, settingsPath];
}

/**
 * 重试向执行机器发送 stop 请求，直至确认目标进程已退出或超时。
 * @param {object} ctx 上下文。
 * @param {string} id 对话进程 ID。
 * @param {Function} call 执行 RPC 的函数。
 * @param {Function|null} notify 等待状态回调 `(waiting: boolean) => void`。
 * @returns {Promise<void>} 停止完成后返回；超时或取消时抛出错误。
 */
async function waitConversationProcessStop(ctx, id, call, notify) {
  let waiting = false;
  const deadline = Date.now() + conversationProcessStopTimeout;
  while (true) {
    if (ctx && ctx.aborted) {
      throw new Error("context canceled");
    }
    if (Date.now() >= deadline) {
      throw new Error("stop timeout");
    }
    let result = null;
    try {
      result = await call(ctx, new ConversationProcessRequest({ Operation: "stop", ID: id }));
    } catch (_) {
      result = null;
    }
    if (result && result.Done) {
      break;
    }
    if (!waiting && typeof notify === "function") {
      notify(true);
    }
    waiting = true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (waiting && typeof notify === "function") {
    notify(false);
  }
}

/**
 * 为工作区模式下的 CLI 绑定当前请求用户的 SSH 主机密钥、HTTPS Git 主机与 Git 作者信息。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} ctx 上下文。
 * @param {AgentToolSession} s 工具会话对象。
 * @param {object} command CommandSpec 对象。
 * @param {object} credentials RunCredentials 对象。
 * @returns {[object, object]} [更新后的 CommandSpec, 更新后的 RunCredentials]。
 */
function bindWorkspaceGit(ctx, s, command, credentials) {
  const { agentToolMCPURL } = require("./agent_tool_gateway.js"); // 尚未转写的同包文件，保留未来路径
  credentials.GitHTTPCredentials = null;
  if (!s.User || s.User.ID <= 0 || !this.repo) {
    return [command, credentials];
  }
  credentials.GitSSHHostKeys = this.repo.GitSSHKeysByHost(s.User.ID);
  const hosts = this.repo.GitHTTPWorkspaceHosts(s.User.ID);
  if (hosts && hosts.length > 0) {
    const [runner, ok] = this.repo.Runner(s.ExecutionRunnerID);
    if (s.ExecutionRunnerID !== "" && (!ok || !runner.SupportsGitHTTP())) {
      const diag = assistantDiagnosticsFrom(ctx);
      if (diag) {
        diag.platform("git.http_unavailable", `执行机器需升级至 ${RunnerVersionGitHTTP} 才能在工作区使用 HTTPS Git 访问令牌`, s.User);
      }
    } else {
      credentials.GitHTTPHosts = hosts;
      command = WithCommandEnvironment(command, { [SessionGatewayEnv]: agentToolMCPURL(s.Token) });
    }
  }
  const [user, ok] = this.repo.User(s.User.ID);
  if (ok) {
    const login = (user.LoginName || "").trim();
    if (login !== "") {
      credentials.GitUserName = login;
      credentials.GitUserEmail = login + "@users.noreply.loopforge.invalid";
    }
  }
  if (!command.CredentialBindings.includes(BindGitWorkspace)) {
    command.CredentialBindings = [...command.CredentialBindings, BindGitWorkspace];
  }
  return [command, credentials];
}

/**
 * 在指定 Runner 上以临时会话运行一次最小连通性测试（"Respond with OK."）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} ctx 上下文。
 * @param {string} runnerID 目标执行机器 ID。
 * @param {string} provider CLI 引擎标识。
 * @param {boolean} runnerLogin 是否使用执行机器本机登录。
 * @param {object} user 当前用户对象。
 * @returns {void} 无返回值；连通性测试失败时抛出错误。
 */
function testRunnerCLI(ctx, runnerID, provider, runnerLogin, user) {
  const { newAssistantSessionID } = require("./assistant_session.js"); // 尚未转写的同包文件，保留未来路径
  const { runAssistantCLI, assistantCLIRequest } = require("./assistant_cli.js"); // 尚未转写的同包文件，保留未来路径
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-cli-test-"));
  try {
    let model = provider + ":default";
    if (provider === assistantEngineCodeBuddy) {
      model = loadAssistantModels(user.CodeBuddyInternetEnvironment, user.CodeBuddyAPIKey).Default;
      if (user.CodeBuddyBaseURL !== "") {
        model = personalCodeBuddyCatalog(ctx, user).Default;
      }
    } else if (!runnerLogin) {
      let [models] = assistantDiscoveredModelsFor(ctx, user, provider);
      if (!models || models.length === 0) {
        models = assistantEngineBuiltinModels(provider);
      }
      if (models && models.length > 0) {
        model = provider + ":" + models[0].ID;
      }
    }
    const session = new AgentToolSession({
      ChatOwnerID: user.ID,
      ChatSessionID: newAssistantSessionID(),
      ExecutionRunnerID: runnerID,
      RuntimeMode: AssistantModePlatform,
      runnerLogin,
      transient: true,
    });
    runAssistantCLI(
      ctx,
      new assistantCLIRequest({
        Executor: provider,
        Model: model,
        Prompt: "Respond with OK.",
        SystemPrompt: "You are a connectivity check. Reply in plain text. Do not use tools.",
        SessionRoot: root,
        ReviewOnly: true,
        RemoteBinary: true,
        RunnerLogin: runnerLogin,
        Execute: this.conversationExecutor(session, root),
      }),
      user,
      null
    );
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (_) {}
  }
}

/**
 * 将对话进程编排方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantProcessMethods(HandlersClass) {
  HandlersClass.prototype.helperExecutionContext = helperExecutionContext;
  HandlersClass.prototype.conversationExecutor = conversationExecutor;
  HandlersClass.prototype.bindWorkspaceGit = bindWorkspaceGit;
  HandlersClass.prototype.testRunnerCLI = testRunnerCLI;
}

module.exports = {
  assistantHelperExecutionKey,
  assistantHelperExecution,
  helperCLIExecution,
  maxConversationInputChunk,
  conversationInputChunkLen,
  assistantEngineBinary,
  reportRemovedConversationSkillLinks,
  conversationInputFiles,
  stageConversationToolFiles,
  conversationProcessStopTimeout,
  conversationProcessBusyMaxDelay,
  waitConversationProcessStop,
  attachAssistantProcessMethods,
};
