"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_mcp.go
 * 职责边界：处理助手对平台内置工具（LocalInvoker）与项目外部 HTTP/SSE MCP 服务器的统一调度、
 * 读写权限与审批复核拦截、跨项目结果隔离校验、字段裁剪/ID 过滤、凭据绑定及输出密钥脱敏。
 */

const { PublicOperations } = require("../application/operations.js");
const { AgentAssetBundle } = require("../domain/assets.js");
const { AssistantAssetRef } = require("../domain/assistant.js");
const { New: newMCPClient } = require("../mcpclient/client.js");
const { LocalInvoker, ToolInput } = require("../mcpserver/server.js");
const { BindGitHubMCPHeaders } = require("../runtime/github_mcp.js");
const { BindCredentialMCPHeaders } = require("../runtime/mcp_credentials.js");
const { ResolveMCPHeaders } = require("../runtime/materialize.js");
const { ExtraRunCredentials } = require("../runtime/run_credentials_extra.js");
const { AgentCLIUserCredentials } = require("../runtime/agent_cli.js");
const {
  reviewAssistantAction,
  withApprovalActionSource,
  approvalSourceBuiltinPlatform,
  assistantReviewRefusal,
} = require("./assistant_approval_review.js");

const assistantAssetObserverKey = Symbol("assistantAssetObserverKey");

/**
 * 助手发起单次 MCP 工具调用的参数结构。
 */
class assistantMCPCall {
  /**
   * 构造 MCP 调用参数对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.Server = init.Server || "";
    this.Tool = init.Tool || "";
    this.Arguments = init.Arguments || null;
    this.Path = init.Path || null;
    this.Query = init.Query || null;
    this.Body = init.Body !== undefined ? init.Body : null;
  }
}

/**
 * 平台对外开放操作索引表（name -> Operation）。
 */
const assistantPublicOperations = (() => {
  const out = {};
  for (const op of PublicOperations()) {
    out[op.Name] = op;
  }
  return out;
})();

/**
 * 过滤出用户在当前项目下可见且允许外调的 MCP 服务器定义列表。
 * @param {object[]} items 全量 MCP 服务器定义。
 * @param {string} projectID 当前项目 ID。
 * @param {number} userID 当前用户 ID。
 * @returns {object[]} 可见 MCP 定义数组。
 */
function assistantOutboundMCPServers(items, projectID, userID) {
  const { visibleMCPServersForUser } = require("./mcp.js"); // 尚未转写的同包文件，保留未来路径
  const out = [];
  for (const item of visibleMCPServersForUser(items, userID)) {
    if (!assistantMCPInProject(item, projectID)) {
      continue;
    }
    out.push(item);
  }
  return out;
}

/**
 * 判断某个 MCP 服务器定义是否归属或可用于指定项目。
 * @param {object} item MCP 服务器定义。
 * @param {string} projectID 当前项目 ID。
 * @returns {boolean} 是否可用。
 */
function assistantMCPInProject(item, projectID) {
  if ((projectID || "").trim() === "") {
    return false;
  }
  if (item.Scope === "personal") {
    return true;
  }
  if (item.ProjectID !== "") {
    return item.ProjectID === projectID;
  }
  return item.Scope !== "project";
}

/**
 * 判断 server 名称是否指向平台内置服务。
 * @param {string} server 服务器标识。
 * @returns {boolean} 是否为平台内置服务。
 */
function assistantPlatformServer(server) {
  switch ((server || "").trim().toLowerCase()) {
    case "":
    case "agentflow":
    case "agentflow-platform":
    case "platform":
      return true;
    default:
      return false;
  }
}

/**
 * 统一分发助手 MCP 调用至项目外部 MCP 或平台内置工具。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} ctx 上下文。
 * @param {object} user 当前用户对象。
 * @param {string} projectID 当前项目 ID。
 * @param {assistantMCPCall} call 调用参数。
 * @returns {string} 工具执行结果文本；失败时抛出错误。
 */
function dispatchAssistantMCPCall(ctx, user, projectID, call) {
  this.validateScheduledAssets(ctx, projectID);
  if (this && this.repo) {
    const [, ok] = this.lookupAssistantMCP(projectID, user.ID, call.Server);
    if (ok) {
      return this.callAssistantMCP(user, projectID, call);
    }
  }
  const tool = (call.Tool || "").trim();
  if (tool === "" || tool === "tools/list") {
    if (assistantPlatformServer(call.Server)) {
      return this.callAssistantPlatform(ctx, user, projectID, call);
    }
    return this.callAssistantMCP(user, projectID, call);
  }
  if (assistantPublicOperations[tool] && assistantPlatformServer(call.Server)) {
    return this.callAssistantPlatform(ctx, user, projectID, call);
  }
  return this.callAssistantMCP(user, projectID, call);
}

/**
 * 调用平台内置 REST/MCP 操作，依次执行读写审批策略、上下文项目隔离、字段裁剪、资产观察与密钥脱敏。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} ctx 上下文。
 * @param {object} user 当前用户对象。
 * @param {string} projectID 当前项目 ID。
 * @param {assistantMCPCall} call 调用参数。
 * @returns {string} 脱敏后的结果 JSON 字符串；失败或被拒绝时抛出错误。
 */
function callAssistantPlatform(ctx, user, projectID, call) {
  const { assistantExecModeFrom, assistantRiskyToolName, assistantDeferredSOPTool } = require("./assistant_write.js"); // 尚未转写的同包文件，保留未来路径
  const { requestUserContextKey, domainUserToAuth } = require("./auth.js"); // 尚未转写的同包文件，保留未来路径
  const { scheduledAssetsFrom, scheduledAssetRead } = require("./assistant_schedule_assets.js"); // 尚未转写的同包文件，保留未来路径
  const { assistantControlScopeFrom } = require("./assistant_tasks.js"); // 尚未转写的同包文件，保留未来路径
  const { normalizeAssistantIssueBranchBody } = require("./issue_base_branch.js"); // 尚未转写的同包文件，保留未来路径
  const {
    assistantResultFields,
    assistantResultFieldsParam,
    assistantResultIDsParam,
    projectAssistantResult,
    filterAssistantResultIDs,
  } = require("./assistant_tool_result.js"); // 尚未转写的同包文件，保留未来路径
  const { issueListDefaultLimit } = require("./issues.js"); // 尚未转写的同包文件，保留未来路径
  const { truncateRunes } = require("./assistant.js");

  if (!this || !this.api) {
    throw new Error("未连接数据源");
  }
  this.validateScheduledAssets(ctx, projectID);
  const tool = (call.Tool || "").trim();
  if (tool === "" || tool === "tools/list") {
    const names = [];
    const reads = [];
    const writes = [];
    for (const [name, op] of Object.entries(assistantPublicOperations)) {
      names.push(name);
      if (op.ReadOnly) {
        reads.push(name);
      } else {
        writes.push(name);
      }
    }
    names.sort();
    reads.sort();
    writes.sort();
    return JSON.stringify({ server: "agentflow", name: "LoopForge", tools: names, readOnly: reads, write: writes });
  }
  const op = assistantPublicOperations[tool];
  if (!op) {
    throw new Error(`未知平台工具 ${JSON.stringify(tool)}`);
  }
  const mode = assistantExecModeFrom(ctx);
  if (!op.ReadOnly) {
    if (!mode.AutoWrite) {
      throw new Error(`${op.Name} 是写入工具，请放入 drafts 供用户确认后再执行`);
    }
    if (mode.ConfirmDangerous && assistantRiskyToolName(op.Name)) {
      throw new Error(`${op.Name} 是危险写入工具（删除/发布/派发/启动类），当前审批模式下需要用户确认：请把它连同完整参数放入 drafts 供用户确认后执行`);
    }
    if (mode.DeferSOP && assistantDeferredSOPTool(op.Name)) {
      throw new Error(`${op.Name} 由平台定时任务在提示词执行结束后进行，本轮已跳过`);
    }
  }
  const nextCtx = { ...(ctx || {}), [requestUserContextKey]: domainUserToAuth(user) };
  const input = assistantToolInput(call);
  const scope = scheduledAssetsFrom(nextCtx);
  if (scope && scope.Version && scope.Version.ID !== "" && op.Name === "runs_start") {
    if (input.Body && typeof input.Body === "object") {
      if (typeof input.Body.projectId === "string" && input.Body.projectId !== "" && input.Body.projectId !== projectID) {
        throw new Error("只能在当前项目启动 SOP");
      }
      input.Body.projectId = projectID;
    }
  }
  if (op.Name === "runs_control_get") {
    const [run, ok] = this.repo.RunState(input.Path.id);
    if (!ok || run.ExecutionContext.ProjectID !== projectID) {
      throw new Error("只能操作当前项目的任务");
    }
    const ctrlScope = assistantControlScopeFrom(nextCtx);
    if (ctrlScope && ctrlScope.RunID !== "" && ctrlScope.RunID !== run.ID) {
      throw new Error("只能操作当前会话绑定的任务");
    }
  }
  if (op.Name === "issues_save" || op.Name === "issues_import_tapd") {
    if (input.Body && typeof input.Body === "object") {
      normalizeAssistantIssueBranchBody(input.Body);
    }
  }
  if (mode.AutoWrite && op.Name === "issues_save") {
    input.Body = this.mergeIssueSaveBody(input.Body, input.Path);
  }
  let fields = null;
  let ids = null;
  if (op.ReadOnly) {
    fields = assistantResultFields(input.Query[assistantResultFieldsParam]);
    delete input.Query[assistantResultFieldsParam];
    if (op.Name.endsWith("_list")) {
      ids = assistantResultFields(input.Query[assistantResultIDsParam]);
      delete input.Query[assistantResultIDsParam];
    }
  }
  if (op.Name.endsWith("_list") && (projectID || "").trim() !== "") {
    input.Query.projectId = projectID;
  }
  if (op.Name === "issues_list") {
    if (!(input.Query.limit || "").trim()) {
      input.Query.limit = String(issueListDefaultLimit);
    }
  }
  if (!op.ReadOnly && mode.ReviewWrites) {
    const review = reviewAssistantAction(
      withApprovalActionSource(nextCtx, approvalSourceBuiltinPlatform),
      op.Name,
      op.Description,
      { path: input.Path, query: input.Query, body: input.Body }
    );
    if (!review.allows()) {
      throw assistantReviewRefusal(op.Name, review);
    }
  }
  const result = new LocalInvoker({ Handler: this.api }).Invoke(nextCtx, op, input);
  let text = (Buffer.isBuffer(result.Body) ? result.Body.toString("utf8") : String(result.Body || "")).trim();
  if (result.Status < 200 || result.Status >= 300) {
    if (text === "") {
      text = `HTTP ${result.Status}`;
    }
    throw new Error(truncateRunes(text, 500));
  }
  if (!assistantSessionReadOperation(op.Name) && !scheduledAssetRead(nextCtx, projectID, op.Name, input.Path.id)) {
    assistantRejectForeignProject(projectID, result.Body);
  }
  const runBody = this.assistantRunResult(op.Name, result.Body);
  text = (Buffer.isBuffer(runBody) ? runBody.toString("utf8") : String(runBody || "")).trim();
  text = projectAssistantResult(filterAssistantResultIDs(text, ids), fields);
  const observer = nextCtx[assistantAssetObserverKey];
  if (typeof observer === "function") {
    let kind = "";
    switch (op.Name) {
      case "agents_save":
        kind = "role";
        break;
      case "workflows_save":
      case "workflows_clone":
      case "workflows_publish":
        kind = "sop";
        break;
      case "runs_start":
      case "issues_dispatch":
        kind = "run";
        break;
    }
    if (kind !== "") {
      try {
        const asset = JSON.parse(Buffer.isBuffer(result.Body) ? result.Body.toString("utf8") : String(result.Body || ""));
        const id = kind === "run" && asset.runId ? asset.runId : asset.id;
        if (id) {
          observer(
            new AssistantAssetRef({
              Kind: kind,
              ID: id,
              Name: asset.name || "",
              Status: asset.status || "",
              ProjectID: projectID,
              Tool: op.Name,
            })
          );
        }
      } catch (_) {}
    }
  }
  return redactAssistantSecrets(text, user);
}

/**
 * 合并 MCP 调用中的顶层 Arguments 与 Path/Query/Body 快捷字段。
 * @param {assistantMCPCall} call MCP 调用对象。
 * @returns {object} 合并后的参数对象。
 */
function assistantMCPCallArguments(call) {
  const args = { ...(call.Arguments || {}) };
  if (call.Path !== null && call.Path !== undefined && args.path === undefined) {
    args.path = call.Path;
  }
  if (call.Query !== null && call.Query !== undefined && args.query === undefined) {
    args.query = call.Query;
  }
  if (call.Body !== null && call.Body !== undefined && args.body === undefined) {
    args.body = call.Body;
  }
  return args;
}

/**
 * 将助手 MCP 调用参数转换为 mcpserver.ToolInput（拆出 Path、Query 与 Body）。
 * @param {assistantMCPCall} call MCP 调用对象。
 * @returns {ToolInput} 规范化工具输入对象。
 */
function assistantToolInput(call) {
  const input = new ToolInput({ Query: {}, Path: {} });
  const args = assistantMCPCallArguments(call);
  if (Object.keys(args).length === 0) {
    return input;
  }
  if (args.path && typeof args.path === "object") {
    for (const [key, value] of Object.entries(args.path)) {
      if (value !== null && value !== undefined) {
        const s = String(value).trim();
        if (s !== "") {
          input.Path[key] = s;
        }
      }
    }
  }
  if (args.query && typeof args.query === "object") {
    for (const [key, value] of Object.entries(args.query)) {
      if (value !== null && value !== undefined) {
        const s = String(value).trim();
        if (s !== "") {
          input.Query[key] = s;
        }
      }
    }
  }
  if (args.body !== undefined) {
    input.Body = args.body;
  }
  if (Object.keys(input.Path).length === 0 && typeof args.id === "string") {
    const id = args.id.trim();
    if (id !== "") {
      input.Path.id = id;
    }
  }
  return input;
}

/**
 * 校验工具返回的 JSON 对象（及其内嵌 issue 对象）是否属于当前项目，跨项目时抛出错误。
 * @param {string} projectID 当前项目 ID。
 * @param {Buffer|string} body 响应体字节数据。
 * @returns {void} 无返回值；发现跨项目资源时抛出错误。
 */
function assistantRejectForeignProject(projectID, body) {
  projectID = (projectID || "").trim();
  if (projectID === "" || !body || body.length === 0) {
    return;
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body));
  } catch (_) {
    return;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return;
  }
  if (payload.issue && typeof payload.issue === "object") {
    assistantRejectForeignProjectValue(projectID, payload.issue);
  }
  assistantRejectForeignProjectValue(projectID, payload);
}

/**
 * 检查单个响应对象中的 projectId 字段是否与当前项目一致。
 * @param {string} projectID 当前项目 ID。
 * @param {object} value 待校验对象。
 * @returns {void} 无返回值；不匹配时抛出错误。
 */
function assistantRejectForeignProjectValue(projectID, value) {
  const pid = typeof value.projectId === "string" ? value.projectId : "";
  if (pid.trim() !== "" && pid !== projectID) {
    throw new Error("该资源不属于当前项目");
  }
}

/**
 * 使用默认上下文调用项目外部 HTTP/SSE MCP 服务器。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} user 当前用户对象。
 * @param {string} projectID 当前项目 ID。
 * @param {assistantMCPCall} call 调用参数。
 * @returns {string} 脱敏后的调用结果；失败时抛出错误。
 */
function callAssistantMCP(user, projectID, call) {
  return this.callAssistantMCPContext(null, user, projectID, call);
}

/**
 * 使用指定上下文调用项目外部 HTTP/SSE MCP 服务器（支持 tools/list 与具体工具调用）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {AbortSignal|object|null} ctx 上下文。
 * @param {object} user 当前用户对象。
 * @param {string} projectID 当前项目 ID。
 * @param {assistantMCPCall} call 调用参数。
 * @returns {string} 脱敏后的结果文本；失败时抛出错误。
 */
function callAssistantMCPContext(ctx, user, projectID, call) {
  const { assistantMCPCallTimeout } = require("./assistant.js");
  if (!this || !this.repo) {
    throw new Error("未连接数据源");
  }
  if ((projectID || "").trim() === "") {
    throw new Error("请先在顶栏选择项目后再调用项目 MCP");
  }
  const [server, ok] = this.lookupAssistantMCP(projectID, user.ID, call.Server);
  if (!ok) {
    throw new Error(`当前项目没有名为 ${JSON.stringify((call.Server || "").trim())} 的 MCP，或你无权使用`);
  }
  let transport = (server.Transport || "").trim().toLowerCase();
  if (transport === "" && (server.URL || "").trim() !== "") {
    transport = "http";
  }
  if (transport !== "http" && transport !== "sse") {
    throw new Error(`${server.Name} 是 ${transport} MCP，助手只代调当前项目的 HTTP MCP（如项目安装的 GitHub HTTP MCP），不能启动 stdio 命令`);
  }
  const bound = bindAssistantMCP(this.repo, server, user);
  let target;
  try {
    target = new URL((bound.URL || "").trim());
  } catch (_) {
    throw new Error(`MCP ${server.Name} 的 URL 无效`);
  }
  if (!target.host || (target.protocol !== "http:" && target.protocol !== "https:")) {
    throw new Error(`MCP ${server.Name} 的 URL 无效`);
  }
  const client = newMCPClient(bound.URL, bound.Headers).WithTimeout(assistantMCPCallTimeout);
  const tool = (call.Tool || "").trim();
  if (tool === "" || tool === "tools/list") {
    let tools;
    try {
      tools = client.ListToolsContext(ctx);
    } catch (err) {
      throw new Error(`列出 ${server.Name} 工具失败: ${err.message}`);
    }
    return redactAssistantSecrets(JSON.stringify({ server: server.ID, name: server.Name, tools }), user);
  }
  const text = client.CallToolContext(ctx, tool, call.Arguments);
  return redactAssistantSecrets((text || "").trim(), user);
}

/**
 * 按 ID、名称或 MarketID 在当前项目可见 MCP 列表中查找目标服务器定义。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {string} projectID 当前项目 ID。
 * @param {number} userID 当前用户 ID。
 * @param {string} ref 服务器引用名。
 * @returns {[object, boolean]} [MCP 定义对象, 是否找到]。
 */
function lookupAssistantMCP(projectID, userID, ref) {
  ref = (ref || "").trim();
  if (ref === "") {
    return [{}, false];
  }
  const lower = ref.toLowerCase();
  for (const item of assistantOutboundMCPServers(this.repo.MCPServers(), projectID, userID)) {
    if (
      item.ID === ref ||
      (item.Name || "").toLowerCase() === lower ||
      (item.MarketID || "").toLowerCase() === lower
    ) {
      return [item, true];
    }
  }
  return [{}, false];
}

/**
 * 为外部 MCP 服务器绑定当前用户的 GitHub 令牌、通用额外凭据并解析最终请求头。
 * @param {object|null} st 仓储 Store 实例。
 * @param {object} server MCP 服务器定义。
 * @param {object} user 当前用户对象。
 * @returns {object} 绑定请求头后的 MCP 服务器定义；缺少凭据或解析失败时抛出错误。
 */
function bindAssistantMCP(st, server, user) {
  let bundle = new AgentAssetBundle({ MCPServers: [server] });
  let githubToken = "";
  if (st) {
    const [credential, ok] = st.GitHTTPCredentialForHost(null, user.ID, "github.com");
    if (ok) {
      githubToken = credential.Token;
    }
  }
  bundle = BindGitHubMCPHeaders(bundle, githubToken, true);
  [bundle] = BindCredentialMCPHeaders(bundle, ExtraRunCredentials(user.ID), true);
  if (!bundle.MCPServers || bundle.MCPServers.length === 0) {
    throw new Error(`MCP ${server.Name} 未绑定任何凭证`);
  }
  const resolved = { ...bundle.MCPServers[0] };
  resolved.Headers = ResolveMCPHeaders(resolved);
  return resolved;
}

/**
 * 从工具返回文本中脱敏用户的各类 API Key、Git 令牌与已登记的 Git 秘密。
 * @param {string} text 原始输出文本。
 * @param {object} user 当前用户对象。
 * @returns {string} 脱敏后的文本。
 */
function redactAssistantSecrets(text, user) {
  const { gitSecretRedactions } = require("./git_secret_redaction.js"); // 尚未转写的同包文件，保留未来路径
  let out = String(text || "");
  for (const secret of [
    user && user.CodeBuddyAPIKey,
    user && user.CodexAPIKey,
    user && user.ClaudeCodeAPIKey,
    user && user.GitToken,
  ]) {
    const trimmed = (secret || "").trim();
    if (trimmed !== "") {
      out = out.split(trimmed).join("[redacted]");
    }
  }
  for (const credential of Object.values(AgentCLIUserCredentials(user) || {})) {
    const key = (credential && credential.APIKey ? credential.APIKey : "").trim();
    if (key !== "") {
      out = out.split(key).join("[redacted]");
    }
  }
  if (gitSecretRedactions && typeof gitSecretRedactions.redact === "function") {
    return gitSecretRedactions.redact(out, "[redacted]");
  }
  return out;
}

/**
 * 判断平台操作是否为会话读取类操作（此类操作已由处理器自身完成跨项目权限校验）。
 * @param {string} name 平台操作名。
 * @returns {boolean} 是否为会话读取操作。
 */
function assistantSessionReadOperation(name) {
  return name === "assistant_sessions_list" || name === "assistant_sessions_get";
}

/**
 * 将本文件的 MCP 调度方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantMCPMethods(HandlersClass) {
  HandlersClass.prototype.dispatchAssistantMCPCall = dispatchAssistantMCPCall;
  HandlersClass.prototype.callAssistantPlatform = callAssistantPlatform;
  HandlersClass.prototype.callAssistantMCP = callAssistantMCP;
  HandlersClass.prototype.callAssistantMCPContext = callAssistantMCPContext;
  HandlersClass.prototype.lookupAssistantMCP = lookupAssistantMCP;
}

module.exports = {
  assistantAssetObserverKey,
  assistantMCPCall,
  assistantPublicOperations,
  assistantOutboundMCPServers,
  assistantMCPInProject,
  assistantPlatformServer,
  assistantMCPCallArguments,
  assistantToolInput,
  assistantRejectForeignProject,
  assistantRejectForeignProjectValue,
  bindAssistantMCP,
  redactAssistantSecrets,
  assistantSessionReadOperation,
  attachAssistantMCPMethods,
};
