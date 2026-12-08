// assistant_conversation_cleanup.js —— 对应 Go 文件：internal/httpapi/assistant_conversation_cleanup.go
//
// 文件作用与职责边界：
// 统一处理已删除对话的遗留资源清算：
// 按需求是否已交付（`conversationIssueDelivered`）分别回收或删除对话自建的工作区运行与未派发 SOP 的自建需求，
// 并触发已删除对话附件的后台延迟清理队列（`deleteConversation`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(h *assistantHandlers)` 跨文件方法直接挂载到 `assistantHandlers.prototype`。

"use strict";

const { TerminalRunStatus } = require("../domain/run_eval.js");
const { IssueDeleteUnsuccessful } = require("../repo/issues_delete.js");
const { assistantHandlers } = require("./assistant.js");

/**
 * 删除指定对话并清算其关联的工作区、未交付自建需求与消息附件（手工删除、定时清理及替换均走此入口）。
 *
 * @param {number} userID 会话所有者用户 ID。
 * @param {string} id 对话会话 ID。
 * @returns {void} 无返回值；删除会话失败时抛出错误。
 */
assistantHandlers.prototype.deleteConversation = function deleteConversation(userID, id) {
  const { deleteAssistantConversation } = require("./assistant_session_cleanup.js"); // 尚未转写
  const [conv, found] = this.repo.AssistantSession(userID, id);
  deleteAssistantConversation(this.repo, userID, id);
  if (found) {
    this.settleDeletedConversation(conv);
    this.queueConversationAttachments(conv);
  }
};

/**
 * 逐个清算被删除对话曾操作过的需求：已交付的需求保留并仅结束工作区回收沙箱；
 * 未交付的需求丢弃工作区，且若为本对话自建且从未派发 SOP 则一并删除该需求。
 *
 * @param {Object} conv 已删除的对话会话对象（`domain.AssistantSession`）。
 * @returns {void} 无返回值。
 */
assistantHandlers.prototype.settleDeletedConversation = function settleDeletedConversation(conv) {
  const { ownWorkspaceRunIDs } = require("./assistant_session_cleanup.js"); // 尚未转写
  const workspaces = {};
  const issues = [];
  const track = (issueID) => {
    if (!Object.prototype.hasOwnProperty.call(workspaces, issueID)) {
      workspaces[issueID] = [];
      issues.push(issueID);
    }
  };
  for (const runID of ownWorkspaceRunIDs(conv) ?? []) {
    const [run, ok] = this.repo.RunState(runID);
    if (!ok || !run.IsWorkspace()) {
      continue;
    }
    const issueID = (run.ExecutionContext && run.ExecutionContext.IssueID ? run.ExecutionContext.IssueID : "").trim();
    if (issueID === "") {
      this.discardConversationWorkspace(runID);
      continue;
    }
    track(issueID);
    workspaces[issueID].push(runID);
  }
  const convIssueID = (conv.IssueID ?? "").trim();
  if (convIssueID !== "") {
    track(convIssueID);
  }
  for (const issueID of issues) {
    const [issue, ok] = this.repo.Issue(issueID);
    if (ok && conversationIssueDelivered(issue)) {
      for (const runID of workspaces[issueID]) {
        this.endConversationWorkspace(runID);
      }
      continue;
    }
    for (const runID of workspaces[issueID]) {
      this.discardConversationWorkspace(runID);
    }
    if (ok && issue.ConversationSessionID === conv.ID && issue.ProjectID === conv.ProjectID) {
      this.deleteConversationIssue(issue);
    }
  }
};

/**
 * 判断需求是否已产生有效交付（已完成、交付已锁定、已提交 MR 或处于 `in_review` 状态）。
 *
 * @param {Object} issue 需求对象（`domain.Issue`）。
 * @returns {boolean} 是否已交付。
 */
function conversationIssueDelivered(issue) {
  return (
    issue.Completed() ||
    issue.DeliveryLocked() ||
    (issue.DeliveryMRList() ?? []).length > 0 ||
    (issue.Status ?? "").trim().toLowerCase() === "in_review"
  );
}

/**
 * 删除由被删对话创建且从未派发 SOP 的未交付需求及其遗留工作区记录。
 *
 * @param {Object} issue 需求对象（`domain.Issue`）。
 * @returns {void} 无返回值。
 */
assistantHandlers.prototype.deleteConversationIssue = function deleteConversationIssue(issue) {
  let dispatched = false;
  try {
    dispatched = this.repo.IssueHasTasks(issue.ID);
  } catch (err) {
    console.log(`keep requirement ${issue.ID} of a deleted conversation: ${err}`);
    return;
  }
  if (dispatched) {
    return;
  }
  let runIDs;
  try {
    runIDs = this.repo.IssueDeletionRuns(issue.ID, IssueDeleteUnsuccessful);
  } catch (err) {
    console.log(`keep requirement ${issue.ID} of a deleted conversation: ${err}`);
    return;
  }
  for (const runID of runIDs ?? []) {
    const [run, ok] = this.repo.RunState(runID);
    if (ok && !run.IsWorkspace()) {
      return;
    }
  }
  if ((runIDs ?? []).length > 0 && this.engine == null) {
    return;
  }
  for (const runID of runIDs ?? []) {
    try {
      this.engine.DeleteRun(runID);
    } catch (err) {
      console.log(`keep requirement ${issue.ID} of a deleted conversation: delete workspace run=${runID}: ${err}`);
      return;
    }
  }
  try {
    this.repo.DeleteIssue(issue.ID);
  } catch (err) {
    console.log(`delete requirement ${issue.ID} of a deleted conversation: ${err}`);
  }
};

/**
 * 结束被删除对话打开的工作区运行以回收沙箱（保留运行记录用于用量与交付分析）；仍在执行或已请求暂停时跳过。
 *
 * @param {string} runID 工作区运行 ID。
 * @returns {boolean} 工作区是否已处于或成功进入终态。
 */
assistantHandlers.prototype.endConversationWorkspace = function endConversationWorkspace(runID) {
  runID = (runID ?? "").trim();
  if (runID === "" || this.engine == null) {
    return false;
  }
  const [run, ok] = this.repo.RunState(runID);
  if (!ok || !run.IsWorkspace() || run.PauseRequested) {
    return false;
  }
  if (TerminalRunStatus(run.Status)) {
    return true;
  }
  let busy = run.Status !== "waiting";
  for (const node of Object.values(run.Nodes ?? {})) {
    busy = busy || (node != null && (node.Status === "running" || node.Status === "waiting_approval"));
  }
  if (busy) {
    console.log(`keep workspace run=${runID} of a deleted conversation: it is ${run.Status} or has work in progress`);
    return false;
  }
  try {
    this.engine.Cancel(runID);
    return true;
  } catch (err) {
    console.log(`end workspace run=${runID} of a deleted conversation: ${err}`);
    return false;
  }
};

/**
 * 结束并彻底删除被删除对话打开的未交付工作区运行记录。
 *
 * @param {string} runID 工作区运行 ID。
 * @returns {void} 无返回值。
 */
assistantHandlers.prototype.discardConversationWorkspace = function discardConversationWorkspace(runID) {
  if (!this.endConversationWorkspace(runID)) {
    return;
  }
  try {
    this.engine.DeleteRun(runID);
  } catch (err) {
    console.log(`delete workspace run=${runID} of a deleted conversation: ${err}`);
  }
};

module.exports = {
  conversationIssueDelivered,
};
