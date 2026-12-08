"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_session_runs.go
 * 职责边界：为共享 SOP 运行会话批量或单条装配侧栏展示元数据（DisplayTitle、RunStatus、
 * RunStatusLabel、SOPName、MessageCount），并对同名派生标题按 SOP 名、开始时间与秒级逐步消歧。
 */

const { AssistantSession, AssistantParticipant } = require("../domain/assistant.js");
const { RunKindWorkspace, ConversationWorkspaceWorkflowID } = require("../domain/run.js");
const { FreeCollaborationWorkflowID } = require("../domain/group_plan.js");
const { SidebarIssue } = require("../repo/assistant_run_meta.js");

const runHeadlineRunes = 60;

/**
 * 附带侧栏运行状态与展示标题的会话视图结构。
 */
class runSessionView extends AssistantSession {
  /**
   * 构造侧栏会话视图对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    super(init);
    this.DisplayTitle = init.DisplayTitle || "";
    this.RunStatus = init.RunStatus || "";
    this.RunStatusLabel = init.RunStatusLabel || "";
    this.SOPName = init.SOPName || "";
    this.MessageCount = init.MessageCount !== undefined ? init.MessageCount : null;
  }
}

/**
 * 判断会话是否为共享 SOP 运行的主讨论（排除 `sop-branch-` 分支）。
 * @param {AssistantSession} item 会话对象。
 * @returns {boolean} 是否为共享 SOP 主讨论。
 */
function rootRunConversation(item) {
  return Boolean(item && item.Shared && (item.RunID || "").trim() !== "" && !(item.ID || "").startsWith("sop-branch-"));
}

/**
 * 通过三次批量查询为整个历史会话列表装配运行展示元数据并消除重名标题歧义。
 * @param {object} st 仓储 Store。
 * @param {AssistantSession[]} items 原始会话列表。
 * @returns {runSessionView[]} 装饰后的会话视图数组。
 */
function decorateRunSessions(st, items) {
  const views = [];
  const runIDs = [];
  const sessionIDs = [];
  for (const item of items || []) {
    if (!rootRunConversation(item)) {
      continue;
    }
    runIDs.push(item.RunID);
    sessionIDs.push(item.ID);
  }
  const metas = st.SidebarRunMetas(runIDs) || {};
  const counts = st.AssistantSessionMessageCounts(sessionIDs) || {};
  const issueIDs = [];
  for (const meta of Object.values(metas)) {
    const id = (meta.IssueID || "").trim();
    if (id !== "") {
      issueIDs.push(id);
    }
  }
  const issues = st.IssueSidebarIdentities(issueIDs) || {};
  for (const item of items || []) {
    const view = new runSessionView(item);
    if (metas[item.RunID] && rootRunConversation(item)) {
      const meta = metas[item.RunID];
      const counted = Object.prototype.hasOwnProperty.call(counts, item.ID);
      applyRunSessionMeta(view, meta, issues[meta.IssueID] || new SidebarIssue(), counted ? counts[item.ID] : 0, counted);
    }
    views.push(view);
  }
  disambiguateRunTitles(views, metas);
  return views;
}

/**
 * 当多条自动派生标题重复时，依次追加 SOP 简称、开始时间（分）与秒级时间进行消歧。
 * @param {runSessionView[]} views 视图列表。
 * @param {object} metas runID -> SidebarRunMeta 映射。
 * @returns {void} 无返回值。
 */
function disambiguateRunTitles(views, metas) {
  const derived = (v) => v.DisplayTitle !== "" && !v.TitleEdited && !v.TitleGenerated;
  const withPart = (title, part) => {
    if (!part || title.includes(part)) {
      return title;
    }
    return `${title} · ${part}`;
  };
  const steps = [
    (title, m) => (m && sopRun(m) ? withPart(title, shortWorkflowName(m.WorkflowName)) : title),
    (title, m) => (m ? withPart(title, runStartedLabel(m.CreatedAt)) : title),
    (title, m) => {
      if (!m) return title;
      const minute = runStartedLabel(m.CreatedAt);
      if (minute === "" || !title.endsWith(minute)) {
        return title;
      }
      return title.slice(0, title.length - minute.length) + formatCNDateTime(m.CreatedAt, true);
    },
  ];
  for (const step of steps) {
    const taken = {};
    for (const v of views) {
      if (derived(v)) {
        taken[v.DisplayTitle] = (taken[v.DisplayTitle] || 0) + 1;
      }
    }
    for (const v of views) {
      if (derived(v) && taken[v.DisplayTitle] > 1) {
        v.DisplayTitle = step(v.DisplayTitle, metas[v.RunID]);
      }
    }
  }
}

/**
 * 为单条通过 URL 打开的会话装配与侧栏一致的展示元数据。
 * @param {object} st 仓储 Store。
 * @param {AssistantSession} item 会话对象。
 * @returns {runSessionView} 装饰后的单会话视图。
 */
function decorateRunSessionView(st, item) {
  const view = new runSessionView(item);
  if (!rootRunConversation(item)) {
    return view;
  }
  const metas = st.SidebarRunMetas([item.RunID]) || {};
  const counts = st.AssistantSessionMessageCounts([item.ID]) || {};
  const meta = metas[item.RunID];
  if (!meta) {
    return view;
  }
  let issue = new SidebarIssue();
  const issueID = (meta.IssueID || "").trim();
  if (issueID !== "") {
    const map = st.IssueSidebarIdentities([issueID]) || {};
    if (map[issueID]) {
      issue = map[issueID];
    }
  }
  const counted = Object.prototype.hasOwnProperty.call(counts, item.ID);
  applyRunSessionMeta(view, meta, issue, counted ? counts[item.ID] : 0, counted);
  return view;
}

/**
 * 将运行元数据与关联需求信息写入 runSessionView。
 * @param {runSessionView} view 目标视图对象。
 * @param {object} meta 运行元数据（repo.SidebarRunMeta）。
 * @param {object} issue 需求摘要（repo.SidebarIssue）。
 * @param {number} messageCount 消息条数。
 * @param {boolean} counted 是否成功统计消息条数。
 * @returns {void} 无返回值。
 */
function applyRunSessionMeta(view, meta, issue, messageCount, counted) {
  const m = { ...meta };
  if (sopRun(m)) {
    view.RunStatus = m.Status;
    view.RunStatusLabel = runSessionStatusLabel(m.Status);
    view.SOPName = shortWorkflowName(m.WorkflowName);
  } else {
    m.WorkflowName = "";
  }
  if (counted) {
    view.MessageCount = messageCount;
  }
  if (!view.TitleEdited && !view.TitleGenerated) {
    view.DisplayTitle = sopRun(m) ? runSessionDisplayTitle(m, issue) : runTaskTitle(m, issue);
  }
  if (!view.Participants || view.Participants.length === 0) {
    if (m.ResponsibleUserID) {
      view.Participants = [new AssistantParticipant({ ID: m.ResponsibleUserID })];
    } else if (view.UserID) {
      view.Participants = [new AssistantParticipant({ ID: view.UserID })];
    }
  }
}

/**
 * 判断运行元数据是否代表真正的 SOP 运行（排除工作区、自由协作与对话工作区）。
 * @param {object} meta 运行元数据。
 * @returns {boolean} 是否为 SOP 运行。
 */
function sopRun(meta) {
  return (
    meta.Kind !== RunKindWorkspace &&
    meta.WorkflowID !== FreeCollaborationWorkflowID &&
    meta.WorkflowID !== ConversationWorkspaceWorkflowID
  );
}

/**
 * 生成 SOP 运行会话的展示标题（优先需求/任务标题，其次 SOP 简称 + 启动时间）。
 * @param {object} meta 运行元数据。
 * @param {object} issue 需求摘要。
 * @returns {string} 展示标题。
 */
function runSessionDisplayTitle(meta, issue) {
  const title = runTaskTitle(meta, issue);
  if (title !== "") {
    return title;
  }
  const sop = shortWorkflowName(meta.WorkflowName) || "SOP 运行";
  const started = runStartedLabel(meta.CreatedAt);
  return started !== "" ? `${sop} · ${started}` : sop;
}

/**
 * 提取运行关联的需求标题（带 `#编号`）或启动输入首行。
 * @param {object} meta 运行元数据。
 * @param {object} issue 需求摘要。
 * @returns {string} 任务标题或空字符串。
 */
function runTaskTitle(meta, issue) {
  const title = runHeadline(issue && issue.Title);
  if (title !== "") {
    return issue && issue.Number > 0 ? `#${issue.Number} ${title}` : title;
  }
  return runHeadline(meta && meta.Input);
}

/**
 * 提取多行文本中的首个非空行，去除 Markdown 标记并截断至侧栏展示长度。
 * @param {string} text 原始文本。
 * @returns {string} 单行摘要标题。
 */
function runHeadline(text) {
  for (let line of String(text || "").split("\n")) {
    line = line.trim().replace(/^[#>*-•· \t]+/, "");
    line = line.replace(/\*\*/g, "").trim().replace(/\s+/g, " ");
    if (line === "") {
      continue;
    }
    const runes = [...line];
    if (runes.length > runHeadlineRunes) {
      line = runes.slice(0, runHeadlineRunes).join("").trim() + "…";
    }
    return line;
  }
  return "";
}

/**
 * 将时间格式化为中文可读标签（如 `"10月22日 17:36"` 或含秒）。
 * @param {Date|string|null} t 时间值。
 * @param {boolean} withSeconds 是否包含秒。
 * @returns {string} 格式化时间文本。
 */
function formatCNDateTime(t, withSeconds) {
  if (!t) {
    return "";
  }
  const d = t instanceof Date ? t : new Date(t);
  if (Number.isNaN(d.getTime())) {
    return "";
  }
  // 东八区（UTC+8）展示格式，与 assistantClock（Asia/Shanghai）保持一致。
  const cn = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  const m = cn.getUTCMonth() + 1;
  const day = cn.getUTCDate();
  const hh = String(cn.getUTCHours()).padStart(2, "0");
  const mm = String(cn.getUTCMinutes()).padStart(2, "0");
  if (!withSeconds) {
    return `${m}月${day}日 ${hh}:${mm}`;
  }
  const ss = String(cn.getUTCSeconds()).padStart(2, "0");
  return `${m}月${day}日 ${hh}:${mm}:${ss}`;
}

/**
 * 返回运行开始时间的“M月D日 HH:MM”格式标签。
 * @param {Date|string|null} t 开始时间。
 * @returns {string} 时间标签；无效时间返回空字符串。
 */
function runStartedLabel(t) {
  return formatCNDateTime(t, false);
}

/**
 * 去除工作流名称尾部的平台后缀与 ` SOP` 后缀。
 * @param {string} name 原始工作流名。
 * @returns {string} 精简后的工作流名。
 */
function shortWorkflowName(name) {
  let out = (name || "").trim();
  for (const suffix of ["（LoopForge）", "(LoopForge)"]) {
    if (out.endsWith(suffix)) {
      out = out.slice(0, out.length - suffix.length).trim();
    }
  }
  if (out.endsWith(" SOP")) {
    out = out.slice(0, out.length - " SOP".length).trim();
  }
  return out;
}

/**
 * 将运行状态枚举映射为侧栏中文标签。
 * @param {string} status 运行状态。
 * @returns {string} 中文状态标签。
 */
function runSessionStatusLabel(status) {
  switch (status) {
    case "running":
      return "运行中";
    case "waiting":
      return "待处理";
    case "succeeded":
      return "已完成";
    case "failed":
      return "运行失败";
    case "cancelled":
      return "已取消";
    case "pending":
    case "queued":
      return "排队中";
    default:
      return "";
  }
}

module.exports = {
  runSessionView,
  rootRunConversation,
  decorateRunSessions,
  disambiguateRunTitles,
  decorateRunSessionView,
  applyRunSessionMeta,
  sopRun,
  runSessionDisplayTitle,
  runTaskTitle,
  runHeadlineRunes,
  runHeadline,
  runStartedLabel,
  shortWorkflowName,
  runSessionStatusLabel,
};
