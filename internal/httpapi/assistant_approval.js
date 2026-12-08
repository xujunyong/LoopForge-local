// assistant_approval.js —— 对应 Go 文件：internal/httpapi/assistant_approval.go
//
// 文件作用与职责边界：
// 定义 AI 助手审批模式常量（`confirm`/`assisted`/`auto`）、危险写入工具正则判定、
// 账号防串号校验（`requireAssistantApprovalUser`）、回复下发前的草稿依赖预检与分流执行（`resolveAssistantDrafts`），
// 以及删除类与 SOP 保存类草稿的冲突警告检查（`assistantDraftWarnings`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(h *assistantHandlers)` 跨文件方法通过 `attachApprovalMethods` 挂载到 `assistantHandlers.prototype`；
// - `assistantExecMode` 上下文辅助函数通过延迟引用或同包 `assistant_write.js` 协作。

"use strict";

const { AssistantDraftRejected } = require("../domain/assistant_proposal.js");
const { IsPreviewBuildNode, IsPreviewBuildAgent } = require("../domain/preview.js");
const { GenericDockerSandboxID } = require("../repo/generic_workflows.js");
const { assistantApprovalRuleModel } = require("./assistant_approval_fastpath.js");
const {
  assistantApprovalReview,
  withApprovalActionSource,
  approvalSourceBuiltinPlatform,
  reviewAssistantAction,
} = require("./assistant_approval_review.js");

const AssistantApprovalConfirm = "confirm";
const AssistantApprovalAssisted = "assisted";
const AssistantApprovalAuto = "auto";

const assistantRiskyToolPattern =
  /(_delete|_publish|_dispatch|_start|_cancel|_reject|_run|_restore|_pass|_retry|_pause|_resume|_reopen)$/;

/**
 * 规范化前端传入的审批模式字符串，非法或空值回退为 `confirm`。
 *
 * @param {string} mode 原始审批模式字符串。
 * @returns {string} 规范化后的审批模式常量。
 */
function normalizeAssistantApprovalMode(mode) {
  switch ((mode ?? "").trim().toLowerCase()) {
    case AssistantApprovalAssisted:
      return AssistantApprovalAssisted;
    case AssistantApprovalAuto:
      return AssistantApprovalAuto;
    default:
      return AssistantApprovalConfirm;
  }
}

/**
 * 校验浏览器附带的 `approvalUserId` 与当前已认证登录用户是否一致，防止多标签页切号误批。
 *
 * @param {Object} c Gin 请求上下文。
 * @param {number} currentID 当前已认证用户 ID。
 * @param {number} approvalUserID 前端携带的审批人 ID（0 表示旧客户端省略）。
 * @returns {boolean} 是否通过校验。
 */
function requireAssistantApprovalUser(c, currentID, approvalUserID) {
  if (approvalUserID !== 0 && approvalUserID !== currentID) {
    c.JSON(409, { error: "登录账号已变更，请刷新页面后重试" });
    return false;
  }
  return true;
}

/**
 * 判断平台写入工具名是否属于高风险操作（删除、发布、派发、启动、终止等）。
 *
 * @param {string} tool 平台工具名。
 * @returns {boolean} 是否为危险工具。
 */
function assistantRiskyToolName(tool) {
  tool = (tool ?? "").trim();
  if (tool === "sync_start") {
    return true;
  }
  return assistantRiskyToolPattern.test(tool);
}

/**
 * 兼容旧版基于工具名的草稿风险分类（帮我批准模式已改用独立审查模型）。
 *
 * @param {Object} d 助手草稿对象（`assistantDraft`）。
 * @returns {boolean} 是否高风险。
 */
function assistantDraftRisky(d) {
  return assistantRiskyToolName(d.Tool);
}

/**
 * 在回复下发前对全部草稿执行项目 ID 注入与依赖预检，并按审批模式分流：
 * `confirm` 留给用户确认；`assisted` 由规则或 AI 直接终审（通过即自动执行，拒绝标为已拒绝）；
 * `auto` 无警告时自动执行，有警告时降级为确认卡片。
 *
 * @param {Object} ctx 执行上下文。
 * @param {Object} user 当前用户对象（`domain.User`）。
 * @param {string} projectID 当前项目 ID。
 * @param {Array<Object>} drafts 待处理草稿数组。
 * @param {string} mode 审批模式。
 * @returns {Array<Object>} 处理后的草稿数组。
 */
function resolveAssistantDrafts(ctx, user, projectID, drafts, mode) {
  const { truncateRunes } = require("./assistant.js");
  const {
    assistantPublicOperations,
    assistantExecMode,
    withAssistantExecMode,
  } = require("./assistant_write.js"); // 尚未转写

  const out = [];
  const auto = [];
  for (const rawDraft of drafts ?? []) {
    const draft = Object.assign({}, rawDraft, {
      Review: null,
      Decision: "",
      Body: injectAssistantDraftProjectID(rawDraft.Tool, rawDraft.Body, projectID),
    });
    draft.Warnings = this.assistantDraftWarnings(draft);
    if (mode === AssistantApprovalAssisted) {
      draft.Auto = true;
      if (draft.Warnings && draft.Warnings.length > 0) {
        draft.Review = new assistantApprovalReview({
          Outcome: "deny",
          RiskLevel: "medium",
          UserAuthorization: "unknown",
          Model: assistantApprovalRuleModel,
          Rationale: truncateRunes(draft.Warnings.join("；"), 120),
        });
        draft.Decision = AssistantDraftRejected;
        out.push(draft);
        continue;
      }
      const args = { path: draft.Path, query: draft.Query };
      if (draft.Body && draft.Body.length > 0) {
        try {
          args.body = JSON.parse(Buffer.isBuffer(draft.Body) ? draft.Body.toString("utf8") : String(draft.Body));
        } catch (_ignore) {
          // 忽略无法解析的 body
        }
      }
      const op = assistantPublicOperations[draft.Tool] ?? {};
      const review = reviewAssistantAction(
        withApprovalActionSource(ctx, approvalSourceBuiltinPlatform),
        draft.Tool,
        op.Description ?? "",
        args
      );
      draft.Review = review;
      if (review.allows()) {
        auto.push(draft);
        continue;
      }
      draft.Decision = AssistantDraftRejected;
      out.push(draft);
      continue;
    }
    if ((!draft.Warnings || draft.Warnings.length === 0) && mode === AssistantApprovalAuto) {
      draft.Auto = true;
      auto.push(draft);
      continue;
    }
    out.push(draft);
  }
  if (auto.length > 0) {
    const applied = this.applyAssistantDrafts(
      withAssistantExecMode(ctx, new assistantExecMode({ AutoWrite: true })),
      user,
      projectID,
      auto
    );
    out.push(...(applied ?? []));
  }
  return out;
}

/**
 * 判断保存工具是否面向平台级全局资源（无 `projectId` 归属）。
 *
 * @param {string} tool 工具名。
 * @returns {boolean} 是否为全局保存工具。
 */
function assistantGlobalSaveTool(tool) {
  switch ((tool ?? "").trim()) {
    case "projects_save":
    case "business_domains_save":
    case "sync_config_save":
      return true;
    default:
      return false;
  }
}

/**
 * 为项目内保存类草稿补齐缺失的 `projectId` 与 `name`；若是平台级全局资源则移除误填的 `projectId`。
 *
 * @param {string} tool 工具名。
 * @param {Buffer | string | null} body 原始 JSON 请求体。
 * @param {string} projectID 当前项目 ID。
 * @returns {Buffer | string | null} 规范化后的请求体。
 */
function injectAssistantDraftProjectID(tool, body, projectID) {
  tool = (tool ?? "").trim();
  projectID = (projectID ?? "").trim();
  if (
    tool === "assistant_tasks_save" ||
    (!tool.endsWith("_save") && tool !== "workflows_clone") ||
    !body ||
    body.length === 0
  ) {
    return body;
  }
  let obj;
  try {
    obj = JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body));
  } catch (_err) {
    return body;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return body;
  }
  let changed = false;
  if (assistantGlobalSaveTool(tool)) {
    if (Object.prototype.hasOwnProperty.call(obj, "projectId")) {
      delete obj.projectId;
      changed = true;
    }
  } else if (projectID !== "") {
    if (
      !Object.prototype.hasOwnProperty.call(obj, "projectId") ||
      (typeof obj.projectId === "string" && obj.projectId.trim() === "")
    ) {
      obj.projectId = projectID;
      changed = true;
    }
  }
  if (
    !Object.prototype.hasOwnProperty.call(obj, "name") ||
    (typeof obj.name === "string" && obj.name.trim() === "")
  ) {
    if (typeof obj.id === "string" && obj.id.trim() !== "") {
      obj.name = obj.id;
      changed = true;
    }
  }
  if (!changed) {
    return body;
  }
  return Buffer.from(JSON.stringify(obj), "utf8");
}

/**
 * 检查 `workflows_save` 草稿的节点完整性（agent 节点角色存在且本项目可用、script 有脚本、sop 有引用流程）。
 *
 * @param {Object} d 助手草稿对象。
 * @returns {string[] | null} 警告信息数组或 `null`。
 */
function workflowDraftNodeWarnings(d) {
  const { workflowCanUseRole } = require("./catalog.js"); // 尚未转写
  if (!d.Body || d.Body.length === 0) {
    return null;
  }
  let wf;
  try {
    wf = JSON.parse(Buffer.isBuffer(d.Body) ? d.Body.toString("utf8") : String(d.Body));
  } catch (_err) {
    return null;
  }
  const warns = [];
  for (const node of wf.nodes ?? []) {
    const name = node.name || node.id;
    const kind = (node.type ?? "").trim().toLowerCase();
    if (kind === "" || kind === "agent") {
      const agentID = (node.agentId ?? "").trim();
      if (agentID === "") {
        warns.push(`节点 ${name} 是 agent 节点但未绑定角色（缺少 agentId），保存后该节点无法执行`);
        continue;
      }
      if (IsPreviewBuildNode(node.id) && IsPreviewBuildAgent(agentID)) {
        continue;
      }
      const [role, ok] = this.repo.Agent(agentID);
      if (!ok) {
        warns.push(`节点 ${name} 绑定的角色 ${agentID} 不存在，请先创建该角色或改用现有角色`);
      } else if ((wf.projectId ?? "").trim() !== "" && !workflowCanUseRole(role, wf.projectId)) {
        warns.push(`节点 ${name} 绑定的角色「${role.Name}」不属于当前项目也未共享，保存会失败；请换成本项目的角色，或先把它复制到本项目`);
      }
    } else if (kind === "script") {
      if ((node.script ?? "").trim() === "") {
        warns.push(`节点 ${name} 是 script 节点但缺少脚本内容，保存后无法执行`);
      }
    } else if (kind === "sop") {
      if ((node.sopWorkflowId ?? "").trim() === "") {
        warns.push(`节点 ${name} 是 sop 节点但未引用工作流（缺少 sopWorkflowId）`);
      }
    }
  }
  return warns;
}

/**
 * 从草稿的 `Path`、`Query` 或 `Body` 中提取目标资源 ID（`id` 或 `workflowId`）。
 *
 * @param {Object} d 助手草稿对象。
 * @returns {string} 提取出的资源 ID 或空字符串。
 */
function assistantDraftRefID(d) {
  const { assistantPathValue } = require("./assistant.js");
  for (const value of [
    assistantPathValue(d.Path, "id"),
    assistantPathValue(d.Query, "id"),
    assistantPathValue(d.Path, "workflowId"),
    assistantPathValue(d.Query, "workflowId"),
  ]) {
    if (value !== "") {
      return value;
    }
  }
  if (!d.Body || d.Body.length === 0) {
    return "";
  }
  let obj;
  try {
    obj = JSON.parse(Buffer.isBuffer(d.Body) ? d.Body.toString("utf8") : String(d.Body));
  } catch (_err) {
    return "";
  }
  for (const key of ["id", "workflowId"]) {
    if (obj && typeof obj[key] === "string" && obj[key].trim() !== "") {
      return obj[key].trim();
    }
  }
  return "";
}

/**
 * 复刻目录删除与工作流保存端点的引用依赖检查，在确认前提前输出冲突警告列表。
 *
 * @param {Object} d 助手草稿对象。
 * @returns {string[] | null} 冲突警告数组；无冲突返回 `null` 或空数组。
 */
function assistantDraftWarnings(d) {
  const { workflowDraftGraphWarnings } = require("./assistant_sop_designer_ops.js"); // 尚未转写
  const { projectsHandlers } = require("./projects.js"); // 尚未转写
  if (this == null || this.repo == null) {
    return null;
  }
  const tool = (d.Tool ?? "").trim();
  if (tool === "workflows_save") {
    const warns = (this.workflowDraftNodeWarnings(d) ?? []).concat(workflowDraftGraphWarnings(d.Body) ?? []);
    if (warns.length > 0) {
      return warns;
    }
  }
  const id = assistantDraftRefID(d);
  if (id === "") {
    if (tool.endsWith("_delete")) {
      return ["草稿缺少目标资源 id，执行将失败"];
    }
    return null;
  }
  switch (tool) {
    case "projects_delete": {
      const [project, ok] = this.repo.Project(id);
      if (!ok || project.ArchivedAt != null) {
        return [`项目 ${id} 不存在或已删除，执行将失败`];
      }
      const ph = new projectsHandlers({ deps: this.deps });
      const blockers = ph.projectDeleteBlockers(id);
      if (blockers && blockers.length > 0) {
        return ["项目还有" + blockers.join("、") + "，请先停止，否则执行将失败"];
      }
      return ["删除后项目从列表中移除，需求、运行和设置保留，可以恢复"];
    }
    case "agents_delete": {
      const [agent, ok] = this.repo.Agent(id);
      if (!ok) {
        return [`角色 ${id} 不存在，执行将失败`];
      }
      const out = [];
      if (agent.Shared) {
        out.push("共享状态的角色不能删除，请先取消共享");
      }
      const names = this.repo.WorkflowNamesUsingAgent(agent);
      if (names && names.length > 0) {
        out.push(`角色仍被 ${names.length} 个流程引用（${names.join("、")}），请先解除引用`);
      }
      return out;
    }
    case "rules_delete": {
      const [rule, ok] = this.repo.Rule(id);
      if (!ok) {
        return [`规则 ${id} 不存在，执行将失败`];
      }
      return sharedAssetWarnings("规则", rule.Shared, this.agentNamesReferencing("rule", id), "角色");
    }
    case "skills_delete": {
      const [skill, ok] = this.repo.Skill(id);
      if (!ok) {
        return [`技能 ${id} 不存在，执行将失败`];
      }
      return sharedAssetWarnings("技能", skill.Shared, this.agentNamesReferencing("skill", id), "角色");
    }
    case "sandboxes_delete": {
      if (id === GenericDockerSandboxID) {
        return [`内置沙箱 ${id} 不能删除`];
      }
      const [item, ok] = this.repo.Sandbox(id);
      if (!ok) {
        return [`沙箱 ${id} 不存在，执行将失败`];
      }
      return sharedAssetWarnings("沙箱", item.Shared, this.workflowNamesReferencingSandbox(id), "流程");
    }
    case "workflows_delete":
      return this.workflowDeleteWarnings(id);
    default:
      return null;
  }
}

/**
 * 汇总删除 SOP 前的冲突警告：通用模板不可删、仍有进行中运行、仍被未关闭需求绑定。
 *
 * @param {string} id 工作流 ID。
 * @returns {string[]} 冲突警告列表。
 */
function workflowDeleteWarnings(id) {
  const [workflow, ok] = this.repo.Workflow(id);
  if (!ok) {
    return [`SOP ${id} 不存在，执行将失败`];
  }
  const out = [];
  if (workflow.Generic) {
    out.push("通用模板不可删除，如需修改请直接保存新版本");
  }
  let running = 0;
  for (const run of this.repo.Runs() ?? []) {
    if (run.WorkflowID === id && (run.Status === "running" || run.Status === "waiting")) {
      running++;
    }
  }
  if (running > 0) {
    out.push(`该 SOP 还有 ${running} 个进行中的运行，请先终止后再删除`);
  }
  const boundIssues = [];
  for (const issue of this.repo.Issues() ?? []) {
    if (issue.WorkflowID === id && issue.Status !== "closed") {
      boundIssues.push(issue.ID);
    }
  }
  if (boundIssues.length > 0) {
    out.push(`该 SOP 仍被 ${boundIssues.length} 个未关闭的 Issue 绑定（${boundIssues.join("、")}），请先改绑`);
  }
  return out;
}

/**
 * 生成共享状态与引用冲突的标准中文警告数组。
 *
 * @param {string} kind 资产中文名（如 `规则`/`技能`/`沙箱`）。
 * @param {boolean} shared 是否处于共享状态。
 * @param {string[]} refNames 引用者名称数组。
 * @param {string} refKind 引用者中文类型（如 `角色`/`流程`）。
 * @returns {string[]} 警告数组。
 */
function sharedAssetWarnings(kind, shared, refNames, refKind) {
  const out = [];
  if (shared) {
    out.push(`共享状态的${kind}不能删除，请先取消共享`);
  }
  if (refNames && refNames.length > 0) {
    out.push(`${kind}仍被 ${refNames.length} 个${refKind}引用（${refNames.join("、")}），请先解除引用`);
  }
  return out;
}

/**
 * 查找所有引用指定规则或技能的角色名称列表。
 *
 * @param {string} kind `"rule"` 或 `"skill"`。
 * @param {string} id 规则或技能 ID。
 * @returns {string[]} 角色名称数组。
 */
function agentNamesReferencing(kind, id) {
  const names = [];
  for (const agent of this.repo.Agents() ?? []) {
    const refs = kind === "skill" ? agent.Skills : agent.Rules;
    if ((refs ?? []).includes(id)) {
      names.push(agent.Name);
    }
  }
  return names;
}

/**
 * 查找所有绑定指定沙箱的工作流名称列表。
 *
 * @param {string} id 沙箱 ID。
 * @returns {string[]} 工作流名称数组。
 */
function workflowNamesReferencingSandbox(id) {
  const names = [];
  for (const workflow of this.repo.Workflows() ?? []) {
    if (workflow.SandboxProfileID === id) {
      names.push(workflow.Name);
    }
  }
  return names;
}

/**
 * 将本文件的跨文件方法挂载到 `assistantHandlers.prototype`。
 *
 * @param {Function} HandlersClass `assistantHandlers` 构造函数。
 * @returns {void} 无返回值。
 */
function attachApprovalMethods(HandlersClass) {
  HandlersClass.prototype.resolveAssistantDrafts = resolveAssistantDrafts;
  HandlersClass.prototype.workflowDraftNodeWarnings = workflowDraftNodeWarnings;
  HandlersClass.prototype.assistantDraftWarnings = assistantDraftWarnings;
  HandlersClass.prototype.workflowDeleteWarnings = workflowDeleteWarnings;
  HandlersClass.prototype.agentNamesReferencing = agentNamesReferencing;
  HandlersClass.prototype.workflowNamesReferencingSandbox = workflowNamesReferencingSandbox;
}

module.exports = {
  AssistantApprovalConfirm,
  AssistantApprovalAssisted,
  AssistantApprovalAuto,
  normalizeAssistantApprovalMode,
  requireAssistantApprovalUser,
  assistantRiskyToolName,
  assistantDraftRisky,
  assistantGlobalSaveTool,
  injectAssistantDraftProjectID,
  assistantDraftRefID,
  sharedAssetWarnings,
  attachApprovalMethods,
};
