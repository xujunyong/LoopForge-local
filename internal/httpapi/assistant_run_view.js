"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_run_view.go
 * 职责边界：将原始庞大的 Run / Run[] 载荷裁剪为面向 AI 助手的精简诊断视图（assistantRunView /
 * assistantRunBrief），保留失败节点、人工门禁原因、工作区准备阶段故障与凭据修复步骤指引。
 */

const { Run } = require("../domain/run.js");
const { ApprovalWaitReason } = require("../domain/approval_reason.js");
const { WorkflowNode } = require("../domain/workflow.js");

const assistantRunListLimit = 30;
const assistantRunErrorLimit = 1500;
const assistantRunOutputTail = 1200;
const assistantRunBriefTail = 240;

/**
 * 凭据修复指引结构。
 */
class assistantCredentialFix {
  /**
   * 构造凭据修复指引对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.Field = init.Field || "";
    this.Label = init.Label || "";
    this.Owner = init.Owner || "";
    this.Settings = init.Settings || "";
    this.HelpURL = init.HelpURL || "";
    this.Steps = Array.isArray(init.Steps) ? init.Steps : [];
  }
}

/**
 * 运行中的单个问题条目（失败或等待人工确认）。
 */
class assistantRunProblem {
  /**
   * 构造问题条目对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.NodeID = init.NodeID || "";
    this.NodeName = init.NodeName || "";
    this.Kind = init.Kind || "";
    this.Reason = init.Reason || "";
    this.Credential = init.Credential || null;
  }
}

/**
 * 面向助手裁剪后的单节点状态视图。
 */
class assistantRunNodeView {
  /**
   * 构造节点视图对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.ID = init.ID || "";
    this.Name = init.Name || "";
    this.Type = init.Type || "";
    this.Status = init.Status || "";
    this.Attempt = init.Attempt || 0;
    this.ReworkCount = init.ReworkCount || 0;
    this.Model = init.Model || "";
    this.Error = init.Error || "";
    this.Feedback = init.Feedback || "";
    this.Gate = init.Gate || null;
    this.OutputTail = init.OutputTail || "";
    this.StartedAt = init.StartedAt || null;
    this.FinishedAt = init.FinishedAt || null;
  }
}

/**
 * 运行关联的仓库精简信息。
 */
class assistantRunRepository {
  /**
   * 构造仓库摘要对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.Name = init.Name || "";
    this.CloneURL = init.CloneURL || "";
    this.BaseBranch = init.BaseBranch || "";
    this.WorkBranch = init.WorkBranch || "";
  }
}

/**
 * 面向助手裁剪后的单条运行详情视图。
 */
class assistantRunView {
  /**
   * 构造运行详情视图对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.ID = init.ID || "";
    this.WorkflowID = init.WorkflowID || "";
    this.WorkflowName = init.WorkflowName || "";
    this.Status = init.Status || "";
    this.AdmissionState = init.AdmissionState || "";
    this.CancelRequested = Boolean(init.CancelRequested);
    this.PauseRequested = Boolean(init.PauseRequested);
    this.ResponsibleUser = init.ResponsibleUser || "";
    this.ExecutionContext = init.ExecutionContext || {};
    this.Input = init.Input || "";
    this.Repositories = Array.isArray(init.Repositories) ? init.Repositories : [];
    this.Problems = Array.isArray(init.Problems) ? init.Problems : [];
    this.Nodes = Array.isArray(init.Nodes) ? init.Nodes : [];
    this.RecentEvents = Array.isArray(init.RecentEvents) ? init.RecentEvents : [];
    this.Usage = init.Usage || {};
    this.ArtifactCount = init.ArtifactCount || 0;
    this.CreatedAt = init.CreatedAt || null;
    this.UpdatedAt = init.UpdatedAt || null;
    this.Note = init.Note || "";
  }
}

/**
 * 面向助手的运行列表摘要条目。
 */
class assistantRunBrief {
  /**
   * 构造运行摘要条目对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.ID = init.ID || "";
    this.WorkflowName = init.WorkflowName || "";
    this.Status = init.Status || "";
    this.IssueID = init.IssueID || "";
    this.IssueNumber = init.IssueNumber || 0;
    this.Progress = init.Progress || "";
    this.Active = Array.isArray(init.Active) ? init.Active : [];
    this.Problems = Array.isArray(init.Problems) ? init.Problems : [];
    this.CreatedAt = init.CreatedAt || null;
    this.UpdatedAt = init.UpdatedAt || null;
  }
}

/**
 * 常见凭据类报错的识别规则与用户修复步骤表。
 */
const assistantCredentialRules = [
  {
    field: "codexApiKey",
    label: "Codex API Key",
    rule: /Codex[^。\n]{0,16}API Key/i,
    help: "",
    steps: [
      "到 LoopForge「个人配置 → Codex API Key」填写 Key（及 Base URL）并保存，或把执行机器的认证方式切回本机登录",
      "回到运行重试失败节点",
    ],
  },
  {
    field: "claudeCodeApiKey",
    label: "Claude Code API Key",
    rule: /Claude Code[^。\n]{0,16}API Key/i,
    help: "",
    steps: [
      "到 LoopForge「个人配置 → Claude Code API Key」填写 Key（及 Base URL）并保存，或把执行机器的认证方式切回本机登录",
      "回到运行重试失败节点",
    ],
  },
  {
    field: "codeBuddyApiKey",
    label: "CodeBuddy API Key",
    rule: /CodeBuddy[^。\n]{0,20}(API Key|Key|凭据)|拒绝了你的 API Key/i,
    help: "https://www.codebuddy.ai/profile/keys",
    steps: [
      "确认 CodeBuddy 账号所在站点并在该站点创建 API Key：国际站 https://www.codebuddy.ai/profile/keys ，国内站 https://copilot.tencent.com/profile/ ，iOA https://tencent.sso.copilot.tencent.com/profile/keys",
      "到 LoopForge「个人配置 → CodeBuddy API Key」选择同一网络环境，粘贴 Key 并保存；DeepSeek、OpenAI 等第三方模型的 Key 不能用作 CodeBuddy Key",
      "回到运行重试失败节点",
    ],
  },
  {
    field: "gitSshKey",
    label: "Git SSH 密钥",
    rule: /Git SSH (密钥|私钥)/,
    help: "",
    steps: [
      "把公钥添加到代码托管账号，并按需授予仓库写权限",
      "到 LoopForge「个人配置 → Git SSH 密钥」为该主机添加无口令私钥，同一主机的仓库自动共用",
      "请管理员信任仓库的 SSH 主机，然后重试",
    ],
  },
  {
    field: "gitToken",
    label: "GitHub Git Token",
    rule: /Git Token|工蜂[^。\n]{0,12}令牌|could not read Username|Authentication failed|HTTP Basic: Access denied|terminal prompts disabled|requested URL returned error: 40[13]/i,
    help: "https://github.com/settings/tokens",
    steps: [
      "打开 GitHub「Settings → Developer settings → Personal access tokens」新建令牌",
      "为目标仓库授予 Contents 和 Pull requests 的读写权限，创建后立即复制 token",
      "到 LoopForge「个人配置 → GitHub Git Token」粘贴，点「校验」，通过后自动保存",
      "回到运行重试失败节点",
    ],
  },
];

const workspacePreparationStages = [
  { key: "clone", name: "克隆仓库" },
  { key: "image", name: "构建沙箱镜像" },
  { key: "preparation", name: "工作区准备脚本" },
];

/**
 * 根据错误文本匹配对应的凭据修复指引。
 * @param {string} text 错误文本。
 * @param {string} owner 运行责任人登录名。
 * @returns {assistantCredentialFix|null} 匹配到的修复指引或 null。
 */
function assistantCredentialProblem(text, owner) {
  if (!(text || "").trim()) {
    return null;
  }
  for (const item of assistantCredentialRules) {
    if (item.rule.test(text)) {
      return new assistantCredentialFix({
        Field: item.field,
        Label: item.label,
        Owner: owner,
        Settings: "个人配置 → " + item.label,
        HelpURL: item.help,
        Steps: item.steps,
      });
    }
  }
  return null;
}

/**
 * 查询运行记录责任人的登录名。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} run 运行记录（domain.Run）。
 * @returns {string} 责任人登录名或空字符串。
 */
function assistantRunOwner(run) {
  if (!this || !this.deps || !this.repo || !run || !run.ExecutionContext || run.ExecutionContext.ResponsibleUserID <= 0) {
    return "";
  }
  const [user, ok] = this.repo.User(run.ExecutionContext.ResponsibleUserID);
  if (ok) {
    return (user.LoginName || "").trim();
  }
  return "";
}

/**
 * 对 runs_get / runs_list / issues_runs_list 的返回体进行精简重构，其余操作原样透传。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {string} op 平台操作名。
 * @param {Buffer|string} body 原始响应体。
 * @returns {Buffer|string} 重构后的 JSON 字节/字符串或原始 body。
 */
function assistantRunResult(op, body) {
  const rawStr = Buffer.isBuffer(body) ? body.toString("utf8") : String(body || "");
  if (op === "runs_get") {
    try {
      const parsed = JSON.parse(rawStr);
      const run = new Run(parsed);
      if (run.ID === "") {
        return body;
      }
      return Buffer.from(JSON.stringify(this.assistantRunDetail(run)), "utf8");
    } catch (_) {
      return body;
    }
  }
  if (op === "runs_list" || op === "issues_runs_list") {
    try {
      const parsed = JSON.parse(rawStr);
      if (!Array.isArray(parsed)) {
        return body;
      }
      const runs = parsed.map((item) => new Run(item));
      runs.sort((a, b) => new Date(b.UpdatedAt || 0).getTime() - new Date(a.UpdatedAt || 0).getTime());
      const shown = runs.slice(0, assistantRunListLimit);
      const items = shown.map((run) => this.assistantRunBrief(run));
      return Buffer.from(
        JSON.stringify({
          total: runs.length,
          shown: items.length,
          runs: items,
          note: "按更新时间倒序的摘要；problems 是失败或等待确认的节点及原因。要看某条运行的完整诊断（节点错误、门禁原因、凭证修复步骤）请调用 runs_get。",
        }),
        "utf8"
      );
    } catch (_) {
      return body;
    }
  }
  return body;
}

/**
 * 构建单条运行的精简诊断详情视图。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {Run} run 运行对象。
 * @returns {assistantRunView} 精简详情视图。
 */
function assistantRunDetail(run) {
  const { truncateRunes } = require("./assistant.js");
  const owner = this.assistantRunOwner(run);
  const view = new assistantRunView({
    ID: run.ID,
    WorkflowID: run.WorkflowID,
    WorkflowName: run.WorkflowSnapshot ? run.WorkflowSnapshot.Name : "",
    Status: run.Status,
    AdmissionState: run.AdmissionState,
    CancelRequested: run.CancelRequested,
    PauseRequested: run.PauseRequested,
    ResponsibleUser: owner,
    ExecutionContext: run.ExecutionContext,
    Input: truncateRunes(run.Input, 800),
    Usage: run.Usage,
    ArtifactCount: run.ArtifactCount,
    CreatedAt: run.CreatedAt,
    UpdatedAt: run.UpdatedAt,
    Note: "已省略 workflowSnapshot 等大字段。problems 列出失败 / 等待人工确认的节点与原因；credential 表示需要运行责任人本人配置的个人凭证及步骤。节点执行日志用 runs_logs_list，遥测用 runs_telemetry_list。",
  });
  for (const rc of run.RepositoryContexts()) {
    view.Repositories.push(
      new assistantRunRepository({
        Name: rc.Name,
        CloneURL: rc.CloneURL,
        BaseBranch: repositoryBaseBranchName(rc),
        WorkBranch: rc.WorkBranch,
      })
    );
  }
  const problemsMap = {};
  for (const item of assistantRunProblems(run, owner, assistantRunErrorLimit)) {
    problemsMap[item.NodeID] = true;
    view.Problems.push(item);
  }
  for (const id of assistantRunNodeOrder(run)) {
    const node = run.Nodes && run.Nodes[id];
    const def = assistantRunNodeDefinition(run, id);
    const item = new assistantRunNodeView({ ID: id, Name: def.Name, Type: def.Type, Status: "pending" });
    if (node) {
      item.Status = node.Status;
      item.Attempt = node.Attempt;
      item.ReworkCount = node.ReworkCount;
      item.Model = node.Model;
      item.Error = truncateRunes(node.Error, assistantRunErrorLimit);
      item.Feedback = truncateRunes(node.Feedback, 600);
      item.Gate = assistantGateView(node.GateResult);
      const tail = problemsMap[id] ? assistantRunOutputTail : assistantRunBriefTail;
      item.OutputTail = tailRunes(node.Output, tail);
      if (node.StartedAt) {
        item.StartedAt = node.StartedAt;
      }
      if (node.FinishedAt) {
        item.FinishedAt = node.FinishedAt;
      }
    }
    view.Nodes.push(item);
  }
  if (run.Events && run.Events.length > 0) {
    view.RecentEvents = run.Events.slice(Math.max(0, run.Events.length - 8));
  }
  return view;
}

/**
 * 构建单条运行的列表摘要条目。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {Run} run 运行对象。
 * @returns {assistantRunBrief} 运行摘要对象。
 */
function assistantRunBriefView(run) {
  const brief = new assistantRunBrief({
    ID: run.ID,
    WorkflowName: run.WorkflowSnapshot ? run.WorkflowSnapshot.Name : "",
    Status: run.Status,
    IssueID: run.ExecutionContext ? run.ExecutionContext.IssueID : "",
    IssueNumber: run.ExecutionContext ? run.ExecutionContext.IssueNumber : 0,
    CreatedAt: run.CreatedAt,
    UpdatedAt: run.UpdatedAt,
  });
  const order = assistantRunNodeOrder(run);
  let done = 0;
  for (const id of order) {
    const node = run.Nodes && run.Nodes[id];
    if (!node) {
      continue;
    }
    if (node.Status === "succeeded" || node.Status === "skipped") {
      done++;
    } else if (node.Status === "running" || node.Status === "waiting_approval") {
      const name = assistantRunNodeDefinition(run, id).Name || id;
      brief.Active.push(`${name}（${node.Status}）`);
    }
  }
  brief.Progress = `${done}/${order.length}`;
  if (run.Status !== "succeeded" && run.Status !== "canceled" && run.Status !== "cancelled") {
    brief.Problems = assistantRunProblems(run, this.assistantRunOwner(run), 300);
  }
  return brief;
}

/**
 * 提取运行中所有需要关注的失败节点、人工审批等待节点及工作区准备阶段错误。
 * @param {Run} run 运行对象。
 * @param {string} owner 责任人登录名。
 * @param {number} limit 原因文本截断上限。
 * @returns {assistantRunProblem[]} 问题列表。
 */
function assistantRunProblems(run, owner, limit) {
  const { truncateRunes } = require("./assistant.js");
  const out = [];
  for (const id of assistantRunNodeOrder(run)) {
    const node = run.Nodes && run.Nodes[id];
    if (!node) {
      continue;
    }
    const def = assistantRunNodeDefinition(run, id);
    const name = def.Name || id;
    if (node.Status === "failed") {
      let reason = (node.Error || "").trim();
      if (reason === "" && node.GateResult) {
        reason = (node.GateResult.Reason || "").trim();
      }
      if (reason === "") {
        reason = "节点失败但没有记录错误，请用 runs_logs_list 查看执行日志";
      }
      out.push(
        new assistantRunProblem({
          NodeID: id,
          NodeName: name,
          Kind: "failed",
          Reason: truncateRunes(reason, limit),
          Credential: assistantCredentialProblem(reason, owner),
        })
      );
    } else if (node.Status === "waiting_approval") {
      let reason = "";
      if (node.GateResult) {
        reason = nonEmpty(node.GateResult.Reason, node.GateResult.ActionRequired).join("；需要处理：").trim();
      }
      if (reason === "") {
        const trimmed = (node.Error || "").trim();
        reason = trimmed.startsWith("agent requested human confirmation:")
          ? trimmed.slice("agent requested human confirmation:".length).trim()
          : trimmed;
      }
      if (reason === "" && def.Type === "approval") {
        reason = ApprovalWaitReason(run, id);
      }
      if (reason === "") {
        reason = "等待人工确认";
      }
      out.push(
        new assistantRunProblem({
          NodeID: id,
          NodeName: name,
          Kind: "waiting_approval",
          Reason: truncateRunes(reason, limit),
          Credential: assistantCredentialProblem(reason, owner),
        })
      );
    }
  }
  if (typeof run.IsWorkspace === "function" && run.IsWorkspace()) {
    out.push(...workspacePreparationProblems(run, owner, limit));
  }
  if (out.length === 0 && run.Status === "failed") {
    let reason = "运行失败，但没有节点记录错误";
    for (let i = (run.Events || []).length - 1; i >= 0; i--) {
      const msg = (run.Events[i].Message || "").trim();
      if (msg !== "") {
        reason = msg;
        break;
      }
    }
    out.push(
      new assistantRunProblem({
        Kind: "failed",
        Reason: truncateRunes(reason, limit),
        Credential: assistantCredentialProblem(reason, owner),
      })
    );
  }
  return out;
}

/**
 * 汇总对话工作区在准备阶段（克隆、镜像构建、准备脚本）最近一次失败的阶段记录。
 * @param {Run} run 运行对象。
 * @param {string} owner 责任人登录名。
 * @param {number} limit 截断上限。
 * @returns {assistantRunProblem[]} 准备阶段问题列表。
 */
function workspacePreparationProblems(run, owner, limit) {
  const { truncateRunes } = require("./assistant.js");
  const failed = {};
  for (const event of run.Events || []) {
    if (!event.Type || !event.Type.startsWith("workspace.")) {
      continue;
    }
    const rest = event.Type.slice("workspace.".length);
    const dot = rest.indexOf(".");
    if (dot < 0) {
      continue;
    }
    const stage = rest.slice(0, dot);
    const kind = rest.slice(dot + 1);
    if (kind === "failed") {
      failed[stage] = (event.Message || "").trim();
    } else if (kind === "started" || kind === "completed") {
      delete failed[stage];
    }
  }
  const out = [];
  for (const stage of workspacePreparationStages) {
    if (!(stage.key in failed)) {
      continue;
    }
    const reason = failed[stage.key] || `${stage.name}失败`;
    out.push(
      new assistantRunProblem({
        NodeName: stage.name,
        Kind: "failed",
        Reason: truncateRunes(reason, limit),
        Credential: assistantCredentialProblem(reason, owner),
      })
    );
  }
  return out;
}

/**
 * 返回运行节点的稳定展示顺序（先按工作流快照定义顺序，再按字典序追加快照外节点）。
 * @param {Run} run 运行对象。
 * @returns {string[]} 节点 ID 列表。
 */
function assistantRunNodeOrder(run) {
  const seen = {};
  const order = [];
  for (const node of (run.WorkflowSnapshot && run.WorkflowSnapshot.Nodes) || []) {
    if (node.ID && !seen[node.ID]) {
      seen[node.ID] = true;
      order.push(node.ID);
    }
  }
  const extra = [];
  for (const id of Object.keys(run.Nodes || {})) {
    if (!seen[id]) {
      extra.push(id);
    }
  }
  extra.sort();
  return [...order, ...extra];
}

/**
 * 从工作流快照中查找指定 ID 的节点定义。
 * @param {Run} run 运行对象。
 * @param {string} id 节点 ID。
 * @returns {WorkflowNode} 节点定义对象。
 */
function assistantRunNodeDefinition(run, id) {
  for (const node of (run.WorkflowSnapshot && run.WorkflowSnapshot.Nodes) || []) {
    if (node.ID === id) {
      return node;
    }
  }
  return new WorkflowNode({ ID: id });
}

/**
 * 裁剪门禁结果中的冗长原因、行动项、摘要与证据列表（最多保留 6 条 finding）。
 * @param {object|null} gate 原始门禁结果。
 * @returns {object|null} 裁剪后的门禁结果副本。
 */
function assistantGateView(gate) {
  const { truncateRunes } = require("./assistant.js");
  if (!gate) {
    return null;
  }
  const out = {
    ...gate,
    Reason: truncateRunes(gate.Reason || "", 800),
    ActionRequired: truncateRunes(gate.ActionRequired || "", 600),
    Summary: truncateRunes(gate.Summary || "", 600),
  };
  const findings = (out.Findings || []).slice(0, 6).map((finding) => ({
    ...finding,
    Evidence: truncateRunes(finding.Evidence || "", 200),
  }));
  out.Findings = findings;
  return out;
}

/**
 * 返回仓库上下文的基础分支名（优先 BaseBranch，其次 DefaultBranch）。
 * @param {object} rc 仓库上下文对象。
 * @returns {string} 分支名。
 */
function repositoryBaseBranchName(rc) {
  const branch = (rc && rc.BaseBranch ? rc.BaseBranch : "").trim();
  if (branch !== "") {
    return branch;
  }
  return (rc && rc.DefaultBranch ? rc.DefaultBranch : "").trim();
}

/**
 * 保留字符串末尾最多 max 个 Unicode 字符，超出时在头部添加省略号。
 * @param {string} text 原始文本。
 * @param {number} max 最大字符数。
 * @returns {string} 截取后的尾部文本。
 */
function tailRunes(text, max) {
  const runes = [...(text || "").trim()];
  if (runes.length <= max) {
    return runes.join("");
  }
  return "…" + runes.slice(runes.length - max).join("");
}

/**
 * 过滤掉字符串列表中的空白项并返回去首尾空格后的数组。
 * @param {...string} values 字符串参数列表。
 * @returns {string[]} 非空字符串数组。
 */
function nonEmpty(...values) {
  const out = [];
  for (const value of values) {
    const trimmed = (value || "").trim();
    if (trimmed !== "") {
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * 将运行诊断视图方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantRunViewMethods(HandlersClass) {
  HandlersClass.prototype.assistantRunOwner = assistantRunOwner;
  HandlersClass.prototype.assistantRunResult = assistantRunResult;
  HandlersClass.prototype.assistantRunDetail = assistantRunDetail;
  HandlersClass.prototype.assistantRunBrief = assistantRunBriefView;
}

module.exports = {
  assistantRunListLimit,
  assistantRunErrorLimit,
  assistantRunOutputTail,
  assistantRunBriefTail,
  assistantCredentialFix,
  assistantRunProblem,
  assistantRunNodeView,
  assistantRunRepository,
  assistantRunView,
  assistantRunBrief,
  assistantCredentialRules,
  assistantCredentialProblem,
  assistantRunProblems,
  workspacePreparationStages,
  workspacePreparationProblems,
  assistantRunNodeOrder,
  assistantRunNodeDefinition,
  assistantGateView,
  repositoryBaseBranchName,
  tailRunes,
  nonEmpty,
  attachAssistantRunViewMethods,
};
