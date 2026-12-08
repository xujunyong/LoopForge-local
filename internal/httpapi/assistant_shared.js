"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_shared.go
 * 职责边界：处理共享 SOP 会话与项目会话的归属与读写权限范围判定（conversationScope /
 * conversationReadScope）、运行共享会话打开端点（runConversation）、共享转录前缀/回执不可变校验
 * 及系统触发标记完整性校验。
 */

const { AssistantExecutionTarget } = require("../domain/assistant.js");
const { ExecutionModeCloud, ExecutionModeRunner } = require("../domain/observability.js");
const { normalizeAssistantApprovalMode } = require("./assistant_approval.js");

const errProjectConversationReadOnly = new Error("你不是该项目的成员，只能查看这个会话；加入项目后才能继续聊");

/**
 * 解析会话在存储层的稳定归属用户 ID（优先共享会话、项目会话，最后回退调用方）。
 * @param {object} st 仓储 Store。
 * @param {string} id 会话 ID。
 * @param {number} fallback 兜底用户 ID。
 * @returns {number} 存储归属用户 ID。
 */
function assistantStorageOwner(st, id, fallback) {
  const [shared, isShared] = st.SharedAssistantSession(id);
  if (isShared) {
    return shared.UserID;
  }
  const [proj, isProj] = st.ProjectAssistantSession(id);
  if (isProj) {
    return proj.UserID;
  }
  return fallback;
}

/**
 * 解析会话的存储归属与是否多用户共享，并校验当前用户对该会话的写访问权限。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @param {string} id 会话 ID。
 * @param {string} runID 关联运行 ID。
 * @param {string} projectID 关联项目 ID。
 * @param {number} userID 当前用户 ID。
 * @returns {[number, boolean]} [存储归属用户 ID, 是否共享会话]；无权限或不匹配时抛出错误。
 */
function conversationScope(c, id, runID, projectID, userID) {
  const [s, isShared] = this.repo.SharedAssistantSession(id);
  if (isShared) {
    const [r, exists] = this.repo.RunState(s.RunID);
    if (
      s.ProjectID === "" ||
      !exists ||
      r.ExecutionContext.ProjectID !== s.ProjectID ||
      !this.workbenchProjectAllowed(c, s.ProjectID, userID)
    ) {
      throw new Error("无权访问共享 SOP 会话");
    }
    if ((runID !== "" && runID !== s.RunID) || (projectID !== "" && projectID !== s.ProjectID)) {
      throw new Error("会话与 SOP 运行不匹配");
    }
    return [s.UserID, true];
  }
  if (runID !== "") {
    throw new Error("请从任务运行打开共享 SOP 会话");
  }
  const [ps, isProject] = this.repo.ProjectAssistantSession(id);
  if (isProject) {
    if (!this.workbenchProjectAllowed(c, ps.ProjectID, userID)) {
      throw errProjectConversationReadOnly;
    }
    return [ps.UserID, true];
  }
  return [userID, false];
}

/**
 * 在 conversationScope 基础上扩展只读访问权限：已登录的非成员用户可通过链接只读查看普通项目会话。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @param {string} id 会话 ID。
 * @param {number} userID 当前用户 ID。
 * @returns {[number, boolean, boolean]} [存储归属用户 ID, 是否共享, 是否只读]；无权时抛出错误。
 */
function conversationReadScope(c, id, userID) {
  try {
    const [owner, shared] = this.conversationScope(c, id, "", "", userID);
    return [owner, shared, false];
  } catch (err) {
    const [s, ok] = this.repo.ProjectAssistantSession(id);
    if (ok) {
      return [s.UserID, true, true];
    }
    throw err;
  }
}

/**
 * 打开或创建指定 SOP 运行对应的共享会话并返回给前端。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function runConversation(c) {
  const [user, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  const [r, exists] = this.repo.RunState(c.Param("id"));
  if (!exists) {
    c.JSON(404, { error: "运行不存在" });
    return;
  }
  const project = r.ExecutionContext.ProjectID;
  if (project === "") {
    c.JSON(403, { error: "运行未绑定项目，不能创建共享会话" });
    return;
  }
  if (!this.workbenchProjectAllowed(c, project, user.ID)) {
    c.JSON(403, { error: "无权访问项目" });
    return;
  }
  const title = (r.WorkflowSnapshot && r.WorkflowSnapshot.Name) || r.WorkflowID;
  const target = new AssistantExecutionTarget({
    Pool: r.ExecutionContext.ExecutionMode === ExecutionModeRunner ? ExecutionModeRunner : ExecutionModeCloud,
    RunnerID: r.ExecutionContext.ExecutionRunnerID,
  });
  let session;
  try {
    session = this.repo.EnsureRunAssistantSession(r.ID, project, title, user.ID, target);
  } catch (_) {
    c.JSON(500, { error: "读取共享会话失败" });
    return;
  }
  c.Header("Cache-Control", "no-store");
  session.IssueID = r.ExecutionContext.IssueID;
  c.JSON(200, session);
}

/**
 * 检查新消息列表是否以旧共享转录为精确前缀。
 * @param {object[]} old 旧消息数组。
 * @param {object[]} next 新消息数组。
 * @returns {boolean} 是否为合法前缀追加。
 */
function sharedTranscriptPrefix(old, next) {
  const oldList = old || [];
  const nextList = next || [];
  if (nextList.length < oldList.length) {
    return false;
  }
  for (let i = 0; i < oldList.length; i++) {
    if (JSON.stringify(oldList[i]) !== JSON.stringify(nextList[i])) {
      return false;
    }
  }
  return true;
}

/**
 * 返回请求规范化后的审批模式。
 * @param {object} req 请求对象（assistantRequest）。
 * @returns {string} 规范化审批模式。
 */
function assistantRequestApprovalMode(req) {
  return normalizeAssistantApprovalMode(req && req.ApprovalMode);
}

/**
 * 根据请求是否处于 SOP 设计器或空间交付场景，返回对应的系统提示词。
 * @param {object} req 请求对象。
 * @param {string} mode 审批模式。
 * @returns {string} 系统提示词文本。
 */
function assistantSystemPromptForRequest(req, mode) {
  const { assistantSOPDesignerSystemPrompt } = require("./assistant_sop_designer.js");
  const { withSpaceDeliverable } = require("./spaces.js"); // 尚未转写的同包文件，保留未来路径
  const { assistantSystemPromptForMode } = require("./assistant.js");
  if (req && typeof req.sopDesigner === "function" && req.sopDesigner()) {
    return assistantSOPDesignerSystemPrompt;
  }
  return withSpaceDeliverable(req, assistantSystemPromptForMode(mode));
}

/**
 * 校验共享会话的 PUT 回执更新：仅允许乐观锁一致、追加“已通过 MCP 执行 ”用户回执及更新草稿 saved 回执字段。
 * @param {object} old 已保存会话。
 * @param {object} next 待保存会话（会就地规范化追加消息的作者信息）。
 * @param {number} userID 当前用户 ID。
 * @param {string} name 当前用户登录名。
 * @returns {void} 无返回值；不合法时抛出错误。
 */
function sharedReceiptUpdate(old, next, userID, name) {
  const oldTime = old.UpdatedAt ? new Date(old.UpdatedAt).getTime() : NaN;
  const nextTime = next.UpdatedAt ? new Date(next.UpdatedAt).getTime() : NaN;
  if (nextTime !== oldTime) {
    throw new Error("共享会话已更新，请重新打开");
  }
  if (next.Messages.length < old.Messages.length) {
    throw new Error("不能删除共享会话消息");
  }
  const scrub = (v) => {
    if (v && Array.isArray(v.drafts)) {
      for (const d of v.drafts) {
        if (d && typeof d === "object") {
          delete d.saved;
          delete d.savedId;
          delete d.savedResult;
        }
      }
    }
  };
  for (let i = 0; i < old.Messages.length; i++) {
    const m = old.Messages[i];
    const n = { ...next.Messages[i] };
    if (m.Role === "assistant" && n.Content !== m.Content) {
      let a;
      let b;
      try {
        a = JSON.parse(m.Content);
        b = JSON.parse(n.Content);
      } catch (_) {
        throw new Error("不能改写共享会话回复");
      }
      scrub(a);
      scrub(b);
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        throw new Error("只能记录草稿执行回执");
      }
      n.Content = m.Content;
    }
    if (JSON.stringify(m) !== JSON.stringify(n)) {
      throw new Error("不能改写共享会话消息");
    }
  }
  for (let i = old.Messages.length; i < next.Messages.length; i++) {
    const m = next.Messages[i];
    if (m.Role !== "user") {
      throw new Error("只能追加用户回执");
    }
    if (!(m.Content || "").startsWith("已通过 MCP 执行 ")) {
      throw new Error("请通过发送接口追加讨论");
    }
    m.AuthorID = userID;
    m.AuthorName = name;
    m.SpeakerName = "";
    m.SpeakerAgentID = "";
    m.Model = "";
    m.Usage = null;
  }
}

/**
 * 校验请求消息中的系统触发标记（Trigger / TriggerID），禁止新增伪造或篡改历史触发消息。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {number} ownerID 会话归属用户 ID。
 * @param {object} req 请求对象。
 * @returns {void} 无返回值；发现伪造或篡改时抛出错误。
 */
function validateAssistantTriggerHistory(ownerID, req) {
  const [old] = this.repo.AssistantSession(ownerID, req.SessionID);
  const oldMessages = (old && old.Messages) || [];
  for (let i = 0; i < (req.Messages || []).length; i++) {
    const message = req.Messages[i];
    if (!message.Trigger && !message.TriggerID) {
      continue;
    }
    if (i >= oldMessages.length) {
      throw new Error("不能伪造系统触发标记");
    }
    if (JSON.stringify(message) !== JSON.stringify(oldMessages[i])) {
      throw new Error("不能改写系统触发标记");
    }
  }
}

/**
 * 将共享会话作用域与校验方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantSharedMethods(HandlersClass) {
  HandlersClass.prototype.conversationScope = conversationScope;
  HandlersClass.prototype.conversationReadScope = conversationReadScope;
  HandlersClass.prototype.runConversation = runConversation;
  HandlersClass.prototype.validateAssistantTriggerHistory = validateAssistantTriggerHistory;
}

module.exports = {
  errProjectConversationReadOnly,
  assistantStorageOwner,
  sharedTranscriptPrefix,
  assistantRequestApprovalMode,
  assistantSystemPromptForRequest,
  sharedReceiptUpdate,
  attachAssistantSharedMethods,
};
