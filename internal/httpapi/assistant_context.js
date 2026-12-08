// assistant_context.js —— 对应 Go 文件：internal/httpapi/assistant_context.go
//
// 文件作用与职责边界：
// 提供助手会话与需求（Issue）关联的校验与 HTTP 接口：
// 校验会话可绑定的同项目需求（`validateSessionIssue`）、更新会话关联需求（`sessionIssue`）
// 以及按需求维度查询关联会话列表（`issueConversations`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(h *assistantHandlers)` 跨文件方法直接挂载到 `assistantHandlers.prototype`。

"use strict";

const { assistantHandlers } = require("./assistant.js");

/**
 * 校验目标需求是否存在、属于当前项目且当前用户拥有该项目的工作台访问权限。
 *
 * @param {Object} c Gin 请求上下文。
 * @param {string} projectID 项目 ID。
 * @param {string} issueID 待关联需求 ID（为空时直接放行）。
 * @param {number} userID 当前用户 ID。
 * @returns {void} 无返回值；校验失败时抛出错误。
 */
assistantHandlers.prototype.validateSessionIssue = function validateSessionIssue(c, projectID, issueID, userID) {
  if (issueID === "") {
    return;
  }
  if (projectID === "" || !this.workbenchProjectAllowed(c, projectID, userID)) {
    throw new Error("请先选择有权限的项目，再关联需求");
  }
  const [issue, ok] = this.repo.Issue(issueID);
  if (!ok || issue.ProjectID !== projectID) {
    throw new Error("需求不存在或不属于当前项目");
  }
};

/**
 * 处理更新指定助手会话关联需求的 HTTP 请求（带 `updatedAt` 乐观锁）。
 *
 * @param {Object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
assistantHandlers.prototype.sessionIssue = function sessionIssue(c) {
  const { decode } = require("./gin_helpers.js"); // 尚未转写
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
  const [s, found] = this.repo.AssistantSession(owner, c.Param("id"));
  if (!found) {
    c.JSON(404, { error: "会话不存在" });
    return;
  }
  const body = {};
  if (!decode(c, body)) {
    return;
  }
  const issueID = (body.issueId ?? "").trim();
  try {
    this.validateSessionIssue(c, s.ProjectID, issueID, user.ID);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  try {
    const saved = this.repo.SetAssistantSessionIssue(owner, s.ID, issueID, body.updatedAt ? new Date(body.updatedAt) : null);
    c.JSON(200, saved);
  } catch (err) {
    c.JSON(409, { error: err.message });
  }
};

/**
 * 处理查询指定需求关联的助手会话列表请求（鉴权后设置 `assistantIssueID` 并复用 `listSessions`）。
 *
 * @param {Object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
assistantHandlers.prototype.issueConversations = function issueConversations(c) {
  const [user, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  const [issue, found] = this.repo.Issue(c.Param("id"));
  if (!found) {
    c.JSON(404, { error: "需求不存在" });
    return;
  }
  if (!this.workbenchProjectAllowed(c, issue.ProjectID, user.ID)) {
    c.JSON(403, { error: "无权访问项目" });
    return;
  }
  c.Set("assistantIssueID", issue.ID);
  this.listSessions(c);
};

module.exports = {};
