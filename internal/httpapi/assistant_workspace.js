"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_workspace.go
 * 职责边界：管理主助手（Main Bot）的工作区会话绑定、工作区工具目录、工具调用分发、
 *           工作区租约复用与回收快照恢复提示，以及向用户回复附加工作区文本文件。
 */

const pathpkg = require("path");
const { AssistantModePlatform, AssistantModeWorkspace } = require("../domain/assistant.js");
const { Operation } = require("../application/operations.js");
const { WorkspaceRunID, ConversationWorkspaceToken, WithConversationWorkspaceToken } = require("../engine/workspace.js");
const { LocalInvoker, ToolInput } = require("../mcpserver/local.js");
const { AgentToolAssistant, AgentToolSession } = require("./agent_tool_session.js");
const { errAgentToolForbidden, errAgentToolUnknown, redactAgentToolResult } = require("./agent_tool_catalog.js");
const { agentToolGateway } = require("./agent_tool_mcp.js");
const { workspaceOpenDescriptor, openConversationWorkspace } = require("./assistant_workspace_open.js");
const { assistantHandoffNotice } = require("./assistant_workspace_mode.js");
const { withAssistantDockerBuildProgress } = require("./assistant_workspace_build.js");
const { trackAssistantWorkspaceSave } = require("./assistant_workspace_turn.js");
const { conversationMayBind } = require("./conversation_sop.js"); // 尚未转写
const { domainUserToAuth, requestUserContextKey } = require("./auth_tokens.js"); // 尚未转写
const { redactAuthorizationValues, redactAssistantSecrets } = require("./assistant_security.js");
const { roleDeliverableKey } = require("./assistant_subagents.js");
const { workspaceAttachInternal } = require("./space_artifacts.js"); // 尚未转写

/**
 * 用于在上下文中存储主助手当前操作的工作区运行 ID 的键。
 */
class mainBotWorkspaceKey {}

/**
 * 从上下文中读取主助手正在操作的工作区运行 ID。
 * @param {object} ctx - 请求上下文对象。
 * @returns {string} 工作区运行 ID，不存在时返回空字符串。
 */
function mainBotWorkspaceRun(ctx) {
  if (!ctx || typeof ctx.Value !== "function") {
    return "";
  }
  const id = ctx.Value(mainBotWorkspaceKey);
  return typeof id === "string" ? id : "";
}

/**
 * 返回工作区工具所操作的目标运行 ID：任务会话返回任务自身 RunID，否则返回普通对话当前绑定的工作区 ID。
 * @returns {string} 目标运行 ID。
 */
AgentToolSession.prototype.workspaceRun = function workspaceRun() {
  if (this.RunID !== "") {
    return this.RunID;
  }
  return this.workspaceRunID;
};

/**
 * 返回普通对话绑定的工作区运行 ID；任务对话不会绑定普通对话工作区，始终返回空字符串。
 * @returns {string} 普通对话绑定的工作区运行 ID。
 */
AgentToolSession.prototype.conversationWorkspace = function conversationWorkspace() {
  if (this.RunID !== "") {
    return "";
  }
  return this.workspaceRunID;
};

/**
 * 判断当前会话是否允许打开对话工作区。
 * 项目参与者共享同一工作区绑定；个人对话仅允许所有者打开自己的工作区绑定。
 * @returns {boolean} 是否允许打开对话工作区。
 */
AgentToolSession.prototype.canOpenConversationWorkspace = function canOpenConversationWorkspace() {
  return this.RunID === "" && this.ChatSessionID !== "" &&
    (this.ProjectID !== "" || (this.UserID > 0 && this.ChatOwnerID === this.UserID));
};

/**
 * 判断会话是否有权操作指定运行的工作区。
 * @param {AgentToolSession} s - 当前工具会话。
 * @param {object} run - 运行状态对象（domain.Run）。
 * @returns {boolean} 是否允许操作该工作区。
 */
function mayUseWorkspace(s, run) {
  if (run.ExecutionContext.ProjectID !== s.ProjectID || s.User.ID !== s.UserID) {
    return false;
  }
  if (!run.IsPersonalWorkspace()) {
    return true;
  }
  if (!s.canOpenConversationWorkspace()) {
    return false;
  }
  const [conv, ok] = this.repo.AssistantSession(s.UserID, s.ChatSessionID);
  return ok && conv.WorkspaceRunID === run.ID && conversationMayBind(conv, run, s.ProjectID);
}

/**
 * 返回主助手在当前会话中可用的工作区工具描述列表。
 * @param {AgentToolSession} s - 当前工具会话。
 * @returns {Array<object>|null} 工具描述列表，不可用时返回 null。
 */
function mainBotWorkspaceTools(s) {
  if (s.Mode !== AgentToolAssistant || (s.RunID === "" && !s.canOpenConversationWorkspace())) {
    return null;
  }
  return [workspaceOpenDescriptor()];
}

/**
 * 执行主助手的工作区相关工具调用（模式切换、打开工作区、读取目录树或附加工作区文件）。
 * @param {object} ctx - 上下文对象。
 * @param {AgentToolSession} s - 当前工具会话。
 * @param {string} name - 工具名称。
 * @param {object} args - 工具入参对象。
 * @returns {string} JSON 字符串格式的工具执行结果。
 */
function callMainBotWorkspace(ctx, s, name, args) {
  if (!mainBotWorkspaceTools(s) || mainBotWorkspaceTools(s).length === 0) {
    throw errAgentToolForbidden;
  }
  if (name === "workbench_platform_mode") {
    s.requestMode(AssistantModePlatform);
    return JSON.stringify({
      mode: "platform",
      handoff: true,
      notice: "工作区保留，准备切回平台模式。" + assistantHandoffNotice,
    });
  }
  if (name === "workbench_workspace_open") {
    if (s.RuntimeMode === AssistantModeWorkspace) {
      throw new Error("切换工作区前先调用 workbench_platform_mode，等待原生进程退出后再打开工作区");
    }
    if (s.dispatchRunning()) {
      throw new Error("子 Agent 运行期间不能打开或切换工作区：子 Agent 只在当前工作区里工作。需要别的工作区时在汇报里说明，由 Main Bot 在子 Agent 结束后打开");
    }
    return this.openConversationWorkspace(ctx, s, args);
  }
  const releaseTurn = s.workspaceTurn.lockOperation();
  let result = "";
  let resultErr = null;
  let wasReclaimed = false;
  let restoredArtifacts = [];
  try {
    const runID = s.workspaceRun();
    const expected = mainBotWorkspaceRun(ctx);
    if (expected !== "" && expected !== runID) {
      throw new Error("工作区已切换，请重新调用工具");
    }
    if (runID === "") {
      throw new Error("本对话还没有工作区：先调用 workbench_workspace_open 打开一个");
    }
    const [run, ok] = this.repo.RunState(runID);
    if (!ok || !this.mayUseWorkspace(s, run)) {
      throw errAgentToolForbidden;
    }
    if (WorkspaceRunID(run) !== run.ID) {
      throw new Error("子 SOP 共享父任务工作区，请从父任务操作");
    }
    wasReclaimed = Boolean(run.WorkspaceCleanedAt && !(typeof run.WorkspaceCleanedAt.IsZero === "function" && run.WorkspaceCleanedAt.IsZero()));
    const [leasedCtx, restored, release] = this.mainBotWorkspaceLease(ctx, s, runID);
    restoredArtifacts = restored || [];
    try {
      let opCtx = leasedCtx;
      if (opCtx && typeof opCtx.WithValue === "function") {
        opCtx = opCtx.WithValue(requestUserContextKey, domainUserToAuth(s.User));
        opCtx = opCtx.WithValue(mainBotWorkspaceKey, runID);
      }
      switch (name) {
        case "workbench_workspace_tree": {
          const p = typeof args.path === "string" ? args.path : "";
          result = this.invokeMainBotWorkspace(opCtx, s, "GET", "tree", null, { path: p });
          break;
        }
        case workspaceAttachInternal:
          result = this.attachWorkspaceFile(opCtx, s, args);
          break;
        default:
          throw errAgentToolUnknown;
      }
    } finally {
      release();
    }
    if ((wasReclaimed || restoredArtifacts.length > 0) && resultErr === null) {
      try {
        const payload = JSON.parse(result);
        if (payload && typeof payload === "object") {
          if (wasReclaimed) {
            payload.workspaceRestored = true;
            payload.workspaceNotice = "原工作区已回收；本次已恢复保存的文件快照。命令执行前会检查并准备当前运行环境，空闲 1 小时后再次回收。";
          }
          if (restoredArtifacts.length > 0) {
            payload.restoredArtifacts = restoredArtifacts;
            payload.workspaceNotice = "当前目录已补回缺失的归档产物，已有文件未覆盖；这是产物重建，不是完整历史工作区快照恢复。";
          }
          result = JSON.stringify(payload);
        }
      } catch (_) {
        // 原样保留非 JSON 结果
      }
    }
    void agentToolGateway;
    return result;
  } catch (err) {
    resultErr = err;
    throw err;
  } finally {
    releaseTurn();
  }
}

/**
 * 复用本轮对话的工作区租约并恢复已回收的工作区；轮外调用则申请短生命周期操作租约。
 * @param {object} ctx - 上下文对象。
 * @param {AgentToolSession} s - 当前工具会话。
 * @param {string} runID - 工作区运行 ID。
 * @returns {[object, string[], Function]} 返回 [带租约令牌的上下文, 补回的产物路径列表, 释放函数]。
 */
function mainBotWorkspaceLease(ctx, s, runID) {
  let release = () => {};
  if (this.engine == null) {
    return [ctx, null, release];
  }
  ctx = withAssistantDockerBuildProgress(ctx, s);
  if (s.workspaceTurn != null) {
    const leasedCtx = s.workspaceTurn.lease(ctx, runID);
    const restored = this.engine.PrepareConversationWorkspace(leasedCtx, runID, ConversationWorkspaceToken(leasedCtx, runID));
    return [leasedCtx, restored, release];
  }
  try {
    this.engine.MaterializeConversationWorkspace(ctx, runID);
  } catch (err) {
    throw new Error(`准备工作区失败：${err.message || err}`);
  }
  let token = "";
  if (runID === s.RunID) {
    token = s.WorkspaceToken;
  }
  if (token === "") {
    token = this.engine.BeginConversationWorkspaceUse(runID);
    release = () => {
      try {
        const saveResult = this.engine.EndConversationWorkspaceUseAsync(ctx, runID, token);
        trackAssistantWorkspaceSave(runID, saveResult);
      } catch (_) {
        // 忽略异步释放错误
      }
    };
  }
  try {
    const restored = this.engine.PrepareConversationWorkspace(ctx, runID, token);
    return [WithConversationWorkspaceToken(ctx, token, runID), restored, release];
  } catch (err) {
    release();
    throw err;
  }
}

/**
 * 通过本地调用器请求工作区内部 HTTP 接口，并对响应进行脱敏处理。
 * @param {object} ctx - 上下文对象。
 * @param {AgentToolSession} s - 当前工具会话。
 * @param {string} method - HTTP 方法。
 * @param {string} endpoint - 工作区子路径（可为空）。
 * @param {*} body - 请求体。
 * @param {Object<string, string>} query - 查询参数。
 * @returns {string} 脱敏后的响应正文。
 */
function invokeMainBotWorkspace(ctx, s, method, endpoint, body, query) {
  let runID = mainBotWorkspaceRun(ctx);
  if (runID === "") {
    runID = s.workspaceRun();
  }
  let apiPath = "/api/runs/{id}/workspace";
  if (endpoint !== "") {
    apiPath += "/" + endpoint;
  }
  const result = new LocalInvoker({ Handler: this.api }).Invoke(
    ctx,
    new Operation({ Method: method, Path: apiPath }),
    new ToolInput({ Path: { id: runID }, Query: query, Body: body }),
  );
  if (result.Status < 200 || result.Status >= 300) {
    throw new mainBotWorkspaceError({ status: result.Status, body: String(result.Body || "") });
  }
  return redactAgentToolResult(String(result.Body || ""), s.User);
}

/**
 * 封装工作区内部 HTTP 接口返回的非 2xx 响应，保留状态码与响应正文。
 */
class mainBotWorkspaceError extends Error {
  /**
   * 构造工作区接口错误对象。
   * @param {object} [init={}] - 初始化字段。
   * @param {number} [init.status=0] - HTTP 状态码。
   * @param {string} [init.body=""] - HTTP 响应正文。
   */
  constructor(init = {}) {
    const body = init.body || "";
    super(body);
    this.status = init.status || 0;
    this.body = body;
  }

  /**
   * 返回错误文本（即响应正文）。
   * @returns {string} 响应正文。
   */
  Error() {
    return this.body;
  }
}

/**
 * 允许直接作为回复附件交给用户的工作区文本文件后缀及对应 MIME 类型映射。
 */
const workspaceAttachmentTypes = {
  ".html": "text/html",
  ".htm": "text/html",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".py": "text/plain",
  ".csv": "text/csv",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".json": "application/json",
  ".xml": "application/xml",
};

/**
 * 读取工作区中的文本文件并脱敏，作为本轮回复附件交付给用户。
 * @param {object} ctx - 上下文对象。
 * @param {AgentToolSession} s - 当前工具会话。
 * @param {object} args - 工具入参对象，包含 path 字段。
 * @returns {string} JSON 字符串格式的结果说明。
 */
function attachWorkspaceFile(ctx, s, args) {
  let runID = mainBotWorkspaceRun(ctx);
  if (runID === "") {
    runID = s.workspaceRun();
  }
  const raw = typeof args.path === "string" ? args.path : "";
  let rel = raw.trim();
  if (rel.startsWith("file://")) {
    rel = rel.slice("file://".length);
  }
  if (rel.startsWith("/workspace/")) {
    rel = rel.slice("/workspace/".length);
  }
  const marker = "/" + runID + "/";
  if (runID !== "" && pathpkg.posix.isAbsolute(rel) && rel.includes(marker)) {
    rel = rel.slice(rel.lastIndexOf(marker) + marker.length);
  }
  if (rel === "") {
    throw new Error("path is required");
  }
  const name = pathpkg.posix.basename(rel.replaceAll("\\", "/"));
  const mimeType = workspaceAttachmentTypes[pathpkg.posix.extname(name).toLowerCase()] || "";
  if (mimeType === "") {
    throw new Error("path 只能是文本文件（html、md、txt、log、py、csv、yaml、json、xml）；要给用户看页面效果，用 workbench_browser_screenshot 截图");
  }
  const result = new LocalInvoker({ Handler: this.api }).Invoke(
    ctx,
    new Operation({ Method: "GET", Path: "/api/runs/{id}/workspace/file" }),
    new ToolInput({ Path: { id: runID }, Query: { path: rel } }),
  );
  if (result.Status < 200 || result.Status >= 300) {
    throw new Error(redactAgentToolResult(String(result.Body || ""), s.User));
  }
  const file = JSON.parse(String(result.Body || "{}"));
  const content = redactAuthorizationValues(redactAssistantSecrets(file.content || "", s.User));
  const deliverable = Boolean(ctx && typeof ctx.Value === "function" && ctx.Value(roleDeliverableKey) === true);
  s.addReplyFile(name, mimeType, Buffer.from(content, "utf8"), !deliverable);
  return JSON.stringify({
    attached: name,
    notice: "已附在本轮回复里，用户可在对话和产物栏打开；回复里提文件名即可，不要再给路径。",
  });
}

// 挂载到 agentToolGateway 原型
agentToolGateway.prototype.mayUseWorkspace = mayUseWorkspace;
agentToolGateway.prototype.callMainBotWorkspace = callMainBotWorkspace;
agentToolGateway.prototype.mainBotWorkspaceLease = mainBotWorkspaceLease;
agentToolGateway.prototype.invokeMainBotWorkspace = invokeMainBotWorkspace;
agentToolGateway.prototype.attachWorkspaceFile = attachWorkspaceFile;
agentToolGateway.prototype.openConversationWorkspace = openConversationWorkspace;

module.exports = {
  mainBotWorkspaceKey,
  mainBotWorkspaceRun,
  mainBotWorkspaceTools,
  mainBotWorkspaceError,
  workspaceAttachmentTypes,
};
