"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_proposals.go
 * 职责边界：管理主助手主动建议交由 SOP 执行的草稿提案（assistantProposal），包括提案 Schema、
 * 校验与历史决策统计、委派规则上下文拼接、草稿提交前合规审查（vetProposalDrafts）、
 * 用户点击接受/拒绝/静音处理器（decideProposal）以及 3 分钟超时自动接管（expireProposalLater）。
 */

const { AssistantMessage } = require("../domain/assistant.js");
const { AssistantSteer } = require("../domain/assistant_generation.js");
const {
  AssistantProposalAccepted,
  AssistantProposalDeclined,
  AssistantProposalMuted,
  AssistantProposalExpired,
} = require("../domain/assistant_proposal.js");
const { AssistantApprovalAuto, AssistantApprovalAssisted } = require("./assistant_approval.js");

const assistantProposalStart = "start";
const assistantProposalEnd = "end";
const assistantProposalReasonMax = 500;
const assistantNegationWindow = 6;
const assistantProposalDeclinedText = "不走 SOP，这件事由你直接完成。";
const assistantProposalTimeout = 3 * 60 * 1000;
const assistantProposalExpiredText = "SOP 建议超时未确认，这件事由你直接完成。";
const assistantProposalTimeoutTrigger = "proposal_timeout";

const assistantDelegationHeading = "## 自己做、用技能，还是交给角色或 SOP\n";
const assistantDelegationSelf = "- 默认自己做：问答、解释、只读查询、小范围改动，以及用户说了“你来做”“直接改”的事。\n";
const assistantDelegationSkill = "- 技能：任务和某个技能的描述对得上时，先用 Skill 工具加载它，照它的说明做；加载技能不需要用户确认。\n";
const assistantDelegationRole =
  "- 派角色：用户要的整件事就是某个角色的本职（如独立评审、整套测试），且工作量不小；你这轮改了代码，改动碰到资金/积分、并发、鉴权权限、数据迁移或对外接口这类出错代价高的地方，需要评审或测试角色独立复核；有几块互不依赖的工作可以并行。符合时直接用 Agent 工具派给对应的子 Agent，不用征求同意；派发前用一句话告诉用户交给了谁、为什么。\n";
const assistantDelegationRoleCheck =
  "- 收尾检查：回复前看一眼——这轮改了上面说的高风险代码、项目里又有评审或测试角色时，先用 Agent 工具派它独立复核（prompt 写清仓库、改动文件和要重点复核的点），核对它的结论后一起汇报；否则照常回复。\n";
const assistantDelegationSOP =
  "- 走 SOP：用户提的是一条要落到仓库的新需求或新功能（不是修 bug、不是小改动），且项目里有用途对得上的 SOP；用户说“推进/交付/做这个需求”就属于这种。动手实现前先交给 SOP，不要自己做完再说。\n";
const assistantDelegationSOPAuto =
  "当前是完全权限：走 SOP 时直接调用写入工具（需求还没建时用绑定 SOP 的 issues_save，已存在时用 issues_dispatch），在回复里说明交给了哪个 SOP、为什么。\n";
const assistantProposalRules = `用户没 @ SOP、也没点名要走 SOP 或完整流程时，你自己决定交给 SOP 的事是建议，要在 drafts 里提交并带 proposal={reason, timing}：需求还没建时提交绑定 SOP 的 issues_save（body 带 workflowId），这张卡就是建议；需求已存在时提交 issues_dispatch。用户接受后，后续派发就是用户要的操作，不再带 proposal。
- 只说“推进”“交付”“实现这个需求”不算点名。
- timing=start：整件事就该走 SOP、自己做不划算。只做判断所需的少量只读查询，然后立刻提交，不要先做半天再问。确认时限由卡片展示，message 里不要提。
- timing=end：先把自己能做的做完并在 message 里汇报，再把可选的后续 SOP 作为建议提交；用户不点也不影响本轮交付。
- 不要在做到一半时提交建议；每轮最多一个；问答、只读查询和小改动不建议。
- 用户拒绝 timing=start 的建议时，下一轮由你自己完成。
`;

/**
 * 标记主助手主动建议交给 SOP 执行的提案元数据。
 */
class assistantProposal {
  /**
   * 构造提案对象。
   * @param {object} [init={}] 初始字段（Reason、Timing、ExpiresAt）。
   */
  constructor(init = {}) {
    this.Reason = init.Reason || "";
    this.Timing = init.Timing || "";
    this.ExpiresAt = init.ExpiresAt || null;
  }
}

/**
 * 从历史消息中汇总的 SOP 提案决策状态。
 */
class assistantProposalHistory {
  /**
   * 构造提案历史状态对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.Muted = Boolean(init.Muted);
    this.MutedAt = init.MutedAt !== undefined ? init.MutedAt : -1;
    this.DeclinedEnd = Boolean(init.DeclinedEnd);
    this.Accepted = Boolean(init.Accepted);
    this.Declined = init.Declined || {};
  }
}

/**
 * 拒绝 timing=start 提案后返回给前端的后续消息提示结构。
 */
class assistantProposalFollowUp {
  /**
   * 构造后续追问结构。
   * @param {object} [init={}] 初始字段（Text）。
   */
  constructor(init = {}) {
    this.Text = init.Text || "";
  }
}

/**
 * 返回草稿中 proposal 字段的 JSON Schema 定义。
 * @returns {object} JSON Schema 对象。
 */
function assistantProposalSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["reason", "timing"],
    description:
      "走 SOP 的建议：用户没 @ SOP、也没点名要走 SOP 或完整流程，是你自己决定交给 SOP（绑定 SOP 新建需求的 issues_save、issues_dispatch、runs_start）时必填；用户明确要求时不填",
    properties: {
      reason: { type: "string", description: "一句话说明为什么这件事走 SOP 更合适" },
      timing: {
        type: "string",
        enum: [assistantProposalStart, assistantProposalEnd],
        description: "start：整件事走 SOP、你还没开始做；end：你已做完自己的部分，这是可选的后续工作",
      },
    },
  };
}

/**
 * 判断一条草稿是否属于将工作交给 SOP 执行的操作（issues_dispatch、runs_start 或带 workflowId 的新建 issues_save）。
 * @param {object} d 草稿对象（assistantDraft）。
 * @returns {boolean} 是否为 SOP 草稿。
 */
function assistantSOPDraft(d) {
  switch (d.Tool) {
    case "issues_dispatch":
    case "runs_start":
      return true;
    case "issues_save": {
      let body = {};
      try {
        body = JSON.parse(Buffer.isBuffer(d.Body) ? d.Body.toString("utf8") : String(d.Body || "{}"));
      } catch (_) {}
      return !(body && typeof body.id === "string" && body.id.trim() !== "") && assistantProposalTarget(d) !== "";
    }
    default:
      return false;
  }
}

/**
 * 校验并规范化草稿上的 proposal 字段；非 SOP 草稿会自动清空 proposal。
 * @param {object} d 草稿对象（assistantDraft）。
 * @returns {void} 无返回值；timing 或 reason 非法时抛出错误。
 */
function validateAssistantProposal(d) {
  const { truncateRunes } = require("./assistant.js");
  if (d.Proposal && !assistantSOPDraft(d)) {
    d.Proposal = null;
  }
  if (!d.Proposal) {
    return;
  }
  d.Proposal.Reason = truncateRunes((d.Proposal.Reason || "").trim(), assistantProposalReasonMax);
  d.Proposal.Timing = (d.Proposal.Timing || "").trim();
  if (d.Proposal.Timing !== assistantProposalStart && d.Proposal.Timing !== assistantProposalEnd) {
    throw new Error("proposal.timing 只能是 start 或 end");
  }
  if (d.Proposal.Reason === "") {
    throw new Error("proposal.reason 不能为空，用一句话说明为什么走 SOP 更合适");
  }
}

/**
 * 提取 SOP 草稿所指向的目标标识（派发需求 ID 或启动/绑定的 workflowId）。
 * @param {object} d 草稿对象。
 * @returns {string} 目标 ID 字符串。
 */
function assistantProposalTarget(d) {
  const { assistantPathValue } = require("./assistant_write.js"); // 尚未转写的同包文件，保留未来路径
  if (d.Tool === "issues_dispatch") {
    return assistantPathValue(d.Path, "id");
  }
  let body = {};
  try {
    body = JSON.parse(Buffer.isBuffer(d.Body) ? d.Body.toString("utf8") : String(d.Body || "{}"));
  } catch (_) {}
  return typeof body.workflowId === "string" ? body.workflowId.trim() : "";
}

/**
 * 扫描历史消息中的助手草稿，汇总用户对 SOP 提案的接受、拒绝、超时与静音记录。
 * @param {object[]} messages 会话消息数组。
 * @returns {assistantProposalHistory} 提案历史状态。
 */
function proposalHistory(messages) {
  const out = new assistantProposalHistory({ MutedAt: -1, Declined: {} });
  for (let i = 0; i < (messages || []).length; i++) {
    const message = messages[i];
    if (message.Role !== "assistant") {
      continue;
    }
    let reply;
    try {
      reply = JSON.parse(message.Content);
    } catch (_) {
      continue;
    }
    for (const d of (reply && reply.drafts) || []) {
      const proposal = d.proposal || d.Proposal;
      if (!proposal) {
        continue;
      }
      const decision = d.decision || d.Decision || "";
      const saved = Boolean(d.saved || d.Saved);
      const draftObj = {
        Tool: d.tool || d.Tool || "",
        Path: d.path || d.Path,
        Body: typeof d.body === "string" ? d.body : JSON.stringify(d.body || {}),
        Proposal: { Timing: proposal.timing || proposal.Timing || "" },
      };
      switch (decision) {
        case AssistantProposalAccepted:
          out.Accepted = true;
          break;
        case "":
          if (saved) {
            out.Accepted = true;
          }
          break;
        case AssistantProposalMuted:
          out.Muted = true;
          out.MutedAt = i;
        // fallthrough
        case AssistantProposalDeclined:
          out.Accepted = false;
          out.Declined[assistantProposalTarget(draftObj)] = assistantProposalLabel(draftObj);
          out.DeclinedEnd = out.DeclinedEnd || draftObj.Proposal.Timing === assistantProposalEnd;
          break;
        case AssistantProposalExpired:
          out.Accepted = false;
          out.Declined[assistantProposalTarget(draftObj)] = assistantProposalLabel(draftObj);
          break;
      }
    }
  }
  return out;
}

/**
 * 构造提案目标的人类可读中文标签。
 * @param {object} d 草稿对象。
 * @returns {string} 提案标签文本。
 */
function assistantProposalLabel(d) {
  if (d.Tool === "issues_dispatch") {
    return "派发需求 " + assistantProposalTarget(d) + " 的 SOP";
  }
  return "启动 SOP " + assistantProposalTarget(d);
}

/**
 * 根据用户偏好、审批模式、项目 SOP 存在性与历史决策，拼装委派角色/SOP 的提示词上下文。
 * @param {object} req 请求对象（assistantRequest）。
 * @param {object} prefs 用户偏好设置（domain.AssistantPreferences）。
 * @param {string} mode 当前审批模式。
 * @param {boolean} hasSOP 当前项目是否存在 SOP。
 * @returns {string} 委派上下文提示词。
 */
function delegationContext(req, prefs, mode, hasSOP) {
  if (!(req.ProjectID || "").trim()) {
    return "";
  }
  let out = "";
  if (prefs.ProactiveRoles || prefs.ProactiveSOPs) {
    out += assistantDelegationHeading + assistantDelegationSelf + assistantDelegationSkill;
    if (prefs.ProactiveRoles) {
      out += assistantDelegationRole + assistantDelegationRoleCheck;
    }
    if (prefs.ProactiveSOPs) {
      out += assistantDelegationSOP;
      if (mode === AssistantApprovalAuto) {
        out += assistantDelegationSOPAuto;
      }
    }
  }
  if (mode === AssistantApprovalAuto || !hasSOP) {
    return out;
  }
  if (mode === AssistantApprovalAssisted) {
    out += "## 交给 SOP 的审批方式\n";
    out +=
      "当前是帮我批准：你自己决定走 SOP 时直接调用写入工具（需求还没建时用绑定 SOP 的 issues_save，已存在时用 issues_dispatch），由独立 AI 审查这件事是否该走 SOP 并直接裁决，无需提交草稿卡片；若被拒绝，按拒绝原因调整或直接自己处理。\n";
    return out;
  }
  out += "## 交给 SOP 前先征得同意\n";
  out += assistantProposalRules;
  const history = proposalHistory(req.Messages);
  if (history.Muted) {
    out += "用户已在本会话关闭 SOP 建议：不要再提交任何带 proposal 的草稿，自己完成用户的请求。\n";
  } else if (Object.keys(history.Declined).length > 0) {
    out += "用户在本会话拒绝过这些建议，不要再提：" + Object.values(history.Declined).join("、") + "。\n";
    if (history.DeclinedEnd) {
      out += "用户在本会话拒绝过 timing=end 的后续建议：不要再提任何 timing=end 建议。\n";
    }
  }
  return out;
}

/**
 * 拼装用户在 AI 助手设置中填写的自定义规则提示段。
 * @param {object} prefs 用户偏好设置（domain.AssistantPreferences）。
 * @returns {string} 自定义规则提示文本。
 */
function assistantInstructionsContext(prefs) {
  const text = (prefs && prefs.Instructions ? prefs.Instructions : "").trim();
  if (text === "") {
    return "";
  }
  return "## 用户给你的自定义规则\n以下是用户在「AI 助手」设置里写的规则，在不违反平台规则和审批模式的前提下照做：\n" + text + "\n";
}

/**
 * 在 submit_assistant_reply 结束轮次前审查草稿中的 SOP 提案，阻止未经请求或已被拒绝/静音的提案。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} session 工具会话（AgentToolSession）。
 * @param {object} reply 助手回复对象（assistantReply）。
 * @returns {void} 无返回值；不合规时抛出错误指导模型修正。
 */
function vetProposalDrafts(session, reply) {
  if (session.ExecMode && session.ExecMode.AutoWrite) {
    return;
  }
  let messages = [];
  let history = null;
  const load = () => {
    if (!history) {
      messages = [...(session.turnMessages || [])];
      if (messages.length === 0) {
        const [conv, ok] = this.repo.AssistantSession(session.ChatOwnerID, session.ChatSessionID);
        if (ok) {
          messages = conv.Messages || [];
        }
      }
      history = proposalHistory(messages);
    }
    return history;
  };
  for (const d of (reply && reply.Drafts) || []) {
    if (!assistantSOPDraft(d)) {
      continue;
    }
    if (!d.Proposal) {
      const hist = load();
      if (this.sopRequested(session.ProjectID, messages.slice(hist.MutedAt + 1))) {
        continue;
      }
      if (hist.Muted) {
        throw new Error("用户已关闭本会话的 SOP 建议，之后也没点名要走 SOP：自己完成用户的请求");
      }
      if (hist.Accepted) {
        continue;
      }
      throw new Error(`用户没有 @ SOP 也没点名要走 SOP，${d.Tool} 这张卡是你的建议：给它带上 proposal={reason, timing:"start"}，用户可以选择让你自己做`);
    }
    const hist = load();
    if (hist.Muted) {
      throw new Error("用户已关闭本会话的 SOP 建议：自己完成用户的请求；如果用户本轮明确要求走 SOP，请他用 @SOP 发起");
    }
    if (hist.Declined[assistantProposalTarget(d)] !== undefined) {
      throw new Error("用户在本会话已拒绝过这条建议，不要再提：自己完成，或换一种做法");
    }
    if (hist.DeclinedEnd && d.Proposal.Timing === assistantProposalEnd) {
      throw new Error("用户在本会话拒绝过后续建议，不要再提 timing=end 建议：把草稿去掉，直接回复本轮结果");
    }
  }
}

/**
 * 判断用户消息中是否明确要求走 SOP（通过 @SOP 引用、提及 “sop/完整流程/走流程” 或项目 SOP 名称且未被否定）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {string} projectID 当前项目 ID。
 * @param {object[]} messages 待检查消息片段。
 * @returns {boolean} 是否明确要求走 SOP。
 */
function sopRequested(projectID, messages) {
  const names = ["sop", "完整流程", "走流程"];
  for (const wf of this.repo.Workflows() || []) {
    if (wf.ProjectID === projectID) {
      names.push((wf.ID || "").toLowerCase(), (wf.Name || "").toLowerCase());
    }
  }
  for (const m of messages || []) {
    if (m.Role !== "user" || m.Trigger !== "") {
      continue;
    }
    for (const ref of m.References || []) {
      if (ref.Type === "sop") {
        return true;
      }
    }
    const text = (m.Content || "").toLowerCase();
    for (const name of names) {
      if (name !== "" && assistantMentionsUnnegated(text, name)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 检查文本中是否包含未被前序否定词（不/别/勿/免/无需/没必要）修饰的目标词。
 * @param {string} text 小写消息正文。
 * @param {string} name 目标关键词。
 * @returns {boolean} 是否存在未否定提及。
 */
function assistantMentionsUnnegated(text, name) {
  let from = 0;
  while (true) {
    const at = text.indexOf(name, from);
    if (at < 0) {
      return false;
    }
    const beforeRunes = [...text.slice(0, at)];
    const windowStr = beforeRunes.slice(Math.max(0, beforeRunes.length - assistantNegationWindow)).join("");
    if (!/[不别勿免]/.test(windowStr) && !windowStr.includes("无需") && !windowStr.includes("没必要")) {
      return true;
    }
    from = at + name.length;
  }
}

/**
 * 记录用户对某条 SOP 提案卡片的决策（accepted / declined / muted），若拒绝 timing=start 则返回自动续接文案。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function decideProposal(c) {
  const { decode } = require("./gin_helpers.js"); // 尚未转写的同包文件，保留未来路径
  const { loadAssistantConversation } = require("./assistant_session.js"); // 尚未转写的同包文件，保留未来路径
  const { jsonObject } = require("./assistant_write.js"); // 尚未转写的同包文件，保留未来路径

  const [user, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  const id = (c.Param("id") || "").trim();
  let ownerID;
  let shared;
  try {
    [ownerID, shared] = this.conversationScope(c, id, "", "", user.ID);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  const body = { messageIndex: 0, draftIndex: 0, decision: "" };
  if (!decode(c, body)) {
    return;
  }
  if (
    body.decision !== AssistantProposalAccepted &&
    body.decision !== AssistantProposalDeclined &&
    body.decision !== AssistantProposalMuted
  ) {
    c.JSON(400, { error: "未知的处理方式" });
    return;
  }
  const [job, hasJob] = this.readGeneration(ownerID, id);
  if (hasJob && job.Status === "running") {
    c.JSON(409, { error: "请等待回复结束后再处理建议" });
    return;
  }
  let existing;
  try {
    existing = loadAssistantConversation(this.repo, ownerID, id);
  } catch (_) {
    c.JSON(404, { error: "对话不存在" });
    return;
  }
  if (body.messageIndex < 0 || body.messageIndex >= existing.Messages.length || existing.Messages[body.messageIndex].Role !== "assistant") {
    c.JSON(400, { error: "建议不存在" });
    return;
  }
  let content;
  try {
    content = JSON.parse(existing.Messages[body.messageIndex].Content);
  } catch (_) {
    c.JSON(400, { error: "建议不存在" });
    return;
  }
  const drafts = content && Array.isArray(content.drafts) ? content.drafts : null;
  if (!drafts || body.draftIndex < 0 || body.draftIndex >= drafts.length) {
    c.JSON(400, { error: "建议不存在" });
    return;
  }
  const raw = drafts[body.draftIndex];
  if (!raw || typeof raw !== "object" || !raw.proposal) {
    c.JSON(400, { error: "这不是派发建议" });
    return;
  }
  if (raw.decision) {
    c.JSON(409, { error: "这条建议已经处理过" });
    return;
  }
  raw.decision = body.decision;
  const next = { ...existing, Messages: existing.Messages.map((m) => ({ ...m })) };
  next.Messages[body.messageIndex].Content = jsonObject(content);
  try {
    if (shared) {
      this.repo.PutSharedAssistantReceipt(ownerID, next, existing);
    } else {
      this.repo.PutAssistantSessionIfUnchanged(ownerID, next, existing);
    }
  } catch (_) {
    c.JSON(409, { error: "会话已更新，请刷新后再处理" });
    return;
  }
  let stored;
  try {
    stored = loadAssistantConversation(this.repo, ownerID, id);
  } catch (_) {
    c.JSON(500, { error: "保存对话失败" });
    return;
  }
  let followUp = null;
  if (body.decision !== AssistantProposalAccepted && raw.proposal.timing === assistantProposalStart) {
    followUp = new assistantProposalFollowUp({ Text: assistantProposalDeclinedText });
  }
  c.JSON(200, { session: stored, followUp });
}

/**
 * 为待确认的 timing=start 提案写入服务端倒计时截止时间（零值表示不启用倒计时）。
 * @param {object[]} drafts 草稿数组。
 * @param {Date|null} deadline 截止时间。
 * @returns {void} 无返回值。
 */
function stampProposalDeadlines(drafts, deadline) {
  for (const d of drafts || []) {
    if (!d.Proposal) {
      continue;
    }
    const p = new assistantProposal({ ...d.Proposal, ExpiresAt: null });
    if (deadline && p.Timing === assistantProposalStart && d.Decision === "" && !d.Saved) {
      p.ExpiresAt = new Date(deadline.getTime());
    }
    d.Proposal = p;
  }
}

/**
 * 在最新一条助手回复中查找仍在等待确认的 timing=start 提案及其截止时间。
 * @param {object[]} messages 消息数组。
 * @returns {[number, number, Date|null, boolean]} [消息下标, 草稿下标, 截止时间, 是否存在]。
 */
function pendingStartProposal(messages) {
  const last = (messages || []).length - 1;
  if (last < 0 || messages[last].Role !== "assistant") {
    return [0, 0, null, false];
  }
  let reply;
  try {
    reply = JSON.parse(messages[last].Content);
  } catch (_) {
    return [0, 0, null, false];
  }
  const drafts = (reply && reply.drafts) || [];
  for (let i = 0; i < drafts.length; i++) {
    const d = drafts[i];
    if (d && d.proposal && d.proposal.timing === assistantProposalStart && d.proposal.expiresAt && !d.decision && !d.saved) {
      const dt = new Date(d.proposal.expiresAt);
      if (!Number.isNaN(dt.getTime())) {
        return [last, i, dt, true];
      }
    }
  }
  return [0, 0, null, false];
}

/**
 * 为未响应的 timing=start 提案注册定时器，到期后自动将任务交回主助手继续执行。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} parent 父上下文。
 * @param {object} g 生成记录（domain.AssistantGeneration）。
 * @param {object} req 原始请求对象。
 * @param {object|null} actor 认证用户对象。
 * @returns {void} 无返回值。
 */
function expireProposalLater(parent, g, req, actor) {
  const { inflightTasks } = require("./inflight.js"); // 尚未转写的同包文件，保留未来路径
  const [session, ok] = this.repo.AssistantSession(g.UserID, g.SessionID);
  if (!ok) {
    return;
  }
  const [messageIndex, draftIndex, deadline, found] = pendingStartProposal(session.Messages);
  if (!found || !deadline) {
    return;
  }
  const delay = Math.max(0, deadline.getTime() - Date.now());
  setTimeout(() => {
    const done = inflightTasks.Add();
    try {
      const steer = this.expireProposal(g.UserID, g.SessionID, messageIndex, draftIndex, deadline, g.ActorID, g.ActorName);
      if (!steer) {
        return;
      }
      steer.Model = req.Model;
      steer.Effort = req.Effort;
      steer.ApprovalMode = req.ApprovalMode;
      this.followSteer(parent, g, steer, actor);
    } finally {
      done();
    }
  }, delay);
}

/**
 * CAS 校验会话未变更后将超时提案标记为 expired 并追加自动接管用户消息，返回后续 steer 指令。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {number} ownerID 会话归属用户 ID。
 * @param {string} sessionID 会话 ID。
 * @param {number} messageIndex 提案所在消息下标。
 * @param {number} draftIndex 提案所在草稿下标。
 * @param {Date} deadline 原始截止时间。
 * @param {number} actorID 发起用户 ID。
 * @param {string} actorName 发起用户名。
 * @returns {AssistantSteer|null} 后续转向指令；若会话已推进则返回 null。
 */
function expireProposal(ownerID, sessionID, messageIndex, draftIndex, deadline, actorID, actorName) {
  const { jsonObject } = require("./assistant_write.js"); // 尚未转写的同包文件，保留未来路径
  const [session, ok] = this.repo.AssistantSession(ownerID, sessionID);
  if (!ok || session.Messages.length !== messageIndex + 1) {
    return null;
  }
  let content;
  try {
    content = JSON.parse(session.Messages[messageIndex].Content);
  } catch (_) {
    return null;
  }
  const drafts = content && Array.isArray(content.drafts) ? content.drafts : null;
  if (!drafts || draftIndex < 0 || draftIndex >= drafts.length) {
    return null;
  }
  const raw = drafts[draftIndex];
  if (!raw || typeof raw !== "object" || raw.decision || raw.saved === true) {
    return null;
  }
  const proposal = raw.proposal;
  if (!proposal || proposal.timing !== assistantProposalStart || !proposal.expiresAt) {
    return null;
  }
  const at = new Date(proposal.expiresAt);
  if (Number.isNaN(at.getTime()) || at.getTime() !== deadline.getTime()) {
    return null;
  }
  raw.decision = AssistantProposalExpired;
  const steer = new AssistantSteer({
    Content: assistantProposalExpiredText,
    ActorID: actorID,
    ActorName: actorName,
    Trigger: assistantProposalTimeoutTrigger,
  });
  const next = {
    ...session,
    Messages: [
      ...session.Messages.map((m, idx) => (idx === messageIndex ? { ...m, Content: jsonObject(content) } : { ...m })),
      new AssistantMessage({
        Role: "user",
        Content: steer.Content,
        AuthorID: actorID,
        AuthorName: actorName,
        CreatedAt: new Date(),
        Trigger: steer.Trigger,
      }),
    ],
  };
  try {
    this.repo.PutAssistantSessionIfUnchanged(ownerID, next, session);
  } catch (_) {
    return null;
  }
  return steer;
}

/**
 * 将 SOP 提案相关方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantProposalMethods(HandlersClass) {
  HandlersClass.prototype.vetProposalDrafts = vetProposalDrafts;
  HandlersClass.prototype.sopRequested = sopRequested;
  HandlersClass.prototype.decideProposal = decideProposal;
  HandlersClass.prototype.expireProposalLater = expireProposalLater;
  HandlersClass.prototype.expireProposal = expireProposal;
}

module.exports = {
  assistantProposalStart,
  assistantProposalEnd,
  assistantProposalReasonMax,
  assistantNegationWindow,
  assistantProposalDeclinedText,
  assistantProposalTimeout,
  assistantProposalExpiredText,
  assistantProposalTimeoutTrigger,
  assistantDelegationHeading,
  assistantDelegationSelf,
  assistantDelegationSkill,
  assistantDelegationRole,
  assistantDelegationRoleCheck,
  assistantDelegationSOP,
  assistantDelegationSOPAuto,
  assistantProposalRules,
  assistantProposal,
  assistantProposalHistory,
  assistantProposalFollowUp,
  assistantProposalSchema,
  assistantSOPDraft,
  validateAssistantProposal,
  assistantProposalTarget,
  proposalHistory,
  assistantProposalLabel,
  delegationContext,
  assistantInstructionsContext,
  assistantMentionsUnnegated,
  stampProposalDeadlines,
  pendingStartProposal,
  attachAssistantProposalMethods,
};
