"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_fork.go
 * 职责边界：提供助手会话分支创建（forkSession）与历史用户消息编辑替换（editSession）HTTP 处理器，
 * 包含继承草稿只读标记、跨用户附件复制、历史分支执行器追溯与主讨论 CLI 兼容性校验。
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { AssistantSession } = require("../domain/assistant.js");
const {
  assistantModelEngine,
  assistantModelHasEnginePrefix,
  assistantConversationEngine,
  assistantRequestModel,
} = require("./assistant_engines.js");

/**
 * 从指定用户消息处分叉创建新会话分支，复制跨用户附件并将继承的草稿标记为只读历史。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function forkSession(c) {
  const { decode } = require("./gin_helpers.js"); // 尚未转写的同包文件，保留未来路径
  const { newAssistantSessionID } = require("./assistant_session.js"); // 尚未转写的同包文件，保留未来路径
  const { truncateRunes } = require("./assistant.js");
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
  const [source, exists] = this.repo.AssistantSession(owner, c.Param("id"));
  if (!exists) {
    c.JSON(404, { error: "原会话不存在" });
    return;
  }
  const body = { messageIndex: null, content: "", updatedAt: null };
  if (!decode(c, body)) {
    return;
  }
  const idx = body.messageIndex;
  if (
    idx === null ||
    idx === undefined ||
    idx < 0 ||
    idx >= source.Messages.length ||
    source.Messages[idx].Role !== "user" ||
    (body.content || "").trim() === "" ||
    Buffer.byteLength(body.content || "", "utf8") > (64 << 10)
  ) {
    c.JSON(400, { error: "请选择用户消息并填写内容（最多 64 KB）" });
    return;
  }
  const reqUpdated = body.updatedAt ? new Date(body.updatedAt).getTime() : NaN;
  const srcUpdated = source.UpdatedAt ? new Date(source.UpdatedAt).getTime() : NaN;
  if (reqUpdated !== srcUpdated) {
    c.JSON(409, { error: "原会话已更新，请重新打开后编辑" });
    return;
  }
  // 在事务检查前先回收可能过期的生成任务。
  const [job, hasJob] = this.readGeneration(owner, source.ID);
  if (hasJob && job.Status === "running") {
    c.JSON(409, { error: "请先停止原会话的生成，再创建分支" });
    return;
  }
  const edited = {
    ...source.Messages[idx],
    Attachments: [...(source.Messages[idx].Attachments || [])],
    Content: body.content.trim(),
    AuthorID: user.ID,
    AuthorName: user.LoginName,
    CreatedAt: new Date(),
    SpeakerName: "",
    SpeakerAgentID: "",
    Model: "",
    Usage: null,
  };
  for (let i = 0; i < edited.Attachments.length; i++) {
    const a = edited.Attachments[i];
    let attachmentOwner = source.Messages[idx].AuthorID;
    if (!attachmentOwner) {
      attachmentOwner = owner;
    }
    if (attachmentOwner !== user.ID) {
      try {
        edited.Attachments[i] = copyForkAttachment(attachmentOwner, user.ID, a.ID, source.ProjectID);
      } catch (_) {
        c.JSON(400, { error: "无法复制原消息附件" });
        return;
      }
    }
  }
  // 继承来的草稿仅作为历史展示，不能在新分支中触发审批按钮。
  const prefix = source.Messages.slice(0, idx).map((m) => ({ ...m }));
  for (let i = 0; i < prefix.length; i++) {
    const m = prefix[i];
    if (m.Role !== "assistant") {
      continue;
    }
    let value;
    try {
      value = JSON.parse(m.Content);
    } catch (_) {
      continue;
    }
    const drafts = value && Array.isArray(value.drafts) ? value.drafts : null;
    if (drafts && drafts.length > 0) {
      for (const d of drafts) {
        if (d && typeof d === "object") {
          d.inherited = true;
        }
      }
      prefix[i].Content = JSON.stringify(value);
    }
  }
  let executor = this.forkExecutor(c, source, user.ID);
  if (executor === "" && source.Model !== "") {
    [executor] = assistantModelEngine(source.Model);
  }
  const branch = new AssistantSession({
    ID: newAssistantSessionID(),
    UserID: user.ID,
    ProjectID: source.ProjectID,
    IssueID: source.IssueID,
    Model: source.Model,
    Effort: source.Effort,
    Executor: executor,
    Messages: [...prefix, edited],
    Shared: source.Shared,
    RunID: source.RunID,
    ParentSessionID: source.ID,
    RootSessionID: source.RootSessionID || source.ID,
    ForkMessageIndex: idx,
    Title: "分支 · " + truncateRunes(edited.Content, 28),
  });
  if (source.Shared) {
    branch.ID = "sop-branch-" + branch.ID;
  }
  try {
    this.repo.CreateAssistantSessionBranch(source, branch);
  } catch (err) {
    c.JSON(409, { error: err.message });
    return;
  }
  const [saved] = this.repo.AssistantSession(user.ID, branch.ID);
  c.JSON(201, saved);
}

/**
 * 为历史遗留未记录 Executor 的分支会话，从可读父/根会话中追溯对应的 CLI 执行器。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @param {AssistantSession} session 目标会话。
 * @param {number} userID 当前用户 ID。
 * @returns {string} 追溯到的执行器标识或空字符串。
 */
function forkExecutor(c, session, userID) {
  if (session.Executor !== "" || session.ParentSessionID === "") {
    return session.Executor;
  }
  if (assistantModelHasEnginePrefix(session.Model)) {
    const [engine] = assistantModelEngine(session.Model);
    return engine;
  }
  for (const id of [session.ParentSessionID, session.RootSessionID]) {
    if (!id || id === session.ID) {
      continue;
    }
    let owner;
    try {
      [owner] = this.conversationReadScope(c, id, userID);
    } catch (_) {
      continue;
    }
    const [parent, ok] = this.repo.AssistantSession(owner, id);
    if (!ok || parent.ProjectID !== session.ProjectID || parent.RunID !== session.RunID || parent.Shared !== session.Shared) {
      continue;
    }
    if (!matchesForkHistory(session, parent)) {
      continue;
    }
    if (parent.Executor !== "") {
      return parent.Executor;
    }
    if (assistantModelHasEnginePrefix(parent.Model)) {
      const [engine] = assistantModelEngine(parent.Model);
      return engine;
    }
  }
  return "";
}

/**
 * 判断父会话的历史记录是否与分支继承的上下文匹配。
 * @param {AssistantSession} fork 分支会话。
 * @param {AssistantSession} parent 父会话或根会话。
 * @returns {boolean} 是否匹配。
 */
function matchesForkHistory(fork, parent) {
  const forkCreated = fork.CreatedAt ? new Date(fork.CreatedAt).getTime() : 0;
  const parentUpdated = parent.UpdatedAt ? new Date(parent.UpdatedAt).getTime() : 0;
  if (parent.Model === fork.Model && forkCreated !== 0 && parentUpdated <= forkCreated) {
    return true;
  }
  const limit = Math.min(fork.ForkMessageIndex, (fork.Messages || []).length);
  for (let i = limit - 1; i >= 0; i--) {
    const message = fork.Messages[i];
    if (message.Role !== "assistant" || message.SpeakerAgentID !== "" || message.Model === "") {
      continue;
    }
    if (i >= (parent.Messages || []).length) {
      return false;
    }
    const other = parent.Messages[i];
    if (other.Role !== message.Role || other.SpeakerAgentID !== "" || other.Model !== message.Model) {
      return false;
    }
    if (message.GenerationID !== "") {
      return message.GenerationID === other.GenerationID;
    }
    const mTime = message.CreatedAt ? new Date(message.CreatedAt).getTime() : 0;
    const oTime = other.CreatedAt ? new Date(other.CreatedAt).getTime() : 0;
    return mTime !== 0 && mTime === oTime;
  }
  return false;
}

/**
 * 将原消息附件从源用户目录复制到当前用户目录，生成全新附件 ID 并校验项目归属与大小上限。
 * @param {number} from 源附件归属用户 ID。
 * @param {number} to 目标用户 ID。
 * @param {string} id 原附件 ID。
 * @param {string} project 所属项目 ID。
 * @returns {object} 复制后的 AssistantAttachment 元数据；失败时抛出错误。
 */
function copyForkAttachment(from, to, id, project) {
  const {
    openWorkbenchAttachment,
    workbenchAttachmentLimit,
    workbenchAttachmentDir,
  } = require("./assistant_workbench.js"); // 尚未转写的同包文件，保留未来路径
  const [record, file] = openWorkbenchAttachment(from, id);
  try {
    if (record.ProjectID !== project) {
      throw new Error("attachment not found");
    }
    const data = fs.readFileSync(file);
    if (data.length > workbenchAttachmentLimit) {
      throw new Error("attachment exceeds limit");
    }
    record.ID = crypto.randomBytes(16).toString("hex");
    const dir = workbenchAttachmentDir(to);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, record.ID + ".bin"), data, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, record.ID + ".json"), JSON.stringify(record), { mode: 0o600 });
    return record.AssistantAttachment || record;
  } finally {
    if (file && typeof file.close === "function") {
      file.close();
    }
  }
}

/**
 * 从指定用户消息处覆盖替换后续会话记录；若在共享分支中编辑，同时校验与主讨论 CLI 一致性并回写主讨论。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function editSession(c) {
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
  const [source, exists] = this.repo.AssistantSession(owner, c.Param("id"));
  if (!exists) {
    c.JSON(404, { error: "会话不存在" });
    return;
  }
  const body = { messageIndex: null, content: "", updatedAt: null };
  if (!decode(c, body)) {
    return;
  }
  const idx = body.messageIndex;
  if (
    idx === null ||
    idx === undefined ||
    idx < 0 ||
    idx >= source.Messages.length ||
    source.Messages[idx].Role !== "user" ||
    (body.content || "").trim() === "" ||
    Buffer.byteLength(body.content || "", "utf8") > (64 << 10)
  ) {
    c.JSON(400, { error: "请选择用户消息并填写内容" });
    return;
  }
  const reqUpdated = body.updatedAt ? new Date(body.updatedAt).getTime() : NaN;
  const srcUpdated = source.UpdatedAt ? new Date(source.UpdatedAt).getTime() : NaN;
  if (reqUpdated !== srcUpdated) {
    c.JSON(409, { error: "会话已更新，请重新打开后编辑" });
    return;
  }
  const edited = {
    ...source.Messages[idx],
    Content: body.content.trim(),
    AuthorID: user.ID,
    AuthorName: user.LoginName,
    CreatedAt: new Date(),
    Attachments: [...(source.Messages[idx].Attachments || [])],
  };
  for (let i = 0; i < edited.Attachments.length; i++) {
    const a = edited.Attachments[i];
    let attachmentOwner = source.Messages[idx].AuthorID;
    if (!attachmentOwner) {
      attachmentOwner = owner;
    }
    if (attachmentOwner !== user.ID) {
      try {
        edited.Attachments[i] = copyForkAttachment(attachmentOwner, user.ID, a.ID, source.ProjectID);
      } catch (_) {
        c.JSON(400, { error: "无法复制消息附件" });
        return;
      }
    }
  }
  // 在替换历史前先解析遗留分支的 Executor。
  source.Executor = this.forkExecutor(c, source, user.ID);
  const target = [];
  let resultOwner = owner;
  let resultID = source.ID;
  if (source.Shared && source.ParentSessionID !== "") {
    const [main, mainExists] = this.repo.SharedAssistantSession(source.RootSessionID);
    if (!mainExists) {
      c.JSON(409, { error: "主讨论不存在" });
      return;
    }
    const inherited = assistantConversationEngine(source.Messages.slice(0, idx), source.Executor);
    const mainExecutor = this.forkExecutor(c, main, user.ID);
    let mainEngine = assistantConversationEngine(main.Messages, mainExecutor);
    if (mainEngine === "" && (mainExecutor !== "" || main.Model !== "")) {
      [mainEngine] = assistantModelEngine(assistantRequestModel(mainExecutor, main.Model));
    }
    if (inherited !== "" && mainEngine !== "" && inherited !== mainEngine) {
      c.JSON(409, { error: "分支与主讨论使用不同的 CLI，无法将分支消息编辑到主讨论" });
      return;
    }
    target.push(main);
    resultOwner = main.UserID;
    resultID = main.ID;
  }
  try {
    this.repo.ReplaceAssistantTurn(source, idx, edited, ...target);
  } catch (err) {
    c.JSON(409, { error: err.message });
    return;
  }
  const [saved] = this.repo.AssistantSession(resultOwner, resultID);
  saved.Executor = this.forkExecutor(c, saved, user.ID);
  c.JSON(200, saved);
}

/**
 * 将本文件的分支与编辑方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantForkMethods(HandlersClass) {
  HandlersClass.prototype.forkSession = forkSession;
  HandlersClass.prototype.forkExecutor = forkExecutor;
  HandlersClass.prototype.editSession = editSession;
}

module.exports = {
  matchesForkHistory,
  copyForkAttachment,
  attachAssistantForkMethods,
};
