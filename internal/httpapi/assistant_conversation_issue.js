// assistant_conversation_issue.js —— 对应 Go 文件：internal/httpapi/assistant_conversation_issue.go
//
// 文件作用与职责边界：
// 管理普通对话工作区与需求（Issue）及交付 MR 的自动关联和用量归因：
// 在工作区改代码时复用或自动创建归属需求（`linkConversationRequirement`），
// 将工作区提交的 PR/MR 登记为需求交付 MR 并推进需求至 `in_review`（`recordConversationMRs`），
// 以及在轮次结束后将模型 Token 用量归因至对应工作区运行（`attributeConversationUsage`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Mutex`（`s.workspaceMu`）在单线程 JS 中直接略去；
// - Go 的 `(domain.Issue, bool, error)` 译为成功返回 `[issue, created]`、失败 `throw Error`；
// - Go 的 `(h *agentToolGateway)` 跨文件方法直接挂载到 `agentToolGateway.prototype`。

"use strict";

const { Issue, IssueOperation } = require("../domain/issue.js");
const { ParseDeliveryMRURL } = require("../domain/mr.js");
const { DeliveryMR } = require("../domain/delivery_mr.js");
const { ParseRepositoryURL } = require("../domain/public_repository.js");
const { Repository } = require("../domain/repository.js");
const { agentToolGateway } = require("./agent_tool_mcp.js");
const { truncateRunes } = require("./assistant.js");

/**
 * 普通对话中识别出的待关联需求元数据（对应 Go `conversationRequirement` 结构体）。
 */
class conversationRequirement {
  /**
   * 创建对话需求元数据对象，按 Go 零值初始化字段。
   *
   * @param {Partial<conversationRequirement>} [init={}] 可选初始字段值。
   * @returns {conversationRequirement} 新的 `conversationRequirement` 实例。
   */
  constructor(init = {}) {
    this.Title = init.Title ?? "";
    this.Description = init.Description ?? "";
  }
}

/**
 * 查询项目中仍处于开放状态（未完成、未取消）且可由对话工作区继续开发的需求。
 *
 * @param {string} projectID 项目 ID。
 * @param {string} issueID 需求 ID。
 * @returns {[Issue, boolean]} `[issue, ok]` 元组。
 */
agentToolGateway.prototype.openConversationIssue = function openConversationIssue(projectID, issueID) {
  issueID = (issueID ?? "").trim();
  if (issueID === "") {
    return [new Issue(), false];
  }
  const [issue, ok] = this.repo.Issue(issueID);
  if (!ok || issue.ProjectID !== projectID || issue.Completed() || (issue.Status ?? "").toLowerCase() === "cancelled") {
    return [new Issue(), false];
  }
  return [issue, true];
};

/**
 * 将对话工作区绑定到其服务的需求（已绑定或非对话工作区保持原样；优先复用会话需求或按标题新建并双向关联）。
 *
 * @param {Object} s 当前工具会话（`AgentToolSession`）。
 * @param {Object} run 工作区运行对象（`domain.Run`）。
 * @param {conversationRequirement} req 识别出的需求标题与描述。
 * @param {boolean} preferSession 是否优先复用会话已绑定的开放需求。
 * @returns {[Issue, boolean]} `[issue, created]` 元组；持久化失败时抛出错误。
 */
agentToolGateway.prototype.linkConversationRequirement = function linkConversationRequirement(s, run, req, preferSession) {
  if (!run.IsWorkspace() || (run.ExecutionContext && run.ExecutionContext.ProjectID) !== s.ProjectID) {
    const [issue] = this.repo.Issue(run.ExecutionContext ? run.ExecutionContext.IssueID : "");
    return [issue ?? new Issue(), false];
  }
  const [current, hasCurrent] = this.repo.RunState(run.ID);
  if (hasCurrent) {
    run = current;
  }
  const existingIssueID = run.ExecutionContext ? run.ExecutionContext.IssueID : "";
  if (existingIssueID !== "") {
    const [issue, ok] = this.repo.Issue(existingIssueID);
    if (ok) {
      return [issue, false];
    }
  }
  let conv = {};
  if (s.ChatSessionID !== "") {
    [conv] = this.repo.AssistantSession(s.ChatOwnerID, s.ChatSessionID);
  }
  if (!req.Title || preferSession) {
    const [issue, ok] = this.openConversationIssue(s.ProjectID, conv ? conv.IssueID : "");
    if (ok) {
      const linked = this.repo.LinkConversationRunIssue(run.ID, issue.ID);
      if (!linked) {
        return [issue, false];
      }
      return [issue, false];
    }
  }
  if (!req.Title) {
    return [new Issue(), false];
  }
  const issue = conversationRequirementIssue(s, run, conv ?? {}, req);
  this.repo.PutIssue(issue);
  this.repo.LinkConversationRunIssue(run.ID, issue.ID);
  if (s.ChatSessionID !== "" && s.ChatOwnerID !== 0) {
    try {
      this.repo.LinkAssistantSessionIssue(s.ChatOwnerID, s.ChatSessionID, issue.ID);
    } catch (_ignore) {
      // 首次轮次会话尚未落库时，后续由 attributeConversationUsage 补绑
    }
  }
  const [stored, ok] = this.repo.Issue(issue.ID);
  return [ok ? stored : issue, true];
};

/**
 * 构造对话工作区新建的本地需求对象（含默认状态、关联仓库与创建操作记录）。
 *
 * @param {Object} s 当前工具会话。
 * @param {Object} run 工作区运行对象。
 * @param {Object} conv 对话会话对象。
 * @param {conversationRequirement} req 需求标题与描述。
 * @returns {Issue} 新建的 `domain.Issue` 对象。
 */
function conversationRequirementIssue(s, run, conv, req) {
  const issue = new Issue({
    ID: `issue-${Date.now() * 1000000}`,
    ProjectID: s.ProjectID,
    Title: truncateRunes(req.Title, 200),
    Description: req.Description,
    Status: "in_progress",
    Priority: "medium",
    Kind: "requirement",
    Source: "local",
    AutomationState: "ignored",
    AssigneeUserID: s.UserID,
    ConversationSessionID: s.ChatSessionID,
  });
  for (const rc of run.RepositoryContexts() ?? []) {
    if (rc.RepositoryID) {
      issue.RepositoryIDs.push(rc.RepositoryID);
    }
  }
  if (issue.RepositoryIDs.length > 0) {
    issue.RepositoryID = issue.RepositoryIDs[0];
  }
  const actor = ((s.User && s.User.ChineseName) ?? "").trim() || (s.User ? s.User.LoginName : "");
  const title = (conv.Title ?? "").trim();
  const detail =
    title !== ""
      ? `对话「${truncateRunes(title, 40)}」中识别为需求并创建，在对话工作区 ${run.ID} 直接改代码`
      : `对话中识别为需求并创建，在对话工作区 ${run.ID} 直接改代码`;
  issue.AppendOperation(
    new IssueOperation({
      Actor: actor,
      ActorUserID: s.UserID,
      Action: "create",
      Detail: detail,
    })
  );
  return issue;
}

/**
 * 将对话工作区提交的 PR/MR 列表登记到 `mr_delivery_states` 与目标需求的交付 MR 列表，并将需求推进至 `in_review`。
 *
 * @param {string} issueID 目标需求 ID。
 * @param {Array<Object>} delivered 已交付 MR 列表（`deliveredMR[]`）。
 * @param {Array<Object>} repos 项目仓库列表（`domain.Repository[]`）。
 * @returns {void} 无返回值；持久化失败时抛出错误。
 */
agentToolGateway.prototype.recordConversationMRs = function recordConversationMRs(issueID, delivered, repos) {
  if ((issueID ?? "").trim() === "") {
    return;
  }
  const mrs = [];
  for (const r of delivered ?? []) {
    const [project, iid, mrURL, ok] = ParseDeliveryMRURL(r.URL);
    if (!ok) {
      continue;
    }
    const mr = new DeliveryMR({
      Repository: r.Repository,
      Project: project,
      IID: iid,
      URL: mrURL,
      State: "opened",
      TargetBranch: r.TargetBranch,
    });
    const [repo, matched] = repositoryForMRProject(repos, project);
    if (matched) {
      mr.RepositoryID = repo.ID;
      if (!mr.Repository) {
        mr.Repository = repo.Name;
      }
    }
    if (!mr.Repository) {
      mr.Repository = project;
    }
    this.repo.EnsureMRDeliveryState(project, iid, mrURL, issueID);
    this.repo.SetMRDeliveryRegisteredBy(project, iid, r.RegisteredBy);
    mrs.push(mr);
  }
  if (mrs.length === 0) {
    return;
  }
  this.repo.PatchIssue(issueID, (issue) => {
    const list = issue.DeliveryMRList() ?? [];
    for (const mr of mrs) {
      if (!issue.HasDeliveryMR(mr.URL)) {
        list.push(mr);
      }
    }
    issue.SetDeliveryMRs(list);
    for (const mr of mrs) {
      if (mr.RepositoryID && !issue.RepositoryIDs.includes(mr.RepositoryID)) {
        issue.RepositoryIDs.push(mr.RepositoryID);
      }
    }
    if (!issue.RepositoryID && issue.RepositoryIDs.length > 0) {
      issue.RepositoryID = issue.RepositoryIDs[0];
    }
    if (!issue.Completed() && (issue.Status ?? "").toLowerCase() !== "in_review") {
      issue.Status = "in_review";
    }
  });
};

/**
 * 在项目已注册仓库列表中查找与 MR 项目键（`team/repo` 或 `github:owner/repo`）匹配的仓库。
 *
 * @param {Array<Object>} repos 仓库列表。
 * @param {string} project MR 项目键。
 * @returns {[Repository, boolean]} `[repo, found]` 元组。
 */
function repositoryForMRProject(repos, project) {
  const lower = (project ?? "").toLowerCase();
  for (const r of repos ?? []) {
    for (const raw of [r.CloneURL, r.WebURL]) {
      const [info, ok] = ParseRepositoryURL(raw);
      if (ok && (info.Project ?? "").toLowerCase() === lower) {
        return [r, true];
      }
    }
  }
  return [new Repository(), false];
}

/**
 * 在轮次保存后将本轮模型 Token 用量累加至对话工作区，并补齐首次对话与工作区需求的关联。
 *
 * @param {Object} d 依赖集合（`deps`）。
 * @param {Object | null} s 当前工具会话（`AgentToolSession`）。
 * @param {string} model 模型标识。
 * @param {Object | null} usage 本轮累计用量（`domain.TokenUsage`）。
 * @returns {void} 无返回值。
 */
function attributeConversationUsage(d, s, model, usage) {
  if (s == null) {
    return;
  }
  const runID = s.conversationWorkspace();
  if (!runID) {
    return;
  }
  if (usage != null) {
    try {
      d.repo.AddConversationRunUsage(runID, model, usage);
    } catch (err) {
      console.log(`add conversation usage to workspace ${runID}: ${err}`);
    }
  }
  if (s.ChatSessionID === "" || s.ChatOwnerID === 0) {
    return;
  }
  const [run, ok] = d.repo.RunState(runID);
  const issueID = run && run.ExecutionContext ? (run.ExecutionContext.IssueID ?? "").trim() : "";
  if (!ok || !run.IsWorkspace() || run.ExecutionContext.ProjectID !== s.ProjectID || issueID === "") {
    return;
  }
  const [conv, convOK] = d.repo.AssistantSession(s.ChatOwnerID, s.ChatSessionID);
  if (!convOK || conv.IssueID !== "") {
    return;
  }
  try {
    d.repo.LinkAssistantSessionIssue(s.ChatOwnerID, s.ChatSessionID, issueID);
  } catch (err) {
    console.log(`link conversation ${s.ChatSessionID} to its requirement ${issueID}: ${err}`);
  }
}

module.exports = {
  conversationRequirement,
  conversationRequirementIssue,
  repositoryForMRProject,
  attributeConversationUsage,
};
