"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_workbench.go
 * 职责边界：处理工作台上下文组装、项目权限校验、@引用检索与分页、工作台附件上传/下载/删除、
 *           生成图片与 PPTX 幻灯片自动导入，以及普通对话自动关联主需求与工作区上下文说明。
 */

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { AssistantAttachment, AssistantReference, AssistantSourceScheduled } = require("../domain/assistant.js");
const { AnalyticsFilter } = require("../domain/analytics.js");
const { RunProjectID } = require("../domain/catalog.js");
const { SkillName } = require("../runtime/skill_tree.js");
const { assistantHandlers } = require("./assistant.js");
const { assistantStorageOwner, assistantSessionRoot, assistantCLIWorkspaceForUser } = require("./assistant_sessions.js");
const { truncateRunes } = require("./assistant_prompt.js");
const { normalizeAssistantApprovalMode } = require("./assistant_approval.js");
const { delegationContext, assistantInstructionsContext } = require("./assistant_delegation.js");
const { pageElementReference, pageElementContext } = require("./assistant_page_element.js");
const { roleAgentIDs, roleSubagentName } = require("./assistant_subagents.js");
const { beijingTimestamps } = require("./assistant_time.js");
const { borrowedSOPNotice } = require("./assistant_workspace_sop_notice.js");
const { conversationMayBind, ownWorkspaceRunIDs, turnIssues, lastMessageReferences, issueSOPRun } = require("./conversation_sop.js"); // 尚未转写

const workbenchAttachmentLimit = 10 << 20;
const workbenchAttachmentCount = 8;

/**
 * 工作台附件存储记录（在领域附件元数据基础上附加所属项目 ID）。
 */
class workbenchAttachmentRecord extends AssistantAttachment {
  /**
   * 构造附件存储记录。
   * @param {object} [init={}] - 初始化字段。
   */
  constructor(init = {}) {
    const base = init.AssistantAttachment || init;
    super(base);
    this.ProjectID = init.ProjectID ?? init.projectId ?? "";
  }
}

/**
 * 校验用户是否有权在工作台访问指定项目；空项目 ID（个人对话）恒放行。
 * @param {object} c - Gin 请求上下文。
 * @param {string} projectID - 项目 ID。
 * @param {number} userID - 用户 ID。
 * @returns {boolean} 是否允许访问。
 */
function workbenchProjectAllowed(c, projectID, userID) {
  if (projectID === "") {
    return true;
  }
  const [p, ok] = this.repo.Project(projectID);
  if (!ok) {
    return false;
  }
  return workbenchProjectAllowsUser(p, userID, this.isPlatformAdmin(c.Request));
}

/**
 * 判断项目是否允许指定用户访问（平台管理员、项目 Owner、开放旧项目或显式成员）。
 * @param {object} p - 项目对象（domain.Project）。
 * @param {number} userID - 用户 ID。
 * @param {boolean} platformAdmin - 是否平台管理员。
 * @returns {boolean} 是否允许。
 */
function workbenchProjectAllowsUser(p, userID, platformAdmin) {
  if (platformAdmin || p.OwnerID === userID || (p.OwnerID === 0 && (p.Members || []).length === 0)) {
    return true;
  }
  for (const m of p.Members || []) {
    if (m.UserID === userID) {
      return true;
    }
  }
  return false;
}

/**
 * 按项目范围解析单条工作台引用对象并返回规范化引用及截断后的 JSON 文本。
 * @param {object} ref - 引用对象（domain.AssistantReference）。
 * @param {string} project - 目标项目 ID。
 * @returns {[object, string]} 返回 [规范化引用, 截断后的 JSON 数据文本]。
 */
function workbenchReference(ref, project) {
  const allowed = (id, shared) => project !== "" && (id === project || shared);
  let data = null;
  const canonical = new AssistantReference(ref);
  switch (canonical.Type) {
    case "issue": {
      const [v, ok] = this.repo.Issue(canonical.ID);
      if (!ok || v.ProjectID !== project || project === "") {
        break;
      }
      canonical.Name = v.Title;
      data = {
        id: v.ID,
        title: v.Title,
        description: v.Description,
        status: v.Status,
        projectId: v.ProjectID,
        repositoryId: v.RepositoryID,
        repositoryIds: v.RepositoryIDs,
      };
      break;
    }
    case "sop": {
      const [v, ok] = this.repo.Workflow(canonical.ID);
      if (!ok || !((v.Generic && project !== "") || allowed(v.ProjectID, v.Shared))) {
        break;
      }
      canonical.Name = v.Name;
      data = { id: v.ID, name: v.Name, status: v.Status, nodes: v.Nodes, edges: v.Edges };
      break;
    }
    case "agent": {
      const [v, ok] = this.repo.Agent(canonical.ID);
      if (!ok || !allowed(v.ProjectID, v.Shared)) {
        break;
      }
      canonical.Name = v.Name;
      data = { id: v.ID, name: v.Name, description: v.Description, prompt: v.Prompt };
      break;
    }
    case "skill": {
      const [v, ok] = this.repo.Skill(canonical.ID);
      if (!ok || !allowed(v.ProjectID, v.Shared)) {
        break;
      }
      canonical.Name = v.Name;
      data = { id: v.ID, name: v.Name, description: v.Description, skill: SkillName(v.ID) };
      break;
    }
    case "repository": {
      const [v, ok] = this.repo.Repository(canonical.ID);
      if (!ok || v.ProjectID !== project || project === "") {
        break;
      }
      canonical.Name = v.Name;
      data = { id: v.ID, name: v.Name, projectId: v.ProjectID };
      break;
    }
    case "run": {
      const [v, ok] = this.repo.RunState(canonical.ID);
      if (!ok || v.ExecutionContext.ProjectID !== project || project === "") {
        break;
      }
      canonical.Name = v.WorkflowSnapshot.Name + " · " + v.ID;
      const nodes = [];
      for (const [id, n] of Object.entries(v.Nodes || {})) {
        if (n == null) {
          continue;
        }
        nodes.push({
          id,
          agentId: runNodeAgentID(v, id),
          status: n.Status,
          attempt: n.Attempt,
          reworkCount: n.ReworkCount,
          output: truncateRunes(n.Output, 4000),
          error: truncateRunes(n.Error, 2000),
        });
      }
      data = {
        id: v.ID,
        status: v.Status,
        input: v.Input,
        nodes,
        pauseRequested: v.PauseRequested,
        cancelRequested: v.CancelRequested,
      };
      break;
    }
    default:
      break;
  }
  if (data == null) {
    throw new Error(`引用对象不存在或不属于当前项目：${canonical.Type}/${canonical.ID}`);
  }
  const raw = JSON.stringify(data);
  return [canonical, truncateRunes(raw, 18000)];
}

/**
 * 基于服务端存储对象校验用户对引用对象的访问权限与项目边界，并解析其上下文数据。
 * @param {object} c - Gin 请求上下文。
 * @param {number} userID - 用户 ID。
 * @param {object} ref - 引用对象。
 * @param {string} currentProject - 当前会话所属项目 ID。
 * @returns {[object, string]} 返回 [规范化引用, 序列化数据文本]。
 */
function accessibleWorkbenchReference(c, userID, ref, currentProject) {
  let project = currentProject;
  let shared = false;
  switch (ref.Type) {
    case "issue": {
      const [v, ok] = this.repo.Issue(ref.ID);
      if (ok) {
        project = v.ProjectID;
      }
      break;
    }
    case "run": {
      const [v, ok] = this.repo.RunState(ref.ID);
      if (ok) {
        project = v.ExecutionContext.ProjectID;
      }
      break;
    }
    case "repository": {
      const [v, ok] = this.repo.Repository(ref.ID);
      if (ok) {
        project = v.ProjectID;
      }
      break;
    }
    case "agent": {
      const [v, ok] = this.repo.Agent(ref.ID);
      if (ok) {
        project = v.ProjectID;
        shared = v.Shared;
      }
      break;
    }
    case "skill": {
      const [v, ok] = this.repo.Skill(ref.ID);
      if (ok) {
        project = v.ProjectID;
        shared = v.Shared;
      }
      break;
    }
    case "sop": {
      const [v, ok] = this.repo.Workflow(ref.ID);
      if (ok) {
        project = v.ProjectID;
        shared = v.Shared || v.Generic;
      }
      break;
    }
    default:
      break;
  }
  if (!shared && !this.workbenchProjectAllowed(c, project, userID)) {
    throw new Error("无权访问引用对象");
  }
  if (currentProject !== "" && !shared && project !== currentProject) {
    throw errForeignReference;
  }
  let resolveProject = project;
  if (shared) {
    resolveProject = currentProject;
    if (resolveProject === "") {
      resolveProject = project;
    }
    if (resolveProject === "") {
      resolveProject = "shared";
    }
  }
  const [canonical, data] = this.workbenchReference(ref, resolveProject);
  canonical.ProjectID = project;
  canonical.ProjectName = "";
  const [p, ok] = this.repo.Project(project);
  if (ok) {
    canonical.ProjectName = p.Name;
  }
  return [canonical, data];
}

const errForeignReference = new Error("只能引用当前项目的需求、角色、技能、SOP、仓库和运行；其他项目的对象请到对应项目的对话里引用");
const errNotProjectMember = new Error("你还不是这个项目的成员，不能在项目里对话。可以把项目切换为「个人对话」直接聊，或请项目 Owner 把你加入项目");

/**
 * 校验用户是否有权在当前项目及会话中发起本轮对话。
 * @param {object} c - Gin 请求上下文。
 * @param {object} req - 助手请求对象（assistantRequest）。
 * @param {number} userID - 用户 ID。
 * @returns {void} 无返回值；无权限或会话跨项目时抛出错误。
 */
function authorizeWorkbenchTurn(c, req, userID) {
  if (!this.workbenchProjectAllowed(c, req.ProjectID, userID)) {
    throw errNotProjectMember;
  }
  if (req.SessionID !== "") {
    const [old, ok] = this.repo.AssistantSession(assistantStorageOwner(this.repo, req.SessionID, userID), req.SessionID);
    if (ok && old.ProjectID !== req.ProjectID) {
      throw new Error("会话属于其他项目，请新建会话");
    }
  }
}

/**
 * 鉴权并组装工作台本轮对话所需的全部上下文。
 * @param {object} c - Gin 请求上下文。
 * @param {object} req - 助手请求对象。
 * @param {object} user - 当前用户（domain.User）。
 * @returns {void} 无返回值。
 */
function prepareWorkbenchContext(c, req, user) {
  this.authorizeWorkbenchTurn(c, req, user.ID);
  this.buildWorkbenchContext(c, req, user);
}

/**
 * 校验引用与附件、解析角色/技能子 Agent 与主需求/工作区状态，生成本轮注入模型的上下文文本。
 * @param {object} c - Gin 请求上下文。
 * @param {object} req - 助手请求对象。
 * @param {object} user - 当前用户。
 * @returns {void} 无返回值。
 */
function buildWorkbenchContext(c, req, user) {
  if (req.sopDesigner()) {
    this.prepareSOPDesignerContext(c, req, user);
    return;
  }
  this.validateScheduledAssets(c.Request.Context(), req.ProjectID);
  const historicalAttachments = {};
  const [oldSession, hasOld] = this.repo.AssistantSession(assistantStorageOwner(this.repo, req.SessionID, user.ID), req.SessionID);
  if (hasOld && !oldSession.Shared && oldSession.ProjectID === req.ProjectID) {
    for (const message of oldSession.Messages || []) {
      for (const attachment of message.Attachments || []) {
        historicalAttachments[attachment.ID] = true;
      }
    }
  }
  req.attachmentIDs = {};
  req.attachmentOwners = {};
  if ((req.Messages || []).length > 200) {
    throw new Error("会话过长，请开启新会话");
  }
  let context = "";
  const [s, hasS] = this.repo.AssistantSession(assistantStorageOwner(this.repo, req.SessionID, user.ID), req.SessionID);
  if (hasS && s.IssueID !== "" && req.RunID === "") {
    this.validateSessionIssue(c, req.ProjectID, s.IssueID, user.ID);
    let data;
    try {
      [, data] = this.workbenchReference(new AssistantReference({ Type: "issue", ID: s.IssueID }), req.ProjectID);
    } catch (err) {
      throw new Error(`关联需求不可用，请更换或解除关联：${err.message || err}`);
    }
    context += "当前会话关联的主需求（每轮从平台读取的最新数据）：" + data + "\n这是持续的需求上下文；其他 @需求只供本条消息参考。关联不会自动创建或派发运行，也不会改变会话可见范围。\n";
  }
  context += "当前任务以 runId 为准；普通会话引用只提供上下文。@角色表示让该角色作为子 Agent 来做这件事。\n";
  const [branch, hasBranch] = this.repo.AssistantSession(assistantStorageOwner(this.repo, req.SessionID, user.ID), req.SessionID);
  if (hasBranch && branch.ParentSessionID !== "") {
    context += "这是编辑消息后的讨论分支。原会话后续执行过的文件修改和平台变更不会回退，可能已经存在；写入前先读取真实状态，避免重复导入、创建或派发。历史 inherited 草稿仅供参考，不可认为它们在当前分支重新执行。\n";
  }
  if (req.RunID !== "") {
    const [, text] = this.workbenchReference(new AssistantReference({ Type: "run", ID: req.RunID }), req.ProjectID);
    const [r] = this.repo.RunState(req.RunID);
    if (!this.projectWriterAllowed(c, RunProjectID(r, ""), user.ID)) {
      throw new Error("只读成员不能在任务会话中执行 Agent 或修改工作区");
    }
    context += "当前 SOP 运行：" + text + "\nSOP 推进沿用既有暂停、审批、拒绝和重试接口。工作区工具用于停止后的修改与验证。\n";
  }
  const mentioned = [];
  const mentionedSkills = [];
  const addSkill = (skill) => {
    for (const known of req.skills || []) {
      if (known.ID === skill.ID) {
        return;
      }
    }
    req.skills.push(skill);
  };
  const addRole = (role) => {
    for (const known of req.roles || []) {
      if (known.Role.ID === role.ID) {
        return;
      }
    }
    req.roles.push(this.resolveRoleSubagent(role, req.ProjectID, user.ID));
  };
  if (req.ProjectID !== "") {
    for (const role of this.repo.Agents() || []) {
      if (role.ProjectID === req.ProjectID) {
        addRole(role);
      }
    }
  }
  for (let i = 0; i < req.Messages.length; i++) {
    const m = req.Messages[i];
    if ((m.References || []).length > 12 || (m.Attachments || []).length > workbenchAttachmentCount) {
      throw new Error("单条消息最多引用 12 个对象、附加 8 个文件");
    }
    for (let j = 0; j < (m.References || []).length; j++) {
      const ref = m.References[j];
      if (i !== req.Messages.length - 1) {
        if (ref.Type === "agent") {
          const [role, ok] = this.repo.Agent(ref.ID);
          if (ok && req.ProjectID !== "" && (role.ProjectID === req.ProjectID || role.Shared)) {
            addRole(role);
          }
        }
        if (ref.Type === "skill") {
          const [skill, ok] = this.repo.Skill(ref.ID);
          if (ok && (req.ProjectID === "" || skill.ProjectID === req.ProjectID || skill.Shared)) {
            addSkill(skill);
          }
        }
        continue;
      }
      if (ref.Type === pageElementReference) {
        const [canonical, text] = pageElementContext(ref);
        m.References[j] = canonical;
        context += "引用（数据）：" + text + "\n";
        continue;
      }
      if (req.RunID !== "") {
        const [r, ok] = this.repo.RunState(req.RunID);
        if (!ok || !this.taskReferenceAllowed(r, ref.Type, ref.ID)) {
          throw new Error("只能引用当前任务的角色、需求、SOP 和仓库");
        }
      }
      const [canonical, text] = this.accessibleWorkbenchReference(c, user.ID, ref, req.ProjectID);
      m.References[j] = canonical;
      context += "引用（数据）：" + text + "\n";
      if (ref.Type === "agent") {
        const [role, ok] = this.repo.Agent(ref.ID);
        if (ok) {
          addRole(role);
          mentioned.push(role);
        }
      }
      if (ref.Type === "skill") {
        const [skill, ok] = this.repo.Skill(ref.ID);
        if (ok) {
          addSkill(skill);
          mentionedSkills.push(skill);
        }
      }
    }
    for (let j = 0; j < (m.Attachments || []).length; j++) {
      const a = m.Attachments[j];
      let attachmentOwner = user.ID;
      const [stored, ok] = this.repo.AssistantSession(assistantStorageOwner(this.repo, req.SessionID, user.ID), req.SessionID);
      if (ok && i < (stored.Messages || []).length) {
        attachmentOwner = stored.Messages[i].AuthorID;
        if (attachmentOwner === 0) {
          attachmentOwner = stored.UserID;
        }
      }
      let record;
      try {
        [record] = loadWorkbenchAttachment(attachmentOwner, a.ID);
      } catch (_) {
        throw new Error("附件不存在或不属于当前用户和项目");
      }
      if (record.ProjectID !== req.ProjectID && !(record.ProjectID === "" && historicalAttachments[a.ID])) {
        throw new Error("附件不存在或不属于当前用户和项目");
      }
      m.Attachments[j] = new AssistantAttachment(record);
      req.attachmentIDs[a.ID] = true;
      req.attachmentOwners[a.ID] = attachmentOwner;
    }
  }
  const prefs = this.repo.AssistantPreferences(user.ID);
  if ((req.roles || []).length > 0) {
    context += "本项目的角色已作为子 Agent 提供（Agent 工具的 subagent_type=role-<角色ID>），各自带着角色的 prompt、规则和技能。";
    if (!prefs.ProactiveRoles) {
      context += "任务明显属于某个角色的职责、或需要它的规则和技能时，可以自行派给它；简单问题自己处理。";
    }
    context += "子 Agent 看不到本对话，派发的 prompt 要写清背景、要做什么、工作区里相关的仓库和文件路径。同一角色在本对话里已经派过（前几轮，或本轮早先 Agent 结果里的 Agent ID），默认传 resume=<agent ID> 复用那个子 Agent，让它带着之前的上下文继续；只有用户要求新开、新任务与它之前做的事无关、或要与它并行时才不传 resume。resume 失败时直接新开。\n";
  }
  let hasSOP = false;
  for (const wf of this.repo.Workflows() || []) {
    if (req.ProjectID !== "" && wf.ProjectID === req.ProjectID) {
      hasSOP = true;
      break;
    }
  }
  context += delegationContext(req, prefs, normalizeAssistantApprovalMode(req.ApprovalMode), hasSOP);
  context += assistantInstructionsContext(prefs);
  if ((req.roles || []).length > 0) {
    const [stored, ok] = this.repo.AssistantSession(assistantStorageOwner(this.repo, req.SessionID, user.ID), req.SessionID);
    if (ok) {
      const ids = roleAgentIDs(stored.Messages);
      let reuse = "";
      for (const role of req.roles) {
        const name = roleSubagentName(role.Role.ID);
        if (ids[name]) {
          reuse += `「${role.Role.Name}」subagent_type=${name} → agent ID ${ids[name]}；`;
        }
      }
      if (reuse.length > 0) {
        context += "这些角色在本对话里已有子 Agent：" + reuse + "再派给这些角色时按上面的规则默认传 resume 复用。\n";
      }
    }
  }
  if (mentioned.length > 0) {
    let dispatch = "";
    for (const role of mentioned) {
      dispatch += `「${role.Name}」→ subagent_type=${roleSubagentName(role.ID)}；`;
    }
    context += "用户本轮 @ 了角色：" + dispatch + "用 Agent 工具把用户要做的事派发给对应子 Agent 执行，prompt 写清任务、仓库/工作区和期望产物；多个角色互不依赖时可并行派发。子 Agent 返回后，由你核对结果并向用户汇报。\n";
  }
  if (mentionedSkills.length > 0) {
    let use = "";
    for (const skill of mentionedSkills) {
      use += `「${skill.Name}」→ skill=${SkillName(skill.ID)}；`;
    }
    context += "用户本轮 @ 了技能：" + use + "用 Skill 工具按名称调用并照它的说明完成用户要做的事；如果把这件事派给子 Agent，在派发的 prompt 里写明要用这个技能。\n";
  }
  if (req.RunID === "") {
    const linkNote = this.linkMentionedIssue(req, user);
    if (linkNote !== "") {
      context += linkNote + "\n";
    }
    const wsNote = this.workspaceTurnContext(req, user);
    if (wsNote !== "") {
      context += wsNote + "\n";
    }
  }
  if (req.RunID !== "") {
    context += "你是 Main Bot。先核对当前任务运行状态；SOP 执行中只读查看，停止后才能接管工作区。需要编程时先调用 workbench_workspace_open；handoff=true 时只回复一句「好的。」并结束本阶段，不向用户解释交接等内部机制，让平台自动续接 CLI，handoff=false 时先用 runs_pause 或 runs_cancel 停下 SOP，之后使用原生文件、补丁和命令工具修改并验证。工作区不可用时如实说明，不要假装修改成功。\n";
    context += "当前任务有一个真实 Chromium（Agent 浏览器），用户在任务面板实时看到并可接管，阶段 Agent 也用同一个浏览器：workbench_browser_navigate 打开网页，workbench_browser_snapshot 读取页面文本和带 ref 的可交互元素，workbench_browser_click/type/press 操作，workbench_browser_screenshot 查看画面，workbench_browser_tabs 管理标签页。用户让你打开或操作网页时直接使用它们，不要声称没有浏览器，也不要用 curl 抓取代替；页面被用户改动时以最新快照为准。\n";
  }
  req.contextText = beijingTimestamps(context);
}

/**
 * HTTP 处理函数：返回当前项目或全局范围内可 @ 引用的对象列表（支持关键字过滤、类型过滤与分页）。
 * @param {object} c - Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function workbenchReferences(c) {
  const [u, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  const project = String(c.Query("projectId") || "").trim();
  if (!this.workbenchProjectAllowed(c, project, u.ID)) {
    c.JSON(403, { error: "无权访问该项目" });
    return;
  }
  const out = [];
  let task = null;
  const runID = String(c.Query("runId") || "").trim();
  if (runID !== "") {
    const [r, exists] = this.repo.RunState(runID);
    if (!exists || r.IsPersonalWorkspace() || r.ExecutionContext.ProjectID !== project || !this.workbenchProjectAllowed(c, r.ExecutionContext.ProjectID, u.ID)) {
      c.JSON(403, { error: "无权访问任务" });
      return;
    }
    task = r;
  }
  const globalScope = c.Query("scope") === "all";
  const q = String(c.Query("q") || "").trim().toLowerCase();
  const kindFilter = c.Query("type");
  const allowedProjects = {};
  const projectNames = {};
  for (const p of this.repo.Projects() || []) {
    allowedProjects[p.ID] = this.workbenchProjectAllowed(c, p.ID, u.ID);
    projectNames[p.ID] = p.Name;
  }
  const add = (kind, id, name, objectProject, shared) => {
    if (task != null && !this.taskReferenceAllowed(task, kind, id)) {
      return;
    }
    if (kindFilter !== "" && kind !== kindFilter) {
      return;
    }
    if (globalScope) {
      if (!shared && !allowedProjects[objectProject]) {
        return;
      }
    } else if (project === "" || (objectProject !== project && !shared)) {
      return;
    }
    if (q !== "" && !(name + " " + id + " " + (projectNames[objectProject] || "")).toLowerCase().includes(q)) {
      return;
    }
    out.push(new AssistantReference({
      Type: kind,
      ID: id,
      Name: name,
      ProjectID: objectProject,
      ProjectName: projectNames[objectProject] || "",
    }));
  };
  for (const v of this.repo.Agents() || []) {
    add("agent", v.ID, v.Name, v.ProjectID, v.Shared);
  }
  for (const v of this.repo.Workflows() || []) {
    add("sop", v.ID, v.Name, v.ProjectID, v.Shared || v.Generic);
  }
  for (const v of this.repo.Skills() || []) {
    add("skill", v.ID, v.Name, v.ProjectID, v.Shared);
  }
  for (const v of this.repo.Issues() || []) {
    add("issue", v.ID, v.Title, v.ProjectID, false);
  }
  const filter = new AnalyticsFilter();
  if (!globalScope) {
    filter.ProjectID = project;
  }
  let runs;
  try {
    runs = this.repo.RunSummariesFor(filter, "");
  } catch (_) {
    c.JSON(500, { error: "读取运行失败" });
    return;
  }
  for (const v of runs || []) {
    add("run", v.ID, v.WorkflowSnapshot.Name + " · " + v.ID, v.ExecutionContext.ProjectID, false);
  }
  for (const v of this.repo.Repositories() || []) {
    add("repository", v.ID, v.Name, v.ProjectID, false);
  }
  sortAssistantReferences(out);
  if (globalScope) {
    const offset = parseInt(c.Query("offset"), 10) || 0;
    const [items, next] = pageAssistantReferences(out, offset, workbenchReferencePageSize);
    c.JSON(200, { items, nextOffset: next });
    return;
  }
  c.JSON(200, out);
}

const workbenchReferencePageSize = 30;

/**
 * 按名称、类型、ID 字典序对引用列表原地排序。
 * @param {Array<object>} refs - 引用对象数组。
 * @returns {void} 无返回值。
 */
function sortAssistantReferences(refs) {
  refs.sort((a, b) => {
    if (a.Name !== b.Name) {
      return a.Name < b.Name ? -1 : 1;
    }
    if (a.Type !== b.Type) {
      return a.Type < b.Type ? -1 : 1;
    }
    if (a.ID !== b.ID) {
      return a.ID < b.ID ? -1 : 1;
    }
    return 0;
  });
}

/**
 * 对引用列表进行切片分页，并返回下一页起始偏移（末页返回 0）。
 * @param {Array<object>} refs - 引用列表。
 * @param {number} offset - 起始偏移量。
 * @param {number} size - 每页条数。
 * @returns {[Array<object>, number]} 返回 [当前页列表, 下一页偏移量]。
 */
function pageAssistantReferences(refs, offset, size) {
  const clamped = Math.max(0, Math.min(offset, refs.length));
  const end = Math.min(clamped + size, refs.length);
  const next = end < refs.length ? end : 0;
  return [refs.slice(clamped, end), next];
}

/**
 * 返回指定用户的工作台附件存储目录路径。
 * @param {number} userID - 用户 ID。
 * @returns {string} 附件目录绝对路径。
 */
function workbenchAttachmentDir(userID) {
  return path.join(assistantSessionRoot(userID), "attachments");
}

const localMediaPath = /(?:^|[\s`（(:：])(\/[^\s`）)]+\.(?:png|jpe?g|gif|webp))/g;

/**
 * 清理消息文本中泄露的本地图片路径与孤立路径标签行。
 * @param {string} message - 原始消息文本。
 * @returns {string} 清理后的文本。
 */
function stripLocalMediaPaths(message) {
  let cleaned = String(message || "").replace(/!\[[^\]]*\]\((?:\/|file:\/\/)[^)]*\)/g, "");
  cleaned = cleaned.replace(localMediaPath, "");
  const lines = [];
  for (const line of cleaned.split("\n")) {
    const plain = line.trim().replace(/^[`：: \t*]+|[`：: \t*]+$/g, "");
    if (plain === "文件位置" || plain === "图片位置" || plain === "路径" || plain === "文件路径") {
      continue;
    }
    lines.push(line.replace(/[ \t]+$/, ""));
  }
  return lines.join("\n").trim();
}

/**
 * 将二进制附件内容与元数据写入指定用户的附件目录。
 * @param {number} userID - 附件所有者用户 ID。
 * @param {string} name - 文件名。
 * @param {string} mimeType - MIME 类型。
 * @param {Buffer} data - 文件二进制内容。
 * @param {...string} projectIDs - 可选所属项目 ID。
 * @returns {object} 保存后的领域附件对象（domain.AssistantAttachment）。
 */
function saveWorkbenchImage(userID, name, mimeType, data, ...projectIDs) {
  const id = crypto.randomBytes(16).toString("hex");
  if (name.length > 240) {
    name = name.slice(0, 240);
  }
  const attachment = new AssistantAttachment({ ID: id, Name: name, MimeType: mimeType, Size: data.length });
  const record = new workbenchAttachmentRecord({
    AssistantAttachment: attachment,
    ProjectID: projectIDs.length > 0 ? projectIDs[0] : "",
  });
  const dir = workbenchAttachmentDir(userID);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const binPath = path.join(dir, id + ".bin");
  fs.writeFileSync(binPath, data, { mode: 0o600 });
  try {
    fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify(record), { mode: 0o600 });
  } catch (err) {
    try {
      fs.unlinkSync(binPath);
    } catch (_) {
      // 忽略清理失败
    }
    throw err;
  }
  return attachment;
}

/**
 * 将主助手本轮交付给用户的文件批量保存为附件。
 * @param {number} owner - 媒体所有者用户 ID。
 * @param {Array<object>} files - 交付文件列表（agentReplyFile）。
 * @param {string} projectID - 所属项目 ID。
 * @returns {Array<object>} 成功保存的附件列表。
 */
function saveAgentReplyFiles(owner, files, projectID) {
  const out = [];
  for (const f of files || []) {
    try {
      const item = saveWorkbenchImage(owner, f.Name, f.MimeType, f.Data, projectID);
      out.push(item);
    } catch (err) {
      console.log(`assistant reply file ${f.Name}: ${err}`);
    }
  }
  return out;
}

/**
 * 扫描用户默认 CLI 工作区中指定时间窗口内新生成的图片并导入为附件。
 * @param {number} userID - 用户 ID。
 * @param {Date|null} since - 起始时间。
 * @param {Date|null} until - 截止时间。
 * @param {...string} projectIDs - 可选项目 ID。
 * @returns {Array<object>} 导入的图片附件列表。
 */
function workspaceImages(userID, since, until, ...projectIDs) {
  return workspaceImagesIn(assistantCLIWorkspaceForUser(userID), userID, since, until, ...projectIDs);
}

/**
 * 扫描指定 CLI 工作区的 generated-images 目录，将时间窗口内的合法图片导入到所有者附件库。
 * @param {string} workspace - CLI 工作区目录。
 * @param {number} owner - 附件所有者用户 ID。
 * @param {Date|null} since - 起始时间。
 * @param {Date|null} until - 截止时间。
 * @param {...string} projectIDs - 可选项目 ID。
 * @returns {Array<object>|null} 导入的图片附件列表。
 */
function workspaceImagesIn(workspace, owner, since, until, ...projectIDs) {
  const dir = path.join(workspace, "generated-images");
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return null;
  }
  const mimeMap = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
  };
  const out = [];
  for (const entry of entries) {
    if (entry.isDirectory() || out.length >= 4) {
      continue;
    }
    const name = entry.name;
    if (name !== path.basename(name) || name.includes("..")) {
      continue;
    }
    const mimeType = mimeMap[path.extname(name).toLowerCase()] || "";
    if (mimeType === "") {
      continue;
    }
    let stat;
    try {
      stat = fs.statSync(path.join(dir, name));
    } catch (_) {
      continue;
    }
    if (stat.size === 0 || stat.size > (8 << 20)) {
      continue;
    }
    if (since && stat.mtimeMs < new Date(since).getTime() - 3000) {
      continue;
    }
    if (until && stat.mtimeMs > new Date(until).getTime()) {
      continue;
    }
    let data;
    try {
      data = fs.readFileSync(path.join(dir, name));
    } catch (_) {
      continue;
    }
    if (!detectContentType(data).startsWith("image/")) {
      continue;
    }
    try {
      out.push(saveWorkbenchImage(owner, name, mimeType, data, ...projectIDs));
    } catch (_) {
      continue;
    }
  }
  return out;
}

/**
 * 描述从工作区导入的 PPTX 演示文稿附件及其提取的幻灯片文本预览。
 */
class workspaceDeck {
  /**
   * 构造演示文稿结果对象。
   * @param {object} [init={}] - 初始化字段。
   */
  constructor(init = {}) {
    this.Files = init.Files || [];
    this.Slides = init.Slides || "";
  }
}

const workbuddyLink = /\[[^\]\n]*\]\(https?:\/\/[^)\s]*workbuddy\.cn[^)\s]*\)|https?:\/\/[^\s)]*workbuddy\.cn[^\s)]*/g;
const pptxTextRun = /<a:t[^>]*>([^<]*)<\/a:t>/g;
const pptxParagraph = /<a:p(?:\s[^>]*)?>[\s\S]*?<\/a:p>/g;
const slideXMLName = /(?:^|\/)slide(\d+)\.xml$/;

/**
 * 扫描用户默认会话根目录下新生成的 PPTX 演示文稿并导入附件。
 * @param {number} userID - 用户 ID。
 * @param {Date|null} since - 起始时间。
 * @param {Date|null} until - 截止时间。
 * @returns {workspaceDeck} 演示文稿导入结果。
 */
function workspaceDecks(userID, since, until) {
  return workspaceDecksIn(assistantSessionRoot(userID), userID, since, until);
}

/**
 * 扫描指定 CLI 会话根目录（ws、home/tmp 及系统临时目录）中新生成的 PPTX 文件并导入附件库。
 * @param {string} root - CLI 会话根目录。
 * @param {number} owner - 附件所有者用户 ID。
 * @param {Date|null} since - 起始时间。
 * @param {Date|null} until - 截止时间。
 * @returns {workspaceDeck} 演示文稿导入结果。
 */
function workspaceDecksIn(root, owner, since, until) {
  const deck = new workspaceDeck();
  const paths = recentDeckPathsIn(root, since, until);
  if (paths.length === 0) {
    return deck;
  }
  paths.sort((a, b) => {
    let ai = null;
    let aj = null;
    try { ai = fs.statSync(a); } catch (_) { /* ignore */ }
    try { aj = fs.statSync(b); } catch (_) { /* ignore */ }
    if (ai == null || aj == null) {
      return a < b ? -1 : a > b ? 1 : 0;
    }
    return aj.mtimeMs - ai.mtimeMs;
  });
  for (const p of paths) {
    if (deck.Files.length >= 2) {
      break;
    }
    let info;
    try {
      info = fs.lstatSync(p);
    } catch (_) {
      continue;
    }
    if (!info.isFile() || info.size === 0 || info.size > (8 << 20)) {
      continue;
    }
    let data;
    try {
      data = fs.readFileSync(p);
    } catch (_) {
      continue;
    }
    const name = path.basename(p);
    let item;
    try {
      item = saveWorkbenchImage(owner, name, "application/vnd.openxmlformats-officedocument.presentationml.presentation", data);
    } catch (_) {
      continue;
    }
    deck.Files.push(item);
    if (deck.Slides === "") {
      deck.Slides = pptxSlides(data);
    }
  }
  return deck;
}

/**
 * 收集会话根目录和系统临时目录中在指定时间窗口内修改过的 PPTX 文件路径。
 * @param {string} root - 会话根目录。
 * @param {Date|null} since - 起始时间。
 * @param {Date|null} until - 截止时间。
 * @returns {string[]} 去重并按时间过滤后的文件路径列表。
 */
function recentDeckPathsIn(root, since, until) {
  const out = [];
  out.push(...(deckFilesUnder(path.join(root, "ws"), 0) || []));
  out.push(...(deckFilesUnder(path.join(root, "home", "tmp"), 0) || []));
  try {
    out.push(...tempDirDeckFiles());
  } catch (_) {
    return uniquePaths(out);
  }
  return filterRecentRegularFiles(uniquePaths(out), since, until);
}

/**
 * 收集系统临时目录下直接存放的或名称与 ppt/slide/loopforge 相关的子目录中的 PPTX 文件。
 * @returns {string[]} PPTX 文件路径列表。
 */
function tempDirDeckFiles() {
  const tmpDir = os.tmpdir();
  const entries = fs.readdirSync(tmpDir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const name = entry.name;
    const full = path.join(tmpDir, name);
    if (!entry.isDirectory()) {
      if (path.extname(name).toLowerCase() === ".pptx") {
        out.push(full);
      }
      continue;
    }
    const lower = name.toLowerCase();
    if (!lower.includes("ppt") && !lower.includes("slide") && !lower.includes("loopforge")) {
      continue;
    }
    out.push(...(deckFilesUnder(full, 0) || []));
  }
  return out;
}

/**
 * 保留位于 [since-30s, until] 时间窗口内的普通文件路径。
 * @param {string[]} paths - 待过滤路径列表。
 * @param {Date|null} since - 起始时间。
 * @param {Date|null} until - 截止时间。
 * @returns {string[]} 符合条件的路径列表。
 */
function filterRecentRegularFiles(paths, since, until) {
  const fresh = [];
  for (const p of paths) {
    let info;
    try {
      info = fs.lstatSync(p);
    } catch (_) {
      continue;
    }
    if (!info.isFile()) {
      continue;
    }
    if (since && info.mtimeMs < new Date(since).getTime() - 30000) {
      continue;
    }
    if (until && info.mtimeMs > new Date(until).getTime()) {
      continue;
    }
    fresh.push(p);
  }
  return fresh;
}

/**
 * 递归扫描目录下最多 4 层内的非隐藏、非软链接 PPTX 文件（单目录最多收集 8 个）。
 * @param {string} root - 扫描根目录。
 * @param {number} depth - 当前递归深度。
 * @returns {string[]|null} PPTX 文件路径列表。
 */
function deckFilesUnder(root, depth) {
  if (depth > 4) {
    return null;
  }
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (_) {
    return null;
  }
  const out = [];
  for (const entry of entries) {
    if (out.length >= 8) {
      break;
    }
    const name = entry.name;
    if (name === "" || name.startsWith(".")) {
      continue;
    }
    const full = path.join(root, name);
    let info;
    try {
      info = fs.lstatSync(full);
    } catch (_) {
      continue;
    }
    if (info.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      out.push(...(deckFilesUnder(full, depth + 1) || []));
      continue;
    }
    if (path.extname(name).toLowerCase() === ".pptx") {
      out.push(full);
    }
  }
  return out;
}

/**
 * 对路径列表去重并过滤空路径，保持首次出现顺序。
 * @param {string[]} paths - 原始路径列表。
 * @returns {string[]} 去重后的路径列表。
 */
function uniquePaths(paths) {
  const seen = {};
  const out = [];
  for (const p of paths || []) {
    if (p === "" || seen[p]) {
      continue;
    }
    seen[p] = true;
    out.push(p);
  }
  return out;
}

/**
 * 从 PPTX（ZIP 压缩包）二进制数据中提取前 12 页幻灯片的纯文本并用分隔线拼接。
 * @param {Buffer} data - PPTX 文件二进制数据。
 * @returns {string} 提取的幻灯片文本。
 */
function pptxSlides(data) {
  // 对照 Go archive/zip 解析逻辑，提取 slideN.xml 中的文本段落
  let zip;
  try {
    zip = require("archive/zip");
  } catch (_) {
    return "";
  }
  let reader;
  try {
    reader = zip.NewReader(data, data.length);
  } catch (_) {
    return "";
  }
  const slides = [];
  for (const file of reader.File || []) {
    const m = slideXMLName.exec(file.Name);
    if (!m || file.Name.includes("/_rels/")) {
      continue;
    }
    const n = parseInt(m[1], 10) || 0;
    let body;
    try {
      const rc = file.Open();
      try {
        body = rc.ReadAll(1 << 20);
      } finally {
        rc.Close();
      }
    } catch (_) {
      continue;
    }
    const text = pptxSlideText(String(body || ""));
    if (text === "") {
      continue;
    }
    slides.push({ n, text });
  }
  slides.sort((a, b) => a.n - b.n);
  const limited = slides.length > 12 ? slides.slice(0, 12) : slides;
  return limited.map((s) => s.text).join("\n---\n");
}

/**
 * 从单页幻灯片的 XML 内容中提取所有段落文本。
 * @param {string} xml - 幻灯片 XML 字符串。
 * @returns {string} 提取后的多行文本。
 */
function pptxSlideText(xml) {
  const lines = [];
  const paragraphs = String(xml || "").match(pptxParagraph) || [];
  for (const paragraph of paragraphs) {
    let b = "";
    pptxTextRun.lastIndex = 0;
    let m;
    while ((m = pptxTextRun.exec(paragraph)) !== null) {
      b += m[1];
    }
    const line = b.trim();
    if (line !== "") {
      lines.push(line);
    }
  }
  if (lines.length === 0) {
    return "";
  }
  if (lines.length === 1) {
    return lines[0];
  }
  return lines[0] + "\n" + lines.slice(1).join("\n");
}

/**
 * 清理 WorkBuddy 链接并在缺少幻灯片预览代码块时追加 slides 预览块。
 * @param {string} message - 原始消息文本。
 * @param {string} slides - 提取出的幻灯片文本。
 * @returns {string} 处理后的消息文本。
 */
function previewSlidesMessage(message, slides) {
  message = stripWorkbuddyLinks(message);
  slides = String(slides || "").trim();
  if (slides === "" || message.includes("```slides") || message.includes("```ppt")) {
    return message.trim();
  }
  return message.trim() + "\n\n```slides\n" + slides + "\n```";
}

/**
 * 移除消息文本中的 WorkBuddy 外链及配套引导文案。
 * @param {string} message - 原始消息文本。
 * @returns {string} 清理后的文本。
 */
function stripWorkbuddyLinks(message) {
  const cleaned = String(message || "").replace(workbuddyLink, "");
  const lines = [];
  for (const line of cleaned.split("\n")) {
    const plain = line.trim().replace(/^[`：:* \t-]+|[`：:* \t-]+$/g, "");
    if (plain === "已上传到你的资料库" || plain === "点击打开") {
      continue;
    }
    lines.push(line.replace(/[ \t]+$/, ""));
  }
  return lines.join("\n").trim();
}

/**
 * 补齐会话历史助手消息中遗漏的工作区生成图片和 PPTX 附件，并清理泄露的本地路径。
 * @param {number} ownerID - 会话所有者用户 ID。
 * @param {object} conv - 会话对象（assistantConversation）。
 * @returns {boolean} 是否对会话内容产生了修改。
 */
function materializeWorkspaceImages(ownerID, conv) {
  if (conv == null) {
    return false;
  }
  const seen = {};
  let changed = false;
  for (const message of conv.Messages || []) {
    let hasImage = false;
    for (const item of message.Attachments || []) {
      seen[item.Name] = true;
      if (String(item.MimeType || "").startsWith("image/")) {
        hasImage = true;
      }
    }
    if (message.Role !== "assistant") {
      continue;
    }
    if (hasImage) {
      const cleaned = stripMediaPathsInContent(message.Content);
      if (cleaned !== message.Content) {
        message.Content = cleaned;
        changed = true;
      }
      continue;
    }
    if (attachWorkspaceDeck(ownerID, message, seen)) {
      changed = true;
    }
    if (!message.Content.includes("generated-images") && !message.Content.includes(".png") && !message.Content.includes(".jpg") && !message.Content.includes(".webp")) {
      continue;
    }
    const createdMs = new Date(message.CreatedAt).getTime();
    let since = new Date(createdMs - 3 * 60 * 1000);
    if (message.StartedAt != null) {
      since = new Date(new Date(message.StartedAt).getTime() - 3000);
    }
    const until = new Date(createdMs + 2 * 60 * 1000);
    const fresh = [];
    for (const item of workspaceImages(ownerID, since, until, conv.ProjectID) || []) {
      if (seen[item.Name]) {
        continue;
      }
      seen[item.Name] = true;
      fresh.push(item);
    }
    if (fresh.length === 0) {
      continue;
    }
    message.Attachments = (message.Attachments || []).concat(fresh);
    message.Content = stripMediaPathsInContent(message.Content);
    changed = true;
  }
  return changed;
}

/**
 * 为提及 PPT/幻灯片的助手消息补挂工作区新生成的 PPTX 附件及预览代码块。
 * @param {number} ownerID - 会话所有者用户 ID。
 * @param {object} message - 助手消息对象。
 * @param {Object<string, boolean>} seen - 已关联文件名去重集合。
 * @returns {boolean} 是否修改了消息。
 */
function attachWorkspaceDeck(ownerID, message, seen) {
  if (message == null || message.Content.includes("```slides") || message.Content.includes("```ppt")) {
    return false;
  }
  let plain = message.Content;
  let payload = null;
  try {
    const parsed = JSON.parse(message.Content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed;
      if (typeof payload.message === "string") {
        plain = payload.message;
      }
    }
  } catch (_) {
    // 非 JSON 封装的纯文本消息
  }
  const lower = plain.toLowerCase();
  if (!lower.includes("ppt") && !plain.includes("幻灯") && !lower.includes("workbuddy") && !lower.includes("slides")) {
    return false;
  }
  const createdMs = new Date(message.CreatedAt).getTime();
  let since = new Date(createdMs - 3 * 60 * 1000);
  if (message.StartedAt != null) {
    since = new Date(new Date(message.StartedAt).getTime() - 3000);
  }
  const deck = workspaceDecks(ownerID, since, new Date(createdMs + 2 * 60 * 1000));
  if (deck.Slides === "" && deck.Files.length === 0) {
    return false;
  }
  const next = previewSlidesMessage(plain, deck.Slides);
  let changed = next !== plain;
  if (changed) {
    if (payload != null) {
      payload.message = next;
      message.Content = JSON.stringify(payload);
    } else {
      message.Content = next;
    }
  }
  for (const item of deck.Files) {
    if (seen[item.Name]) {
      continue;
    }
    seen[item.Name] = true;
    message.Attachments = (message.Attachments || []).concat(item);
    changed = true;
  }
  return changed;
}

/**
 * 清理 JSON 封装助手消息中 message 字段里的本地图片路径。
 * @param {string} content - 原始消息内容。
 * @returns {string} 清理后的消息内容。
 */
function stripMediaPathsInContent(content) {
  let payload;
  try {
    payload = JSON.parse(content);
  } catch (_) {
    return content;
  }
  if (!payload || typeof payload !== "object" || typeof payload.message !== "string") {
    return content;
  }
  const cleaned = stripLocalMediaPaths(payload.message);
  if (cleaned === payload.message) {
    return content;
  }
  payload.message = cleaned;
  return JSON.stringify(payload);
}

/**
 * 校验附件 ID 是否为 32 位十六进制字符串。
 * @param {string} id - 附件 ID。
 * @returns {boolean} 是否合法。
 */
function validWorkbenchAttachmentID(id) {
  return typeof id === "string" && /^[0-9a-fA-F]{32}$/.test(id);
}

/**
 * 读取指定用户的附件元数据并返回对应二进制文件路径。
 * @param {number} userID - 用户 ID。
 * @param {string} id - 附件 ID。
 * @returns {[workbenchAttachmentRecord, string]} 返回 [附件记录, 二进制文件绝对路径]。
 */
function loadWorkbenchAttachment(userID, id) {
  if (!validWorkbenchAttachmentID(id)) {
    const err = new Error("ENOENT");
    err.code = "ENOENT";
    throw err;
  }
  const dir = workbenchAttachmentDir(userID);
  const metaPath = path.join(dir, id + ".json");
  const stat = fs.lstatSync(metaPath);
  if (stat.isSymbolicLink()) {
    throw new Error("symlink attachment metadata is not allowed");
  }
  const raw = fs.readFileSync(metaPath, "utf8");
  const record = new workbenchAttachmentRecord(JSON.parse(raw));
  return [record, path.join(dir, id + ".bin")];
}

/**
 * 加载附件元数据并打开对应二进制文件描述符。
 * @param {number} userID - 用户 ID。
 * @param {string} id - 附件 ID。
 * @returns {[workbenchAttachmentRecord, object]} 返回 [附件记录, 文件句柄/路径信息]。
 */
function openWorkbenchAttachment(userID, id) {
  const [record, filePath] = loadWorkbenchAttachment(userID, id);
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error("symlink attachment file is not allowed");
  }
  const fd = fs.openSync(filePath, "r");
  return [record, { fd, path: filePath, Stat: () => fs.fstatSync(fd), Close: () => fs.closeSync(fd) }];
}

/**
 * 从所有者附件目录删除单个附件的二进制文件与元数据文件，返回是否实际删除了文件。
 * @param {number} userID - 用户 ID。
 * @param {string} id - 附件 ID。
 * @returns {boolean} 是否有文件被删除。
 */
function removeWorkbenchAttachment(userID, id) {
  if (userID <= 0 || !validWorkbenchAttachmentID(id)) {
    return false;
  }
  const dir = workbenchAttachmentDir(userID);
  let removed = false;
  for (const name of [id + ".bin", id + ".json"]) {
    try {
      fs.unlinkSync(path.join(dir, name));
      removed = true;
    } catch (err) {
      if (err && err.code !== "ENOENT") {
        console.log(`remove attachment ${name} of user ${userID}: ${err}`);
      }
    }
  }
  return removed;
}

/**
 * 基于魔数检测二进制缓冲区的简易 MIME 类型（对照 Go http.DetectContentType）。
 * @param {Buffer} data - 文件字节数据。
 * @returns {string} MIME 类型字符串。
 */
function detectContentType(data) {
  if (!data || data.length === 0) {
    return "application/octet-stream";
  }
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  if (data.length >= 6 && data.subarray(0, 6).toString("ascii").startsWith("GIF8")) {
    return "image/gif";
  }
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  return "application/octet-stream";
}

/**
 * HTTP 处理函数：接收 multipart 文件上传并保存为工作台附件（上限 10 MB）。
 * @param {object} c - Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function uploadAttachment(c) {
  const [u, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  try {
    c.Request.ParseMultipartForm(workbenchAttachmentLimit);
  } catch (_) {
    c.JSON(413, { error: "附件不能超过 10 MB" });
    return;
  }
  try {
    const project = String(c.PostForm("projectId") || "").trim();
    if (!this.workbenchProjectAllowed(c, project, u.ID)) {
      c.JSON(403, { error: "无权访问该项目" });
      return;
    }
    let f;
    let header;
    try {
      [f, header] = c.Request.FormFile("file");
    } catch (_) {
      c.JSON(400, { error: "请选择文件" });
      return;
    }
    let data;
    try {
      data = f.ReadAll(workbenchAttachmentLimit + 1);
    } catch (_) {
      c.JSON(413, { error: "附件不能超过 10 MB" });
      return;
    } finally {
      if (f && typeof f.Close === "function") {
        f.Close();
      }
    }
    if (!data || data.length > workbenchAttachmentLimit) {
      c.JSON(413, { error: "附件不能超过 10 MB" });
      return;
    }
    if (data.length === 0) {
      c.JSON(400, { error: "不能上传空文件" });
      return;
    }
    const id = crypto.randomBytes(16).toString("hex");
    let name = path.basename(String(header.Filename || "").replaceAll("\\", "/"));
    if (name.length > 240) {
      name = name.slice(0, 240);
    }
    const attachment = new AssistantAttachment({
      ID: id,
      Name: name,
      MimeType: detectContentType(data),
      Size: data.length,
    });
    const record = new workbenchAttachmentRecord({ AssistantAttachment: attachment, ProjectID: project });
    const dir = workbenchAttachmentDir(u.ID);
    const binPath = path.join(dir, id + ".bin");
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(binPath, data, { mode: 0o600 });
      fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify(record), { mode: 0o600 });
    } catch (_) {
      try {
        fs.unlinkSync(binPath);
      } catch (_ignored) {
        // 忽略清理失败
      }
      c.JSON(500, { error: "保存附件失败" });
      return;
    }
    c.JSON(201, attachment);
  } finally {
    if (c.Request.MultipartForm && typeof c.Request.MultipartForm.RemoveAll === "function") {
      c.Request.MultipartForm.RemoveAll();
    }
  }
}

/**
 * 从会话消息记录中查找指定附件 ID 的上传者用户 ID（以最后一次出现为准）。
 * @param {object} session - 会话对象（domain.AssistantSession）。
 * @param {string} attachmentID - 附件 ID。
 * @returns {[number, boolean]} 返回 [上传者用户 ID, 是否找到]。
 */
function transcriptAttachmentOwner(session, attachmentID) {
  let owner = 0;
  let found = false;
  for (const message of session.Messages || []) {
    for (const a of message.Attachments || []) {
      if (a.ID === attachmentID) {
        owner = message.AuthorID;
        if (owner === 0) {
          owner = session.UserID;
        }
        found = true;
      }
    }
  }
  return [owner, found];
}

/**
 * HTTP 处理函数：鉴权并下载工作台附件（支持共享会话中的跨成员附件访问）。
 * @param {object} c - Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function downloadAttachment(c) {
  const [u, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  let ownerID = u.ID;
  let readOnly = false;
  let sessionProject = "";
  const sessionID = c.Query("sessionId");
  if (sessionID !== "") {
    let owner;
    let shared;
    let viewOnly;
    try {
      [owner, shared, viewOnly] = this.conversationReadScope(c, sessionID, u.ID);
    } catch (err) {
      c.JSON(403, { error: err.message || String(err) });
      return;
    }
    if (shared) {
      readOnly = viewOnly;
      const [session] = this.repo.AssistantSession(owner, sessionID);
      sessionProject = session.ProjectID;
      const [transcriptOwner, found] = transcriptAttachmentOwner(session, c.Param("id"));
      if (found) {
        ownerID = transcriptOwner;
      }
      if (!found) {
        let rec;
        try {
          [rec] = loadWorkbenchAttachment(u.ID, c.Param("id"));
        } catch (_) {
          c.JSON(404, { error: "附件不在此共享会话中" });
          return;
        }
        if (sessionProject !== "" && rec.ProjectID !== "" && rec.ProjectID !== sessionProject) {
          c.JSON(404, { error: "附件不在此共享会话中" });
          return;
        }
        ownerID = u.ID;
      }
    }
  }
  let record;
  let file;
  try {
    [record, file] = openWorkbenchAttachment(ownerID, c.Param("id"));
  } catch (_) {
    c.JSON(404, { error: "附件不存在" });
    return;
  }
  try {
    if ((readOnly && record.ProjectID !== "" && record.ProjectID !== sessionProject) || (!readOnly && !this.workbenchProjectAllowed(c, record.ProjectID, u.ID))) {
      c.JSON(403, { error: "无权访问该项目" });
      return;
    }
    let info;
    try {
      info = file.Stat();
    } catch (_) {
      c.JSON(404, { error: "附件不存在" });
      return;
    }
    if (!info.isFile()) {
      c.JSON(404, { error: "附件不存在" });
      return;
    }
    c.Header("Content-Type", record.MimeType);
    c.Header("X-Content-Type-Options", "nosniff");
    c.Header("Cache-Control", "private, no-store");
    c.Header("Content-Disposition", `attachment; filename=${JSON.stringify(record.Name)}`);
    c.ServeContent(c.Writer, c.Request, record.Name, info.mtime, file);
  } finally {
    file.Close();
  }
}

/**
 * 判断任务对话中是否允许引用指定类型和 ID 的对象（包含任务角色绑定的技能）。
 * @param {object} r - 运行状态对象（domain.Run）。
 * @param {string} kind - 引用类型。
 * @param {string} id - 对象 ID。
 * @returns {boolean} 是否允许引用。
 */
function taskReferenceAllowed(r, kind, id) {
  if (kind !== "skill") {
    return taskWorkbenchReferenceAllowed(r, kind, id);
  }
  for (const n of r.WorkflowSnapshot.Nodes || []) {
    const [role, ok] = this.repo.Agent(n.AgentID);
    if (ok && n.AgentID !== "" && (role.Skills || []).includes(id)) {
      return true;
    }
  }
  return false;
}

/**
 * 校验非技能类引用是否归属于当前任务运行。
 * @param {object} r - 运行状态对象（domain.Run）。
 * @param {string} kind - 引用类型。
 * @param {string} id - 对象 ID。
 * @returns {boolean} 是否允许引用。
 */
function taskWorkbenchReferenceAllowed(r, kind, id) {
  switch (kind) {
    case "agent":
      for (const n of r.WorkflowSnapshot.Nodes || []) {
        if (n.AgentID === id && id !== "") {
          return true;
        }
      }
      return false;
    case "run":
      return id === r.ID;
    case "sop":
      return id === r.WorkflowID;
    case "issue":
      return id !== "" && id === r.ExecutionContext.IssueID;
    case "repository":
      for (const v of r.RepositoryContexts() || []) {
        if (v.RepositoryID === id && id !== "") {
          return true;
        }
      }
      return false;
    default:
      return false;
  }
}

/**
 * 根据运行快照中的节点 ID 查找对应的角色（Agent）ID。
 * @param {object} r - 运行状态对象。
 * @param {string} id - 节点 ID。
 * @returns {string} 角色 ID，未找到时返回空字符串。
 */
function runNodeAgentID(r, id) {
  for (const n of r.WorkflowSnapshot.Nodes || []) {
    if (n.ID === id) {
      return n.AgentID;
    }
  }
  return "";
}

/**
 * 生成本轮对话的工作区与关联需求上下文提示，帮助主助手决定是否打开或切换工作区。
 * @param {object} req - 助手请求对象。
 * @param {object} user - 当前用户。
 * @returns {string} 上下文提示文本；无相关信息时返回空字符串。
 */
function workspaceTurnContext(req, user) {
  const [session, ok] = this.repo.AssistantSession(assistantStorageOwner(this.repo, req.SessionID, user.ID), req.SessionID);
  if (!ok || session.Shared || session.RunID !== "") {
    return "";
  }
  let b = "";
  const [current, hasCurrent] = this.repo.RunState(session.WorkspaceRunID);
  const bound = hasCurrent && conversationMayBind(session, current, req.ProjectID);
  if (bound) {
    b += `本对话当前绑定的工作区：${describeConversationWorkspace(current)}。`;
    if (!current.IsWorkspace()) {
      b += borrowedSOPNotice(current);
    }
    b += "\n";
  }
  const others = [];
  for (const id of ownWorkspaceRunIDs(session)) {
    const [run, runOk] = this.repo.RunState(id);
    if (runOk && id !== session.WorkspaceRunID && run.IsWorkspace() && conversationMayBind(session, run, req.ProjectID)) {
      others.push("- " + describeConversationWorkspace(run));
    }
  }
  if (others.length > 0) {
    b += "本对话之前在其他运行环境开过的工作区（传它的 sandboxProfileId 或 workspaceRunId 切回，文件和已克隆的仓库都在）：\n" + others.join("\n") + "\n";
  }
  const issues = [];
  for (const issue of turnIssues(this.deps, req.ProjectID, session.IssueID, lastMessageReferences(req.Messages))) {
    let line = `- 需求 ${issue.ID}「${truncateRunes(issue.Title, 60)}」`;
    const [run, hasRun] = issueSOPRun(this.deps, req.ProjectID, issue.ID);
    if (hasRun) {
      line += `：跑过 SOP，最近一次运行 ${run.ID}（${run.Status}）`;
      const branches = sopWorkBranches(run);
      if (branches !== "") {
        line += "，工作分支 " + branches;
      }
    } else {
      line += "：没跑过 SOP";
    }
    issues.push(line);
  }
  if (issues.length > 0) {
    b += "本条消息 @ 的需求和本会话关联的主需求：\n" + issues.join("\n") + "\n";
  }
  if (b.length === 0) {
    return "";
  }
  b += "按用户这条消息实际要处理的事决定（@ 只是线索）：只在要看或改代码、跑命令时才进入工作区；工作区按运行环境区分，当前环境合适就直接用，需要别的语言或工具链再传 sandboxProfileId 切换。创建文件和运行命令可直接在工作区完成。需要已有仓库时在工作区内自行 git clone 和切换分支。要直接恢复并接着某次 SOP 运行的现场继续干活（保留未推送修改和产物，或改完后回 SOP 重跑测试节点/继续执行），打开工作区时传入该 SOP 的 workspaceRunId（与当前对话在同一执行机器时直接复用原工作区，已回收时自动恢复快照；不在同一执行机器时如实告知用户需要在哪台执行机器下新建对话）。";
  return b;
}

/**
 * 汇总 SOP 运行各仓库的工作分支列表（格式为 仓库名:分支名）。
 * @param {object} run - 运行状态对象。
 * @returns {string} 顿号分隔的工作分支字符串。
 */
function sopWorkBranches(run) {
  const out = [];
  for (const rc of run.RepositoryContexts() || []) {
    const branch = String(rc.WorkBranch || "").trim();
    if (branch !== "") {
      out.push(rc.Name + ":" + branch);
    }
  }
  return out.join("、");
}

/**
 * 生成工作区运行状态的人类可读摘要描述。
 * @param {object} run - 运行状态对象。
 * @returns {string} 描述文本。
 */
function describeConversationWorkspace(run) {
  if (!run.IsWorkspace()) {
    return `需求 ${run.ExecutionContext.IssueID} 的 SOP 运行 ${run.ID}（${run.Status}）`;
  }
  let state = "在线";
  if (run.WorkspaceCleanedAt != null && !(typeof run.WorkspaceCleanedAt.IsZero === "function" && run.WorkspaceCleanedAt.IsZero())) {
    state = "已回收，切回时恢复快照";
  }
  let extra = "";
  const repos = run.RepositoryContexts() || [];
  if (repos.length > 0) {
    extra = "，预检出仓库 " + repos.map((rc) => rc.Name).join("、");
  }
  return `对话工作区 ${run.ID}（运行环境 ${run.WorkflowSnapshot.SandboxProfileID}${extra}，${state}）`;
}

/**
 * 将尚未关联主需求的普通项目对话自动关联到本条消息 @ 的需求（优先选择拥有最新 SOP 运行的需求）。
 * @param {object} req - 助手请求对象。
 * @param {object} user - 当前用户。
 * @returns {string} 关联成功提示文本，未变更时返回空字符串。
 */
function linkMentionedIssue(req, user) {
  if ((req.Messages || []).length === 0) {
    return "";
  }
  const ownerID = assistantStorageOwner(this.repo, req.SessionID, user.ID);
  const [session, ok] = this.repo.AssistantSession(ownerID, req.SessionID);
  if (!ok || session.Shared || session.Source === AssistantSourceScheduled || session.RunID !== "" || session.IssueID !== "") {
    return "";
  }
  let issueID = "";
  let newest = null;
  for (const issue of turnIssues(this.deps, req.ProjectID, "", lastMessageReferences(req.Messages))) {
    if (issueID === "") {
      issueID = issue.ID;
    }
    const [run, hasRun] = issueSOPRun(this.deps, req.ProjectID, issue.ID);
    if (hasRun && (newest == null || new Date(run.CreatedAt).getTime() > new Date(newest.CreatedAt).getTime())) {
      newest = run;
      issueID = issue.ID;
    }
  }
  if (issueID === "") {
    return "";
  }
  let linked = false;
  try {
    linked = this.repo.LinkAssistantSessionIssue(ownerID, req.SessionID, issueID);
  } catch (err) {
    console.log(`link conversation ${req.SessionID} to issue ${issueID}: ${err}`);
  }
  if (!linked) {
    return "";
  }
  req.linkedIssueID = issueID;
  return "需求 " + issueID + " 已设为本会话的关联主需求。";
}

// 挂载到 assistantHandlers 原型
assistantHandlers.prototype.workbenchProjectAllowed = workbenchProjectAllowed;
assistantHandlers.prototype.workbenchReference = workbenchReference;
assistantHandlers.prototype.accessibleWorkbenchReference = accessibleWorkbenchReference;
assistantHandlers.prototype.authorizeWorkbenchTurn = authorizeWorkbenchTurn;
assistantHandlers.prototype.prepareWorkbenchContext = prepareWorkbenchContext;
assistantHandlers.prototype.buildWorkbenchContext = buildWorkbenchContext;
assistantHandlers.prototype.workbenchReferences = workbenchReferences;
assistantHandlers.prototype.uploadAttachment = uploadAttachment;
assistantHandlers.prototype.downloadAttachment = downloadAttachment;
assistantHandlers.prototype.taskReferenceAllowed = taskReferenceAllowed;
assistantHandlers.prototype.workspaceTurnContext = workspaceTurnContext;
assistantHandlers.prototype.linkMentionedIssue = linkMentionedIssue;

module.exports = {
  workbenchAttachmentLimit,
  workbenchAttachmentCount,
  workbenchAttachmentRecord,
  workbenchProjectAllowsUser,
  errForeignReference,
  errNotProjectMember,
  workbenchReferencePageSize,
  sortAssistantReferences,
  pageAssistantReferences,
  workbenchAttachmentDir,
  localMediaPath,
  stripLocalMediaPaths,
  saveWorkbenchImage,
  saveAgentReplyFiles,
  workspaceImages,
  workspaceImagesIn,
  workspaceDeck,
  workbuddyLink,
  pptxTextRun,
  pptxParagraph,
  slideXMLName,
  workspaceDecks,
  workspaceDecksIn,
  recentDeckPathsIn,
  tempDirDeckFiles,
  filterRecentRegularFiles,
  deckFilesUnder,
  uniquePaths,
  pptxSlides,
  pptxSlideText,
  previewSlidesMessage,
  stripWorkbuddyLinks,
  materializeWorkspaceImages,
  attachWorkspaceDeck,
  stripMediaPathsInContent,
  validWorkbenchAttachmentID,
  loadWorkbenchAttachment,
  openWorkbenchAttachment,
  removeWorkbenchAttachment,
  transcriptAttachmentOwner,
  taskWorkbenchReferenceAllowed,
  runNodeAgentID,
  sopWorkBranches,
  describeConversationWorkspace,
};
