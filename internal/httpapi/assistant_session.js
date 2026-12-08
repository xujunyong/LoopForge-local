"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_session.go
 * 职责边界：提供助手会话列表（listSessions）、归档（archiveSession）、已读标记（markSessionRead）与
 * 单会话读写删（session）HTTP 处理器，以及本地会话目录计算、ID 生成与持久化读写删辅助函数。
 */

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { AssistantSession } = require("../domain/assistant.js");
const { ErrAssistantPersonalWorkspaceProject } = require("../repo/assistant.js");
const { RunAssistantSessionID } = require("../repo/assistant_shared.js");
const { ErrAssistantReplyNotFound } = require("../repo/assistant_session_reads.js");
const { ErrAssistantExecutionLocked } = require("../repo/assistant_execution.js");
const { requireAssistantApprovalUser } = require("./assistant_approval.js");
const {
  assistantRequestModel,
  assistantModelEngine,
  assistantEngineCodeBuddy,
} = require("./assistant_engines.js");
const { draftExecutionTarget } = require("./assistant_execution.js");
const { assistantSharedSessionRoot } = require("./assistant_native_session.js");

/**
 * 兼容别名：对应 Go `type assistantConversation = domain.AssistantSession`。
 */
const assistantConversation = AssistantSession;

/**
 * 非项目成员以只读方式打开项目对话时的包装响应结构。
 */
class readOnlyConversation extends AssistantSession {
  /**
   * 构造只读会话视图对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    super(init);
    this.ReadOnly = Boolean(init.ReadOnly);
    this.ProjectName = init.ProjectName || "";
  }
}

/**
 * 列出当前登录用户可见的全部个人、共享 SOP 与项目对话，补齐生成状态、未读标记并按更新时间倒序返回。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function listSessions(c) {
  const { workbenchProjectAllowsUser } = require("./assistant_workbench.js"); // 尚未转写的同包文件，保留未来路径
  const { assistantSessionsForSurface } = require("./assistant_sop_designer.js");
  const { generationExecutingHere } = require("./assistant_unfinished.js"); // 尚未转写的同包文件，保留未来路径
  const { decorateRunSessions } = require("./assistant_session_runs.js");

  const [current, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录后使用 AI 助手" });
    return;
  }
  let items;
  try {
    items = listAssistantConversations(this.repo, current.ID);
  } catch (_) {
    c.JSON(500, { error: "读取对话失败" });
    return;
  }
  const [shared, projectChats] = this.repo.ListCrossUserAssistantSessions(current.ID);
  const sharedIDs = {};
  const runIDs = [];
  const projectIDs = [];
  const seenRuns = {};
  const seenProjects = {};
  const addProject = (id) => {
    if (id !== "" && !seenProjects[id]) {
      seenProjects[id] = true;
      projectIDs.push(id);
    }
  };
  for (const item of shared || []) {
    sharedIDs[item.ID] = true;
    if (!seenRuns[item.RunID]) {
      seenRuns[item.RunID] = true;
      runIDs.push(item.RunID);
    }
    addProject(item.ProjectID);
  }
  for (const item of projectChats || []) {
    addProject(item.ProjectID);
  }
  let runProjects;
  let projects;
  try {
    runProjects = this.repo.RunProjectIDs(runIDs);
    projects = this.repo.ProjectMemberships(projectIDs);
  } catch (_) {
    c.JSON(500, { error: "读取对话失败" });
    return;
  }
  const allowedProjects = {};
  if (projects && Object.keys(projects).length > 0) {
    const platformAdmin = this.isPlatformAdmin(c.Request);
    for (const [id, project] of Object.entries(projects)) {
      allowedProjects[id] = workbenchProjectAllowsUser(project, current.ID, platformAdmin);
    }
  }
  let out = visibleAssistantConversations(
    [...(items || []), ...(shared || []), ...(projectChats || [])],
    current.ID,
    sharedIDs,
    runProjects,
    allowedProjects
  );
  out = assistantSessionsForSurface(
    out,
    (c.Query("surface") || "").trim(),
    (c.Query("workflowId") || "").trim(),
    (c.Query("projectId") || "").trim(),
    current.ID
  );
  const ids = out.map((item) => item.ID);
  const statuses = this.repo.AssistantGenerationStatuses(current.ID, ids);
  for (let i = 0; i < out.length; i++) {
    out[i].GenerationStatus = "idle";
    out[i].GenerationID = "";
    out[i].Unread = false;
    const state = statuses && statuses[out[i].ID];
    if (state) {
      out[i].GenerationStatus = state.Status;
      if (state.Stale && generationExecutingHere(state.ID)) {
        out[i].GenerationStatus = "running";
      }
      out[i].GenerationID = state.ID;
      out[i].Unread =
        state.Status === "completed" &&
        state.FinishedAt !== null &&
        !state.Seen &&
        assistantSessionIncludesUser(out[i], current.ID);
    }
  }
  const issueID = typeof c.GetString === "function" ? c.GetString("assistantIssueID") : "";
  if (issueID !== "") {
    const filtered = [];
    for (const item of out) {
      let linked = item.IssueID === issueID;
      if (item.Shared && item.RunID !== "") {
        const [run, found] = this.repo.RunState(item.RunID);
        if (found) {
          linked = run.ExecutionContext.IssueID === issueID;
        }
      }
      if (linked) {
        filtered.push(item);
      }
    }
    out = filtered;
  }
  out.sort((a, b) => new Date(b.UpdatedAt || 0).getTime() - new Date(a.UpdatedAt || 0).getTime());
  c.JSON(200, decorateRunSessions(this.repo, out));
}

/**
 * 对候选会话列表按 ID 去重，并按共享/项目成员权限过滤出当前用户可见会话。
 * @param {AssistantSession[]} candidates 候选会话列表。
 * @param {number} userID 当前用户 ID。
 * @param {object} sharedIDs 跨用户共享会话 ID 集合。
 * @param {object} runProjects 运行 ID 到项目 ID 映射。
 * @param {object} allowedProjects 当前用户有权限的项目 ID 集合。
 * @returns {AssistantSession[]} 过滤后的可见会话列表。
 */
function visibleAssistantConversations(candidates, userID, sharedIDs, runProjects, allowedProjects) {
  const seen = {};
  const out = [];
  for (const item of candidates || []) {
    if (seen[item.ID]) {
      continue;
    }
    seen[item.ID] = true;
    if (item.Shared) {
      if (
        sharedIDs[item.ID] &&
        (item.ProjectID === "" || runProjects[item.RunID] !== item.ProjectID || !allowedProjects[item.ProjectID])
      ) {
        continue;
      }
    } else if (item.RunID !== "") {
      if (sharedIDs[RunAssistantSessionID(item.RunID)]) {
        continue;
      }
    } else if (item.UserID !== userID && !allowedProjects[item.ProjectID]) {
      continue;
    }
    out.push(item);
  }
  return out;
}

/**
 * 归档或取消归档指定会话（禁止个人归档共享 SOP 会话）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function archiveSession(c) {
  const { decode } = require("./gin_helpers.js"); // 尚未转写的同包文件，保留未来路径
  const [user, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  let ownerID;
  try {
    [ownerID] = this.conversationScope(c, c.Param("id"), "", "", user.ID);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  const [, isShared] = this.repo.SharedAssistantSession(c.Param("id"));
  if (isShared) {
    c.JSON(403, { error: "共享 SOP 会话不能个人归档" });
    return;
  }
  const body = { archived: null };
  if (!decode(c, body)) {
    return;
  }
  if (body.archived === null || body.archived === undefined) {
    c.JSON(400, { error: "请提供归档状态" });
    return;
  }
  try {
    this.repo.SetAssistantSessionArchived(ownerID, c.Param("id"), Boolean(body.archived));
  } catch (err) {
    c.JSON(404, { error: err.message });
    return;
  }
  c.JSON(200, { ok: true });
}

/**
 * 记录用户已查看指定会话的最新生成回复，消除各端未读红点/蓝点。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function markSessionRead(c) {
  const { decode } = require("./gin_helpers.js"); // 尚未转写的同包文件，保留未来路径
  const [current, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录后使用 AI 助手" });
    return;
  }
  const id = (c.Param("id") || "").trim();
  let ownerID;
  try {
    [ownerID] = this.conversationReadScope(c, id, current.ID);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  const body = { generationId: "" };
  if (!decode(c, body)) {
    return;
  }
  const generationID = (body.generationId || "").trim();
  if (generationID === "" || generationID.length > 64) {
    c.JSON(400, { error: "请提供回复 ID" });
    return;
  }
  try {
    const recorded = this.repo.MarkAssistantSessionRead(current.ID, ownerID, id, generationID);
    c.JSON(200, { ok: true, recorded });
  } catch (err) {
    if (err === ErrAssistantReplyNotFound) {
      c.JSON(404, { error: err.message });
      return;
    }
    c.JSON(500, { error: "记录已读失败" });
  }
}

/**
 * 判断某会话是否包含指定用户作为参与者（无显式参与者列表时按归属者判断）。
 * @param {AssistantSession} item 会话对象。
 * @param {number} userID 用户 ID。
 * @returns {boolean} 是否参与该会话。
 */
function assistantSessionIncludesUser(item, userID) {
  if (!item.Participants || item.Participants.length === 0) {
    return item.UserID === userID;
  }
  return item.Participants.some((p) => p.ID === userID);
}

/**
 * 处理单个会话的 GET / PUT / DELETE 请求。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function session(c) {
  const { decodeLimit } = require("./gin_helpers.js"); // 尚未转写的同包文件，保留未来路径
  const { assistantRequestBodyLimit } = require("./assistant.js");
  const { materializeWorkspaceImages } = require("./assistant_workbench.js"); // 尚未转写的同包文件，保留未来路径
  const { decorateRunSessionView } = require("./assistant_session_runs.js");
  const { assistantPromptTitleMatches } = require("./assistant_title.js"); // 尚未转写的同包文件，保留未来路径
  const { sharedReceiptUpdate } = require("./assistant_shared.js");

  const [current, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录后使用 AI 助手" });
    return;
  }
  const id = (c.Param("id") || "").trim();
  let ownerID;
  let shared = false;
  let readOnly = false;
  try {
    if (c.Request.Method === "GET") {
      [ownerID, shared, readOnly] = this.conversationReadScope(c, id, current.ID);
    } else {
      [ownerID, shared] = this.conversationScope(c, id, "", "", current.ID);
    }
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  switch (c.Request.Method) {
    case "GET": {
      let item;
      try {
        item = loadAssistantConversation(this.repo, ownerID, id);
      } catch (_) {
        c.JSON(404, { error: "对话不存在" });
        return;
      }
      if (!item.Shared && !readOnly) {
        const [job, hasJob] = this.readGeneration(ownerID, id);
        if (!hasJob || job.Status !== "running") {
          if (materializeWorkspaceImages(ownerID, item)) {
            try {
              saveAssistantConversation(this.repo, ownerID, item);
              item = loadAssistantConversation(this.repo, ownerID, id);
            } catch (_) {}
          }
        }
      }
      item.Executor = this.forkExecutor(c, item, current.ID);
      if (readOnly) {
        const [project] = this.repo.Project(item.ProjectID);
        c.JSON(200, new readOnlyConversation({ ...item, ReadOnly: true, ProjectName: project ? project.Name : "" }));
        return;
      }
      if (shared) {
        const [run, found] = this.repo.RunState(item.RunID);
        if (found) {
          item.IssueID = run.ExecutionContext.IssueID;
        }
      }
      c.JSON(200, decorateRunSessionView(this.repo, item));
      return;
    }
    case "PUT": {
      const [job, hasJob] = this.readGeneration(ownerID, id);
      if (hasJob && job.Status === "running") {
        c.JSON(409, { error: "生成期间不能改写会话" });
        return;
      }
      let existing = new AssistantSession();
      try {
        existing = loadAssistantConversation(this.repo, ownerID, id);
      } catch (_) {}
      const body = {};
      if (!decodeLimit(c, body, assistantRequestBodyLimit) || !requireAssistantApprovalUser(c, current.ID, body.approvalUserId)) {
        return;
      }
      const conv = new AssistantSession(body);
      conv.RuntimeMode = existing.Mode();
      conv.ExecutionTargetLocked = existing.ExecutionLocked();
      if (existing.ID !== "" && existing.ExecutionLocked()) {
        const ex = existing.Execution();
        if (conv.ExecutionTarget && (conv.ExecutionTarget.Pool !== ex.Pool || conv.ExecutionTarget.RunnerID !== ex.RunnerID)) {
          c.JSON(409, { error: ErrAssistantExecutionLocked.message });
          return;
        }
        conv.ExecutionTarget = existing.ExecutionTarget;
      } else {
        try {
          conv.ExecutionTarget = this.newExecutionTarget(current.ID, conv.ProjectID, draftExecutionTarget(existing, conv.ExecutionTarget));
        } catch (targetErr) {
          c.JSON(400, { error: targetErr.message });
          return;
        }
      }
      conv.Source = existing.Source;
      conv.TaskID = existing.TaskID;
      conv.WorkspaceRunID = existing.WorkspaceRunID;
      if (existing.ID !== "") {
        conv.SandboxProfileID = existing.SandboxProfileID;
      }
      if (existing.ID === "" && conv.SandboxProfileID !== "") {
        try {
          const profile = this.repo.ConversationSandbox(conv.ProjectID, conv.SandboxProfileID);
          conv.SandboxProfileID = profile.ID;
        } catch (err) {
          c.JSON(400, { error: err.message });
          return;
        }
      }
      conv.Effort = existing.Effort;
      if (body.effort !== undefined && body.effort !== null) {
        conv.Effort = String(body.effort);
      }
      if (existing.ID !== "" && conv.Title !== "" && conv.Title !== existing.Title) {
        if (existing.TitleGenerated && assistantPromptTitleMatches(existing, conv.Title)) {
          conv.Title = existing.Title;
          conv.TitleGenerated = true;
        } else {
          conv.TitleEdited = true;
        }
      }
      conv.ID = assistantRecordID(id);
      conv.Shared = existing.Shared;
      if (!existing.Shared && conv.ProjectID !== "") {
        if (!this.workbenchProjectAllowed(c, conv.ProjectID, current.ID)) {
          c.JSON(403, { error: "无权绑定此项目" });
          return;
        }
        if (existing.ProjectID !== "" && existing.ProjectID !== conv.ProjectID) {
          c.JSON(409, { error: "会话已绑定其他项目，请新建会话或创建分支" });
          return;
        }
      }
      if (shared) {
        try {
          sharedReceiptUpdate(existing, conv, current.ID, current.LoginName);
        } catch (err) {
          c.JSON(409, { error: err.message });
          return;
        }
        conv.RunID = existing.RunID;
        conv.ProjectID = existing.ProjectID;
        if (existing.Shared) {
          conv.Title = existing.Title;
        }
        conv.UpdatedAt = null;
      }
      conv.UpdatedAt = null;
      if (conv.Title === "") conv.Title = existing.Title;
      if (conv.ProjectID === "") conv.ProjectID = existing.ProjectID;
      if (conv.RunID === "") conv.RunID = existing.RunID;
      const oldExecutor = this.forkExecutor(c, existing, current.ID);
      if (conv.Executor === "") {
        conv.Executor = oldExecutor;
      }
      if (existing.ID !== "") {
        conv.IssueID = existing.IssueID;
      }
      try {
        this.validateSessionIssue(c, conv.ProjectID, conv.IssueID, current.ID);
      } catch (err) {
        c.JSON(403, { error: err.message });
        return;
      }
      for (let i = 0; i < conv.Messages.length; i++) {
        if (i < existing.Messages.length) {
          conv.Messages[i].AuthorID = existing.Messages[i].AuthorID;
          conv.Messages[i].AuthorName = existing.Messages[i].AuthorName;
        } else if (conv.Messages[i].Role === "user") {
          conv.Messages[i].AuthorID = current.ID;
          conv.Messages[i].AuthorName = current.LoginName;
        }
      }
      if (conv.Model === "") {
        conv.Model = existing.Model;
      }
      const model = assistantRequestModel(conv.Executor, conv.Model);
      const [engine, modelID] = assistantModelEngine(model);
      const [oldEngine, oldModelID] = assistantModelEngine(assistantRequestModel(oldExecutor, existing.Model));
      if (engine !== oldEngine || modelID !== oldModelID || conv.Effort !== existing.Effort) {
        let [editor] = this.repo.User(current.ID);
        if (engine === assistantEngineCodeBuddy) {
          [editor] = this.assistantChatUser(editor);
        }
        const loginRunner = this.assistantLoginRunner(current.ID, conv.ExecutionTarget, engine);
        try {
          this.resolveAssistantTurnModel(c.Request.Context(), editor, model, conv.Effort, loginRunner);
        } catch (err) {
          c.JSON(400, { error: err.message });
          return;
        }
      }
      try {
        if (shared) {
          this.repo.PutSharedAssistantReceipt(ownerID, conv, existing);
        } else {
          saveAssistantConversation(this.repo, ownerID, conv);
        }
      } catch (saveErr) {
        if (saveErr === ErrAssistantExecutionLocked || saveErr === ErrAssistantPersonalWorkspaceProject) {
          c.JSON(409, { error: saveErr.message });
          return;
        }
        c.JSON(500, { error: "保存对话失败" });
        return;
      }
      try {
        const stored = loadAssistantConversation(this.repo, ownerID, conv.ID);
        c.JSON(200, stored);
      } catch (_) {
        c.JSON(500, { error: "保存对话失败" });
      }
      return;
    }
    case "DELETE": {
      if (shared) {
        const [, project] = this.repo.ProjectAssistantSession(id);
        if (!project) {
          c.JSON(403, { error: "共享 SOP 会话随运行保留，不能个人删除" });
          return;
        }
      }
      const [job, hasJob] = this.readGeneration(ownerID, id);
      if (hasJob && job.Status === "running") {
        c.JSON(409, { error: "请先停止生成后删除会话" });
        return;
      }
      try {
        this.deleteConversation(ownerID, id);
      } catch (_) {
        c.JSON(404, { error: "对话不存在" });
        return;
      }
      c.JSON(200, { ok: true });
      return;
    }
    default:
      c.JSON(405, { error: "method not allowed" });
  }
}

/**
 * 返回助手本地会话数据的基础根目录。
 * @returns {string} 目录路径。
 */
function assistantSessionBase() {
  const override = (process.env.AGENTFLOW_ASSISTANT_SESSION_DIR || "").trim();
  if (override !== "") {
    return override;
  }
  let home = "";
  try {
    home = os.homedir();
  } catch (_) {}
  if (!home || home.trim() === "") {
    home = os.tmpdir();
  }
  return path.join(home, ".agentflow", "assistant");
}

/**
 * 返回指定用户的助手本地数据根目录。
 * @param {number} userID 用户 ID。
 * @returns {string} 目录路径。
 */
function assistantSessionRoot(userID) {
  return path.join(assistantSessionBase(), String(userID));
}

/**
 * 返回原生对话根目录集合的基础路径（支持通过 AGENTFLOW_CONVERSATION_DIR 覆盖以适配 Docker 挂载）。
 * @returns {string} 目录路径。
 */
function assistantConversationBase() {
  const override = (process.env.AGENTFLOW_CONVERSATION_DIR || "").trim();
  if (override !== "") {
    return override;
  }
  return assistantSessionBase();
}

/**
 * 返回单条个人对话的隔离 CLI 根目录（按 userID/sessionID 哈希）。
 * @param {number} userID 归属用户 ID。
 * @param {string} sessionID 会话 ID。
 * @returns {string} 目录路径。
 */
function assistantConversationRoot(userID, sessionID) {
  const sum = crypto.createHash("sha256").update(`${userID}/${sessionID}`, "utf8").digest("hex");
  return path.join(assistantConversationBase(), "conversations", sum);
}

/**
 * 返回用户级 CLI HOME 目录路径。
 * @param {number} userID 用户 ID。
 * @returns {string} HOME 目录路径。
 */
function assistantCLIHome(userID) {
  return path.join(assistantSessionRoot(userID), "home");
}

/**
 * 返回用户级 CLI 默认工作目录路径。
 * @param {number} userID 用户 ID。
 * @returns {string} 工作目录路径。
 */
function assistantCLIWorkspaceForUser(userID) {
  return path.join(assistantSessionRoot(userID), "ws");
}

/**
 * 确保用户级助手 CLI 所需的 home、tmp 与 ws 目录已创建。
 * @param {number} userID 用户 ID。
 * @returns {void} 无返回值；创建失败时抛出错误。
 */
function ensureAssistantSessionDirs(userID) {
  for (const dir of [assistantCLIHome(userID), path.join(assistantCLIHome(userID), "tmp"), assistantCLIWorkspaceForUser(userID)]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

/**
 * 生成基于纳秒时间戳 36 进制编码的新会话/生成 ID。
 * @returns {string} 形如 `af...` 的唯一 ID。
 */
function newAssistantSessionID() {
  const nano = BigInt(Date.now()) * 1000000n + (process.hrtime.bigint() % 1000000n);
  return "af" + nano.toString(36);
}

/**
 * 提取并校验单段会话记录 ID（防止路径穿越）。
 * @param {string} id 原始 ID。
 * @returns {string} 安全 ID；非法时返回空字符串。
 */
function assistantRecordID(id) {
  const base = path.basename((id || "").trim());
  if (base === "" || base === "." || base === "..") {
    return "";
  }
  return base;
}

/**
 * 保存个人会话，必要时自动补全 ID 与截断后的默认标题。
 * @param {object|null} st 仓储 Store。
 * @param {number} userID 归属用户 ID。
 * @param {AssistantSession} conv 会话对象。
 * @returns {void} 无返回值；保存失败时抛出错误。
 */
function saveAssistantConversation(st, userID, conv) {
  if (!st) {
    throw new Error("invalid store");
  }
  if (!conv.ID) {
    conv.ID = newAssistantSessionID();
  }
  if (!(conv.Title || "").trim()) {
    for (const m of conv.Messages || []) {
      if (m.Role === "user" && (m.Content || "").trim() !== "") {
        conv.Title = m.Content.trim();
        break;
      }
    }
    if (!conv.Title) {
      conv.Title = "新对话";
    }
  }
  const runes = [...conv.Title];
  if (runes.length > 36) {
    conv.Title = runes.slice(0, 36).join("") + "…";
  }
  st.PutAssistantSession(userID, conv);
}

/**
 * 读取指定用户的单条会话记录。
 * @param {object|null} st 仓储 Store。
 * @param {number} userID 归属用户 ID。
 * @param {string} id 会话 ID。
 * @returns {AssistantSession} 会话对象；不存在时抛出错误。
 */
function loadAssistantConversation(st, userID, id) {
  if (!st) {
    throw new Error("conversation not found");
  }
  const [item, ok] = st.AssistantSession(userID, id);
  if (!ok) {
    throw new Error("conversation not found");
  }
  return item;
}

/**
 * 列出指定用户的全部个人会话。
 * @param {object|null} st 仓储 Store。
 * @param {number} userID 归属用户 ID。
 * @returns {AssistantSession[]} 会话列表；仓储无效时抛出错误。
 */
function listAssistantConversations(st, userID) {
  if (!st) {
    throw new Error("invalid store");
  }
  return st.ListAssistantSessions(userID);
}

/**
 * 删除指定会话记录并清理其本地 CLI 会话目录与共享缓存根目录。
 * @param {object|null} st 仓储 Store。
 * @param {number} userID 归属用户 ID。
 * @param {string} id 会话 ID。
 * @returns {void} 无返回值；不存在时抛出错误。
 */
function deleteAssistantConversation(st, userID, id) {
  id = assistantRecordID(id);
  if (!st || id === "") {
    throw new Error("conversation not found");
  }
  let deleteErr = null;
  try {
    st.DeleteAssistantSession(userID, id);
  } catch (err) {
    deleteErr = err;
  }
  deleteAssistantCLISession(userID, id);
  if (deleteErr !== null) {
    throw new Error("conversation not found");
  }
  try {
    fs.rmSync(assistantSharedSessionRoot(id), { recursive: true, force: true });
  } catch (_) {}
}

/**
 * 清理指定用户和会话 ID 对应的本地原生对话目录及旧版 `.codebuddy` 残留文件。
 * @param {number} userID 用户 ID。
 * @param {string} id 会话 ID。
 * @returns {void} 无返回值。
 */
function deleteAssistantCLISession(userID, id) {
  if (id === "" || id === "." || id === "..") {
    return;
  }
  try {
    fs.rmSync(assistantConversationRoot(userID, id), { recursive: true, force: true });
  } catch (_) {}
  for (const root of [
    path.join(assistantCLIHome(userID), ".codebuddy", "projects"),
    path.join(assistantCLIHome(userID), ".codebuddy", "sessions"),
  ]) {
    const walk = (dir) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (_) {
        return;
      }
      for (const d of entries) {
        const fullPath = path.join(dir, d.name);
        if (d.isSymbolicLink()) {
          continue;
        }
        if (assistantCLISessionName(d.name, id)) {
          try {
            fs.rmSync(fullPath, { recursive: true, force: true });
          } catch (_) {}
          continue;
        }
        if (d.isDirectory()) {
          walk(fullPath);
        }
      }
    };
    walk(root);
  }
}

/**
 * 判断文件或目录名是否与目标会话 ID 精确匹配或以其为前缀加点号。
 * @param {string} name 文件/目录名。
 * @param {string} id 会话 ID。
 * @returns {boolean} 是否匹配。
 */
function assistantCLISessionName(name, id) {
  return name === id || name.startsWith(id + ".");
}

/**
 * 将会话列表与读写删处理器挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantSessionMethods(HandlersClass) {
  HandlersClass.prototype.listSessions = listSessions;
  HandlersClass.prototype.archiveSession = archiveSession;
  HandlersClass.prototype.markSessionRead = markSessionRead;
  HandlersClass.prototype.session = session;
}

module.exports = {
  assistantConversation,
  readOnlyConversation,
  visibleAssistantConversations,
  assistantSessionIncludesUser,
  assistantSessionBase,
  assistantSessionRoot,
  assistantConversationBase,
  assistantConversationRoot,
  assistantCLIHome,
  assistantCLIWorkspaceForUser,
  ensureAssistantSessionDirs,
  newAssistantSessionID,
  assistantRecordID,
  saveAssistantConversation,
  loadAssistantConversation,
  listAssistantConversations,
  deleteAssistantConversation,
  deleteAssistantCLISession,
  assistantCLISessionName,
  attachAssistantSessionMethods,
};
