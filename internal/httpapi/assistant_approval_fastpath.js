// assistant_approval_fastpath.js —— 对应 Go 文件：internal/httpapi/assistant_approval_fastpath.go
//
// 文件作用与职责边界：
// 提供“帮我批准”模式的零 Token 规则快路径评估、审批入参深拷贝结构化脱敏、载荷预算裁剪与操作指纹计算：
// 仅对平台内置 `issues_comments_add` 的简短纯文本无外链无敏感信息评论直接放行，绝不放行外部 MCP，也绝不硬拒绝。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(h *assistantHandlers)` 跨文件方法通过 `attachApprovalFastPathMethods` 挂载到 `assistantHandlers.prototype`；
// - Go 的 `(assistantApprovalReview, bool)` 译为返回 `[review, boolean]` 元组。

"use strict";

const crypto = require("node:crypto");

const { redactAgentToolResult } = require("./agent_tool_catalog.js");

const assistantApprovalRuleModel = "rule";
const assistantApprovalPolicyModel = "policy";
const assistantApprovalMaxConsecutiveDenies = 3;
const assistantApprovalCommentFastMaxRunes = 500;

/**
 * 规则快路径：在调用独立审查模型前，对严格安全、低风险且可逆的平台内置短评（`issues_comments_add`）以零 Token 直接放行。
 *
 * @param {Object} ctx 调用上下文（含操作来源标记）。
 * @param {Object} user 当前用户对象（`domain.User`）。
 * @param {string} tool 工具名。
 * @param {Record<string, any>} args 工具参数。
 * @returns {[Object, boolean]} `[review, matched]` 元组。
 */
function evaluateApprovalFastPath(ctx, user, tool, args) {
  const {
    assistantApprovalReview,
    approvalActionSourceFrom,
    approvalSourceBuiltinPlatform,
  } = require("./assistant_approval_review.js");
  tool = (tool ?? "").trim();
  if (approvalActionSourceFrom(ctx) !== approvalSourceBuiltinPlatform || tool !== "issues_comments_add") {
    return [new assistantApprovalReview(), false];
  }
  if (!approvalCommentFastPathSafe(args, user)) {
    return [new assistantApprovalReview(), false];
  }
  return [
    new assistantApprovalReview({
      Outcome: "allow",
      RiskLevel: "low",
      UserAuthorization: "high",
      Model: assistantApprovalRuleModel,
      Rationale: "项目内简短纯文本评论写入，范围明确且无外链或敏感内容",
    }),
    true,
  ];
}

/**
 * 校验评论参数是否满足规则快路径安全条件：非空、不超过 500 字符、不含协议链接且无脱敏命中。
 *
 * @param {Record<string, any>} args 工具参数对象。
 * @param {Object} user 当前用户对象（`domain.User`）。
 * @returns {boolean} 是否安全可走快路径。
 */
function approvalCommentFastPathSafe(args, user) {
  const { redactSecretValues, redactJSONStrings } = require("./assistant_mcp_approval.js"); // 尚未转写
  if (!args || Object.keys(args).length === 0) {
    return false;
  }
  const normalized = normalizeApprovalForRedaction(args);
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
    return false;
  }
  const bodyMap = normalized.body;
  if (!bodyMap || typeof bodyMap !== "object" || Array.isArray(bodyMap)) {
    return false;
  }
  let text = typeof bodyMap.body === "string" ? bodyMap.body : "";
  if (text.trim() === "") {
    text = typeof bodyMap.content === "string" ? bodyMap.content : "";
  }
  text = text.trim();
  if (text === "" || Array.from(text).length > assistantApprovalCommentFastMaxRunes) {
    return false;
  }
  const lower = text.toLowerCase();
  for (const scheme of ["http://", "https://", "ftp://", "mailto:"]) {
    if (lower.includes(scheme)) {
      return false;
    }
  }
  if (redactSecretValues(redactAgentToolResult(text, user)) !== text) {
    return false;
  }
  const hidden = [];
  redactJSONStrings(normalized, user, "", hidden);
  return hidden.length === 0;
}

/**
 * 深拷贝审批参数并复用手工审批的结构化脱敏逻辑，保证调用方原参数对象不被原地篡改。
 *
 * @param {Record<string, any> | null} args 原始工具参数。
 * @param {Object} user 当前用户对象（`domain.User`）。
 * @returns {Record<string, any> | null} 脱敏后的深拷贝参数对象或 `null`。
 */
function redactApprovalArguments(args, user) {
  const { redactJSONStrings } = require("./assistant_mcp_approval.js"); // 尚未转写
  if (!args || Object.keys(args).length === 0) {
    return null;
  }
  const normalized = normalizeApprovalForRedaction(args);
  const hidden = [];
  const redacted = redactJSONStrings(normalized, user, "", hidden);
  return redacted && typeof redacted === "object" && !Array.isArray(redacted) ? redacted : null;
}

/**
 * 将审批参数递归规范化为纯 JSON 兼容值（解包 `Buffer`/`json.RawMessage` 并深拷贝对象与数组）。
 *
 * @param {any} v 任意输入值。
 * @returns {any} 规范化后的深拷贝值。
 */
function normalizeApprovalForRedaction(v) {
  if (v == null || typeof v === "string" || typeof v === "boolean" || typeof v === "number") {
    return v;
  }
  if (Buffer.isBuffer(v)) {
    const trimmed = v.toString("utf8").trim();
    if (trimmed === "") {
      return null;
    }
    try {
      return JSON.parse(trimmed);
    } catch (_err) {
      return v.toString("utf8");
    }
  }
  if (Array.isArray(v)) {
    return v.map((item) => normalizeApprovalForRedaction(item));
  }
  if (typeof v === "object") {
    const out = {};
    for (const [k, item] of Object.entries(v)) {
      out[k] = normalizeApprovalForRedaction(item);
    }
    return out;
  }
  return String(v);
}

/**
 * 检查序列化后的审查载荷是否不超过 `maxBytes`；超限时逐步丢弃较早的对话消息并标记 `Truncated=true`，
 * 绝不截断执行参数本身（若仅参数就超限则返回 `ok=false` 安全闭环拒绝）。
 *
 * @param {Object} action 审批审查输入对象（`assistantApprovalInput`）。
 * @param {number} maxBytes 最大允许字节数。
 * @returns {[Object, boolean]} `[fittedAction, ok]` 元组。
 */
function fitApprovalReviewBudget(action, maxBytes) {
  const next = Object.assign({}, action, {
    Messages: Array.isArray(action.Messages) ? action.Messages.slice() : [],
  });
  let data = Buffer.from(JSON.stringify(next), "utf8");
  if (data.length <= maxBytes) {
    return [next, true];
  }
  while (next.Messages.length > 1) {
    next.Messages = next.Messages.slice(1);
    next.Truncated = true;
    data = Buffer.from(JSON.stringify(next), "utf8");
    if (data.length <= maxBytes) {
      return [next, true];
    }
  }
  return [next, false];
}

/**
 * 计算待审批工具与参数的 SHA-256 指纹，用于同轮内缓存已拒绝的重复尝试。
 *
 * @param {string} tool 工具名。
 * @param {Record<string, any>} args 工具参数。
 * @returns {string} 十六进制 SHA-256 指纹。
 */
function approvalActionFingerprint(tool, args) {
  const trimmed = (tool ?? "").trim();
  const payload = { tool: trimmed };
  if (args != null && Object.keys(args).length > 0) {
    payload.args = args;
  }
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/**
 * 将本文件的跨文件方法挂载到 `assistantHandlers.prototype`。
 *
 * @param {Function} HandlersClass `assistantHandlers` 构造函数。
 * @returns {void} 无返回值。
 */
function attachApprovalFastPathMethods(HandlersClass) {
  HandlersClass.prototype.evaluateApprovalFastPath = evaluateApprovalFastPath;
}

module.exports = {
  assistantApprovalRuleModel,
  assistantApprovalPolicyModel,
  assistantApprovalMaxConsecutiveDenies,
  assistantApprovalCommentFastMaxRunes,
  approvalCommentFastPathSafe,
  redactApprovalArguments,
  normalizeApprovalForRedaction,
  fitApprovalReviewBudget,
  approvalActionFingerprint,
  attachApprovalFastPathMethods,
};
