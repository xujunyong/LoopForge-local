"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_native_approval.go
 * 职责边界：提供原生工具外部写入审批的 HTTP 端点（查询待审批列表、提交 allow/deny 决策）、
 * 审批参数敏感字段深度脱敏、原生工具审批 RPC 判定逻辑（含只读白名单、AI 辅助复核与人工轮询审批），
 * 以及阶段/轮次活跃状态校验。
 */

const crypto = require("crypto");
const { AssistantModeWorkspace, AssistantNativeApproval } = require("../domain/assistant.js");
const { redactAgentToolResult, lookupAgentTool } = require("./agent_tool_catalog.js");
const {
  assistantApprovalMaxTimeout,
  reviewAssistantAction,
  withApprovalActionSource,
  withAssistantApprovalReviewer,
  approvalSourceNativeCommand,
} = require("./assistant_approval_review.js");
const { nativeExternalWrite } = require("./assistant_native_external.js");

/**
 * 敏感字段名后缀白名单（规范化为小写并去除 - / _ / . / 空格后匹配）。
 */
const secretFieldSuffixes = [
  "token",
  "secret",
  "password",
  "passwd",
  "passphrase",
  "apikey",
  "accesskey",
  "secretkey",
  "privatekey",
  "credential",
  "credentials",
  "authorization",
  "cookie",
  "sessionid",
];

/**
 * 通用字符串内嵌敏感凭据正则列表（Bearer/Basic、GitHub/GitLab/Slack/OpenAI/AWS、JWT、PEM 私钥）。
 */
const secretValuePatterns = [
  /\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

const nativeReviewBudget = assistantApprovalMaxTimeout + 15 * 1000;
const nativeReviewPoll = 10 * 1000;
const nativeApprovalWait = 9 * 60 * 1000;

/**
 * 原生工具审批 RPC 响应结果。
 */
class nativeToolApprovalResult {
  /**
   * 构造审批响应对象。
   * @param {object} [init={}] 初始字段（Allow、Pending、Reason）。
   */
  constructor(init = {}) {
    this.Allow = Boolean(init.Allow);
    this.Pending = Boolean(init.Pending);
    this.Reason = init.Reason || "";
  }
}

/**
 * 处理原生工具审批列表查询（GET）与用户批准/拒绝决策提交（POST）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function nativeApprovals(c) {
  const { decode } = require("./gin_helpers.js"); // 尚未转写的同包文件，保留未来路径
  const [user, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  let owner;
  try {
    [owner] = this.conversationScope(c, c.Param("id"), "", "", user.ID);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  if (c.Request.Method === "GET") {
    const [stored] = this.repo.User(user.ID);
    const items = (this.repo.PendingNativeApprovals(owner, c.Param("id")) || []).filter(
      (item) => item.ActorID === user.ID
    );
    for (const item of items) {
      item.Input = redactNativeApprovalInput(item.Input, stored);
    }
    c.JSON(200, items);
    return;
  }
  const body = { decision: "" };
  if (!decode(c, body)) {
    return;
  }
  const [item, found] = this.repo.NativeApproval(owner, c.Param("id"), c.Param("approvalId"));
  if (!found) {
    c.JSON(404, { error: "审批不存在" });
    return;
  }
  if (item.GenerationID !== "") {
    const [g, hasGen] = this.readGeneration(owner, c.Param("id"));
    if (!hasGen || g.ID !== item.GenerationID || g.Status !== "running" || g.CancelRequested) {
      c.JSON(409, { error: "本轮已结束，审批已失效" });
      return;
    }
  }
  try {
    this.repo.DecideNativeApproval(owner, user.ID, c.Param("id"), item.ID, body.decision);
  } catch (err) {
    c.JSON(409, { error: err.message });
    return;
  }
  c.JSON(200, { decision: body.decision });
}

/**
 * 深度脱敏审批参数 JSON 中的所有字符串与敏感字段。
 * @param {string|Buffer} raw 原始参数 JSON。
 * @param {object} user 当前用户对象。
 * @returns {string} 脱敏后的合法 JSON 字符串。
 */
function redactNativeApprovalInput(raw, user) {
  const [out] = redactNativeApprovalInputFields(raw, user);
  return out;
}

/**
 * 深度脱敏审批参数 JSON，并返回被整字段隐藏的字段路径列表（按字典序排序）。
 * @param {string|Buffer} raw 原始参数 JSON。
 * @param {object} user 当前用户对象。
 * @returns {[string, string[]|null]} [脱敏后 JSON 字符串, 被隐藏字段路径列表]。
 */
function redactNativeApprovalInputFields(raw, user) {
  const hidden = '"[redacted]"';
  let value;
  try {
    value = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw || ""));
  } catch (_) {
    return [hidden, null];
  }
  const fields = [];
  try {
    const out = JSON.stringify(redactJSONStrings(value, user, "", fields));
    fields.sort();
    return [out, fields];
  } catch (_) {
    return [hidden, null];
  }
}

/**
 * 判断键名规范化后是否以敏感凭据后缀结尾。
 * @param {string} key 字段键名。
 * @returns {boolean} 是否为敏感字段名。
 */
function secretFieldName(key) {
  const normalized = (key || "").replace(/[-_. ]/g, "").toLowerCase();
  if (normalized === "") {
    return false;
  }
  return secretFieldSuffixes.some((suffix) => normalized.endsWith(suffix));
}

/**
 * 将任意字符串中匹配常见密钥/令牌模式的片段替换为 `[redacted]`。
 * @param {string} text 原始文本。
 * @returns {string} 脱敏后的文本。
 */
function redactSecretValues(text) {
  let out = String(text || "");
  for (const pattern of secretValuePatterns) {
    out = out.replace(pattern, "[redacted]");
  }
  return out;
}

/**
 * 递归遍历 JSON 值树，脱敏所有字符串并整字段隐藏敏感键的标量值。
 * @param {*} value 当前 JSON 节点值。
 * @param {object} user 当前用户对象。
 * @param {string} fieldPath 当前节点字段路径。
 * @param {string[]} hidden 收集被隐藏字段路径的数组。
 * @returns {*} 脱敏后的节点值。
 */
function redactJSONStrings(value, user, fieldPath, hidden) {
  if (typeof value === "string") {
    return redactSecretValues(redactAgentToolResult(value, user));
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      value[i] = redactJSONStrings(value[i], user, `${fieldPath}[${i}]`, hidden);
    }
    return value;
  }
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) {
      const field = fieldPath !== "" ? `${fieldPath}.${key}` : key;
      const child = value[key];
      if (child !== null && typeof child === "object") {
        value[key] = redactJSONStrings(child, user, field, hidden);
      } else if (secretFieldName(key) && child !== null && child !== undefined && child !== "") {
        value[key] = "[redacted]";
        hidden.push(field);
      } else {
        value[key] = redactJSONStrings(child, user, field, hidden);
      }
    }
  }
  return value;
}

/**
 * 计算令牌或组合键的 SHA-256 十六进制摘要，用于隔离审批阶段与调用标识。
 * @param {string} token 输入字符串。
 * @returns {string} 十六进制摘要。
 */
function nativeApprovalPhase(token) {
  return crypto.createHash("sha256").update(String(token || ""), "utf8").digest("hex");
}

/**
 * 审批原生 CLI 工具调用（平台网关代理工具与只读工具直接放行，工作区外部写入按自动/AI复核/人工审批策略处理）。
 * 跨文件方法，供 agentToolGateway 原型挂载。
 * @param {object} ctx 请求上下文。
 * @param {object} s 工具会话（AgentToolSession）。
 * @param {string|Buffer} raw 原始审批请求 JSON。
 * @returns {nativeToolApprovalResult} 审批结果（allow / pending / reason）。
 */
function approveNativeTool(ctx, s, raw) {
  const { assistantControlScopeFrom } = require("./assistant_tasks.js"); // 尚未转写的同包文件，保留未来路径
  const deny = (reason) => new nativeToolApprovalResult({ Reason: reason });
  const rawStr = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw || "");
  let action;
  try {
    action = JSON.parse(rawStr);
  } catch (_) {
    return deny("原生工具审批参数无效");
  }
  if (
    Buffer.byteLength(rawStr, "utf8") > (256 << 10) ||
    !action ||
    typeof action !== "object" ||
    !(action.name || "").trim() ||
    (action.id || "").length > 128
  ) {
    return deny("原生工具审批参数无效");
  }
  const actionID = action.id || "";
  const actionName = action.name || "";
  const actionInputRaw = JSON.stringify(action.input !== undefined ? action.input : null);

  if (!this.nativeToolTurnActive(ctx, s)) {
    return deny("会话正在停止或交接，请结束本阶段");
  }
  if (this.nativeGatewayTool(ctx, s, actionName, actionInputRaw)) {
    return new nativeToolApprovalResult({ Allow: true });
  }
  switch (actionName.toLowerCase()) {
    case "skill":
    case "read":
    case "read_file":
    case "readfile":
    case "glob":
    case "grep":
    case "list":
    case "ls":
    case "list_directory":
    case "list_resources":
    case "view_image":
    case "readmediafile":
    case "todowrite":
    case "todo_read":
    case "todoread":
      return new nativeToolApprovalResult({ Allow: true });
  }
  if (s.RuntimeMode !== AssistantModeWorkspace) {
    return deny("平台模式禁用原生命令和写入工具，请先打开工作区");
  }
  const [label, external] = nativeExternalWrite(actionInputRaw);
  if (!external) {
    return new nativeToolApprovalResult({ Allow: true });
  }
  const generation = s.ctx ? assistantControlScopeFrom(s.ctx).GenerationID : "";
  const phase = nativeApprovalPhase(s.Token);
  const id = nativeApprovalPhase(s.Token + "/" + actionID);

  // 优先核查已存在的同标识审批记录，防止被拒绝的请求在下次轮询中被重新放行。
  if (this.repo && actionID !== "") {
    const [old, ok] = this.repo.NativeApproval(s.ChatOwnerID, s.ChatSessionID, id);
    if (ok) {
      if (
        old.GenerationID !== generation ||
        old.ActorID !== s.UserID ||
        old.Tool !== actionName ||
        old.InputDigest !== nativeApprovalPhase(actionInputRaw)
      ) {
        return deny("审批调用标识已被其他操作使用");
      }
      if (old.Decision === "allow") {
        return new nativeToolApprovalResult({ Allow: true });
      }
      if (old.Decision === "deny") {
        return deny("用户拒绝了本次外部写入，不要换一种方式重试；先问用户怎么处理");
      }
      if (old.CreatedAt && Date.now() - new Date(old.CreatedAt).getTime() > nativeApprovalWait) {
        try {
          this.repo.DecideNativeApproval(s.ChatOwnerID, old.ActorID, s.ChatSessionID, old.ID, "deny");
        } catch (_) {}
        return deny("等待用户批准超时，操作未执行；告诉用户需要批准什么，等用户回复后再试");
      }
      return new nativeToolApprovalResult({ Pending: true });
    }
  }
  if (s.ExecMode.AutoWrite && !s.ExecMode.ReviewWrites) {
    return new nativeToolApprovalResult({ Allow: true });
  }
  if (s.ExecMode.ReviewWrites) {
    if (actionID === "") {
      return deny("缺少审批调用标识");
    }
    const [review, done, ok] = s.nativeReview(
      ctx,
      nativeReviewPoll,
      id,
      nativeApprovalPhase(actionInputRaw),
      (reviewCtx) => {
        const args = { tool: actionName, input: action.input, runId: s.workspaceRun() };
        return reviewAssistantAction(
          withApprovalActionSource(withAssistantApprovalReviewer(reviewCtx, s.approvalReviewer), approvalSourceNativeCommand),
          "native_" + actionName,
          `工作区命令（${label}），会写入沙箱外的系统`,
          args
        );
      }
    );
    if (!ok) {
      return deny("审批调用标识已被其他操作使用");
    }
    if (!done) {
      return new nativeToolApprovalResult({ Pending: true });
    }
    if (review.allows()) {
      if (!this.nativeToolTurnActive(ctx, s)) {
        return deny("本轮已结束，审批已失效");
      }
      return new nativeToolApprovalResult({ Allow: true, Reason: review.Rationale });
    }
    return deny(nativeReviewRefusal(review));
  }
  if (!this.repo || s.ChatSessionID === "" || s.ChatOwnerID === 0 || generation === "" || actionID === "") {
    return deny("缺少审批上下文或调用标识");
  }
  const item = new AssistantNativeApproval({
    ID: id,
    GenerationID: generation,
    ActorID: s.UserID,
    Tool: actionName,
    Summary: label,
    Input: actionInputRaw,
  });
  try {
    this.repo.CreateNativeApproval(s.ChatOwnerID, s.ChatSessionID, phase, item);
  } catch (_) {
    return deny("无法保存审批请求");
  }
  if (!this.nativeToolTurnActive(ctx, s)) {
    try {
      this.repo.ReleaseNativeApprovals(s.ChatOwnerID, s.ChatSessionID, generation, phase);
    } catch (_) {}
    return deny("本阶段已结束，审批已失效");
  }
  if (typeof s.Notify === "function") {
    s.Notify("native_approval", { id: item.ID });
  }
  return new nativeToolApprovalResult({ Pending: true });
}

/**
 * 构造 AI 辅助审查拒绝或不可用时返回给模型的中文说明文案。
 * @param {object} review 审批复核结果（assistantApprovalReview）。
 * @returns {string} 拒绝原因文案。
 */
function nativeReviewRefusal(review) {
  let reason = (review.Rationale || "").trim();
  if (review.Outcome !== "allow" && review.Outcome !== "deny") {
    if (reason !== "" && !reason.includes("手动确认")) {
      return `帮我批准：自动审查暂不可用（${reason}），已拒绝本次外部写入，操作未执行；告诉用户需要执行什么，不要换一种方式重试`;
    }
    return "帮我批准：自动审查暂不可用，已拒绝本次外部写入，操作未执行；告诉用户需要执行什么，不要换一种方式重试";
  }
  if (reason === "") {
    reason = "审查未通过";
  }
  return `帮我批准：审查拒绝了本次外部写入（${reason}），操作未执行；不要换一种方式重试，先告诉用户原因`;
}

/**
 * 判断原生工具调用是否为会话 MCP 网关的别名或包装器调用（放行至网关侧再做细粒度鉴权）。
 * 跨文件方法，供 agentToolGateway 原型挂载。
 * @param {object} ctx 请求上下文。
 * @param {object} s 工具会话（AgentToolSession）。
 * @param {string} name CLI 上报的本地工具名。
 * @param {string} input 工具参数 JSON 字符串。
 * @returns {boolean} 是否为会话网关工具调用。
 */
function nativeGatewayTool(ctx, s, name, input) {
  const { agentToolSessionMCPName } = require("./agent_tool_gateway.js"); // 尚未转写的同包文件，保留未来路径
  for (const prefix of [`mcp__${agentToolSessionMCPName}__`, `${agentToolSessionMCPName}_`]) {
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return true;
    }
  }
  if (name.startsWith("MCP:")) {
    const [, ok] = lookupAgentTool(this.buildCatalog(ctx, s), name.slice("MCP:".length));
    return ok;
  }
  let args;
  try {
    args = JSON.parse(input || "");
  } catch (_) {
    return false;
  }
  if (!args || typeof args !== "object") {
    return false;
  }
  let server = args.namespace || "";
  if (server === "") {
    server = args.server || "";
  }
  if (args.server && args.server !== server) {
    return false;
  }
  switch (name) {
    case "call_mcp_tool":
      return args.ServerName === agentToolSessionMCPName && Boolean(args.ToolName);
    case "CallMcpTool":
    case "CallDynamicTool":
      return server === agentToolSessionMCPName && Boolean(args.ToolName);
    case "GetMcpTools":
    case "GetDynamicTools":
      return server === agentToolSessionMCPName;
    default:
      return false;
  }
}

/**
 * 检查当前工具会话的原生工具阶段是否仍处于活跃可用状态。
 * 跨文件方法，供 AgentToolSession 原型挂载。
 * @param {object} ctx 上下文。
 * @returns {boolean} 是否活跃。
 */
function nativeToolPhaseActive(ctx) {
  const ctxErr = Boolean(ctx && (ctx.aborted || (typeof ctx.Err === "function" && ctx.Err() !== null)));
  return !ctxErr && !this.nativePhaseClosed && !this.closed && !this.expired(new Date()) && this.requestedMode() === "";
}

/**
 * 检查工具会话阶段及关联的生成轮次是否均处于运行中且未被取消。
 * 跨文件方法，供 agentToolGateway 原型挂载。
 * @param {object} ctx 上下文。
 * @param {object} s 工具会话（AgentToolSession）。
 * @returns {boolean} 当前轮次是否仍活跃。
 */
function nativeToolTurnActive(ctx, s) {
  const { assistantControlScopeFrom } = require("./assistant_tasks.js"); // 尚未转写的同包文件，保留未来路径
  const { readAssistantGeneration } = require("./assistant_generations.js"); // 尚未转写的同包文件，保留未来路径
  if (!s.nativeToolPhaseActive(ctx)) {
    return false;
  }
  if (!s.ctx) {
    return true;
  }
  const generation = assistantControlScopeFrom(s.ctx).GenerationID;
  if (generation === "") {
    return true;
  }
  if (!this.repo) {
    return false;
  }
  const [current, ok] = readAssistantGeneration(this.repo, s.ChatOwnerID, s.ChatSessionID);
  return ok && current.ID === generation && current.Status === "running" && !current.CancelRequested;
}

/**
 * 将原生审批相关方法分别挂载到 assistantHandlers、agentToolGateway 与 AgentToolSession 原型上。
 * @param {Function|null} HandlersClass assistantHandlers 构造函数。
 * @param {Function|null} GatewayClass agentToolGateway 构造函数。
 * @param {Function|null} SessionClass AgentToolSession 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantNativeApprovalMethods(HandlersClass, GatewayClass, SessionClass) {
  if (HandlersClass) {
    HandlersClass.prototype.nativeApprovals = nativeApprovals;
  }
  if (GatewayClass) {
    GatewayClass.prototype.approveNativeTool = approveNativeTool;
    GatewayClass.prototype.nativeGatewayTool = nativeGatewayTool;
    GatewayClass.prototype.nativeToolTurnActive = nativeToolTurnActive;
  }
  if (SessionClass) {
    SessionClass.prototype.nativeToolPhaseActive = nativeToolPhaseActive;
  }
}

module.exports = {
  secretFieldSuffixes,
  secretValuePatterns,
  nativeReviewBudget,
  nativeReviewPoll,
  nativeApprovalWait,
  nativeToolApprovalResult,
  redactNativeApprovalInput,
  redactNativeApprovalInputFields,
  secretFieldName,
  redactSecretValues,
  redactJSONStrings,
  nativeApprovalPhase,
  nativeReviewRefusal,
  attachAssistantNativeApprovalMethods,
};
