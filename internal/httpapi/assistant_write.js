"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_write.go
 * 职责边界：定义助手平台写入执行模式（审批模式到写入策略的映射与上下文存取）、
 *           延迟派发 SOP 工具集合、需求保存增量合并逻辑以及草稿批量应用。
 */

const { AssistantApprovalAuto, AssistantApprovalAssisted } = require("./assistant_approval.js");
const { assistantHandlers } = require("./assistant.js");
const { assistantMCPCall } = require("./assistant_mcp.js");
const { truncateRunes } = require("./assistant_prompt.js");

/**
 * 用于在上下文中存储助手执行模式的键。
 */
class assistantExecModeKey {}

/**
 * 描述助手平台写入工具的执行策略。
 */
class assistantExecMode {
  /**
   * 构造执行模式对象。
   * @param {object} [init={}] - 初始化字段。
   */
  constructor(init = {}) {
    this.AutoWrite = Boolean(init.AutoWrite);
    this.DeferSOP = Boolean(init.DeferSOP);
    this.ConfirmDangerous = Boolean(init.ConfirmDangerous);
    this.ReviewWrites = Boolean(init.ReviewWrites);
  }
}

/**
 * 将助手审批模式映射为会话网关的写入执行策略。
 * @param {string} mode - 审批模式字符串。
 * @returns {assistantExecMode} 对应的执行模式对象。
 */
function assistantExecModeForApproval(mode) {
  switch (mode) {
    case AssistantApprovalAuto:
      return new assistantExecMode({ AutoWrite: true });
    case AssistantApprovalAssisted:
      return new assistantExecMode({ AutoWrite: true, ReviewWrites: true });
    default:
      return new assistantExecMode();
  }
}

/**
 * 将助手执行模式写入上下文。
 * @param {object|null} ctx - 上下文对象。
 * @param {assistantExecMode} mode - 执行模式。
 * @returns {object} 包含执行模式的新上下文。
 */
function withAssistantExecMode(ctx, mode) {
  if (ctx == null) {
    return { Value: (k) => (k === assistantExecModeKey ? mode : undefined) };
  }
  if (typeof ctx.WithValue === "function") {
    return ctx.WithValue(assistantExecModeKey, mode);
  }
  return { ...ctx, [assistantExecModeKey]: mode };
}

/**
 * 从上下文读取助手执行模式，不存在时返回默认零值对象。
 * @param {object|null} ctx - 上下文对象。
 * @returns {assistantExecMode} 执行模式对象。
 */
function assistantExecModeFrom(ctx) {
  if (ctx == null) {
    return new assistantExecMode();
  }
  const mode = typeof ctx.Value === "function" ? ctx.Value(assistantExecModeKey) : ctx[assistantExecModeKey];
  return mode instanceof assistantExecMode ? mode : new assistantExecMode();
}

/**
 * 判断工具名称是否属于可延迟执行的 SOP 派发/调度发布类工具。
 * @param {string} name - 工具名称。
 * @returns {boolean} 是否为延迟 SOP 工具。
 */
function assistantDeferredSOPTool(name) {
  switch (String(name || "").trim()) {
    case "issues_dispatch":
    case "runs_start":
    case "runs_retry":
    case "schedule_jobs_run":
    case "schedule_jobs_save":
    case "schedule_jobs_delete":
    case "workflows_publish":
      return true;
    default:
      return false;
  }
}

/**
 * 将需求保存的增量补丁合并到已有需求记录中，保留未提供或空白字段的原值。
 * @param {*} body - 请求体补丁。
 * @param {Object<string, string>} pathParams - 路径参数。
 * @returns {*} 合并后的完整对象（无法合并时原样返回 body）。
 */
function mergeIssueSaveBody(body, pathParams) {
  if (this == null || this.repo == null) {
    return body;
  }
  let patch = {};
  if (body != null) {
    try {
      const parsed = JSON.parse(JSON.stringify(body));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return body;
      }
      patch = parsed;
    } catch (_) {
      return body;
    }
  }
  let id = patch.id != null ? String(patch.id).trim() : "";
  if (id === "" || id === "<nil>") {
    id = String((pathParams && pathParams.id) || "").trim();
    if (id !== "") {
      patch.id = id;
    }
  }
  if (id === "" || id === "<nil>") {
    return body;
  }
  const [existing, ok] = this.repo.Issue(id);
  if (!ok) {
    return body;
  }
  let base;
  try {
    base = JSON.parse(JSON.stringify(existing));
  } catch (_) {
    return body;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value == null) {
      continue;
    }
    if (typeof value === "string" && value.trim() === "") {
      continue;
    }
    base[key] = value;
  }
  return base;
}

/**
 * 批量执行助手生成的草稿列表，逐条记录保存成功状态或截断后的失败原因。
 * @param {object} ctx - 上下文对象。
 * @param {object} user - 当前用户（domain.User）。
 * @param {string} projectID - 项目 ID。
 * @param {Array<object>} drafts - 草稿列表（assistantDraft）。
 * @returns {Array<object>} 更新了 Saved / SaveError 字段的草稿列表。
 */
function applyAssistantDrafts(ctx, user, projectID, drafts) {
  const out = [];
  for (const draft of drafts || []) {
    const applied = { ...draft };
    const args = {};
    if (draft.Path != null) {
      args.path = draft.Path;
    }
    if (draft.Query != null) {
      args.query = draft.Query;
    }
    if (draft.Body && draft.Body.length > 0) {
      try {
        args.body = JSON.parse(String(draft.Body));
      } catch (_) {
        // 忽略无效 JSON
      }
    }
    try {
      this.dispatchAssistantMCPCall(
        ctx,
        user,
        projectID,
        new assistantMCPCall({ Server: "agentflow", Tool: draft.Tool, Arguments: args }),
      );
      applied.Saved = true;
    } catch (err) {
      if (assistantExecModeFrom(ctx).DeferSOP && assistantDeferredSOPTool(draft.Tool)) {
        applied.Saved = true;
      } else {
        applied.SaveError = truncateRunes(err.message || String(err), 300);
      }
    }
    out.push(applied);
  }
  return out;
}

// 挂载到 assistantHandlers 原型
assistantHandlers.prototype.mergeIssueSaveBody = mergeIssueSaveBody;
assistantHandlers.prototype.applyAssistantDrafts = applyAssistantDrafts;

module.exports = {
  assistantExecModeKey,
  assistantExecMode,
  assistantExecModeForApproval,
  withAssistantExecMode,
  assistantExecModeFrom,
  assistantDeferredSOPTool,
};
