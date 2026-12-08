"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_schedule.go
 * 职责边界：编排定时任务（ScheduleJob）的 AI 提示词执行、会话策略与用量回调、
 * 定时任务引用的项目资产规范化与解析、执行人凭据/共享赞助 Key 解析，以及项目写权限校验。
 */

const {
  AssistantSourceScheduled,
  AssistantReference,
  CloneAssistantReferences,
} = require("../domain/assistant.js");
const { CloneNotificationBindings } = require("../domain/notification_template.js");
const { Runner } = require("../domain/runner.js");
const { User } = require("../domain/user.js");
const { AssistantRunResult } = require("../schedule/service.js");
const { AssistantApprovalAuto } = require("./assistant_approval.js");
const {
  assistantModelEngine,
  assistantEngineCodeBuddy,
  assistantEngineLabel,
  assistantEngineCredential,
  assistantEngineOptions,
} = require("./assistant_engines.js");
const { assistantSupportsRunnerLogin, runnerUsesLocalLogin } = require("./assistant_execution.js");
const { scheduledAssetsKey, scheduledAssets } = require("./assistant_schedule_assets.js");

const scheduledUsageReportKey = Symbol("scheduledUsageReportKey");
const scheduledSessionPolicyKey = Symbol("scheduledSessionPolicyKey");

/**
 * 定时任务执行过程中的模型用量上报句柄。
 */
class scheduledUsageReport {
  /**
   * 构造用量上报对象。
   * @param {object} [init={}] 初始字段（GenerationID、Report）。
   */
  constructor(init = {}) {
    this.GenerationID = init.GenerationID || "";
    this.Report = init.Report || null;
  }
}

/**
 * 定时任务 AI 执行所使用的 Studio 会话策略（续接固定会话、保留历史、超时与回调）。
 */
class scheduledSessionPolicy {
  /**
   * 构造定时会话策略对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.Continue = init.Continue || "";
    this.KeepHistory = Boolean(init.KeepHistory);
    this.Timeout = init.Timeout || 0;
    this.Opened = init.Opened || null;
    this.ReportUsage = init.ReportUsage || null;
  }
}

/**
 * 将定时会话策略注入上下文对象。
 * @param {object} ctx 基础上下文。
 * @param {scheduledSessionPolicy} p 会话策略。
 * @returns {object} 附带策略的新上下文。
 */
function withScheduledSessionPolicy(ctx, p) {
  return { ...(ctx || {}), [scheduledSessionPolicyKey]: p };
}

/**
 * 从上下文中读取定时会话策略，不存在时返回零值策略对象。
 * @param {object|null} ctx 上下文。
 * @returns {scheduledSessionPolicy} 定时会话策略。
 */
function scheduledSessionPolicyFrom(ctx) {
  if (!ctx || !ctx[scheduledSessionPolicyKey]) {
    return new scheduledSessionPolicy();
  }
  return ctx[scheduledSessionPolicyKey];
}

/**
 * 校验定时任务提交的终态草稿：禁止在定时任务里通过草稿派发或启动 SOP，要求直接调用对应工具。
 * @param {object} ctx 上下文。
 * @param {object[]} drafts 草稿数组。
 * @returns {void} 无返回值；违规则抛出错误。
 */
function validateScheduledRunDrafts(ctx, drafts) {
  const { assistantSessionOriginFrom } = require("./assistant_session_origin.js");
  if (assistantSessionOriginFrom(ctx).Source !== AssistantSourceScheduled) {
    return;
  }
  for (const draft of drafts || []) {
    if (draft.Tool === "issues_dispatch" || draft.Tool === "runs_start" || draft.Tool === "runs_retry") {
      throw new Error(
        `本次草稿未执行。请直接调用 agentflow__${draft.Tool} 获取运行 ID；按任务要求等待结果时，继续用 agentflow__runs_wait 查询同一 ID`
      );
    }
  }
}

/**
 * 为定时任务准备并运行 AI 提示词，返回执行摘要消息。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} job 定时任务定义（domain.ScheduleJob）。
 * @returns {string} 执行摘要消息；失败时抛出错误。
 */
function prepareScheduleJob(job) {
  const [msg] = this.runScheduleJobPrompt(job);
  return msg;
}

/**
 * 以 Studio 对话轮次方式执行定时任务提示词，返回摘要消息与会话 ID。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} job 定时任务定义。
 * @returns {[string, string]} [摘要消息, 会话 ID]；失败时抛出错误。
 */
function runScheduleJobPrompt(job) {
  return this.runScheduleJobPromptReporting(job, null);
}

/**
 * 执行定时任务提示词，并在会话创建时立即通知 opened 回调。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} job 定时任务定义。
 * @param {Function|null} opened 会话创建回调 `(sessionID: string) => void`。
 * @returns {[string, string]} [摘要消息, 会话 ID]；失败时抛出错误。
 */
function runScheduleJobPromptReporting(job, opened) {
  const result = this.runScheduleJobPromptResult(job, opened);
  return [result.Message, result.SessionID];
}

/**
 * 执行定时任务 AI 提示词的完整流程（共享任务渲染、凭据与赞助模型校验、引用规范化、执行与历史裁剪）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} job 定时任务定义。
 * @param {Function|null} opened 会话创建回调。
 * @returns {AssistantRunResult} 执行结果对象；失败时抛出错误。
 */
function runScheduleJobPromptResult(job, opened) {
  const { withAssistantExecMode, assistantExecModeForApproval } = require("./assistant_write.js"); // 尚未转写的同包文件，保留未来路径
  const { assistantSponsoredModelFor } = require("./assistant_sponsor.js");
  const { scheduleSharedRequestedModel } = require("./schedule.js"); // 尚未转写的同包文件，保留未来路径
  const { assistantTask, firstNonEmpty } = require("./assistant_tasks.js"); // 尚未转写的同包文件，保留未来路径
  const { withAssistantSessionOrigin } = require("./assistant_session_origin.js");

  const result = new AssistantRunResult();
  if (!this || !this.repo) {
    throw new Error("未连接数据源");
  }
  let ctx = withAssistantExecMode({}, assistantExecModeForApproval(AssistantApprovalAuto));
  let prompt = (job.AssistantPrompt || "").trim();
  if (job.SharedTaskID !== "") {
    let version;
    try {
      version = this.repo.SharedScheduleVersion(job.SharedTaskID, job.SharedTaskVersion);
    } catch (verr) {
      throw new Error(`读取订阅版本失败：${verr.message}`);
    }
    [prompt] = version.Render(job.ParameterValues);
    this.repo.ValidateSharedScheduleAssets(version);
    job.References = CloneAssistantReferences(version.References);
    ctx = { ...ctx, [scheduledAssetsKey]: new scheduledAssets({ ProjectID: job.ProjectID, Version: version }) };
  }
  if (prompt === "") {
    return result;
  }
  const [user, shared] = this.scheduleJobAssistantUser(job, job.AssistantModel);
  let model = scheduledAssistantDefault(this.repo, user, job.AssistantModel);
  if (shared !== null) {
    const [allowed, ok] = assistantSponsoredModelFor(shared, scheduleSharedRequestedModel(model));
    if (!ok) {
      throw new Error(
        `定时任务使用平台共享 Key 执行，只能用平台管理员允许的模型（${shared.join("、")}），任务指定的 ${model} 不在其中，本次没有运行；请在定时任务里改选允许的模型，或在个人配置中填写自己的 Key`
      );
    }
    model = allowed;
  }
  const refs = this.normalizeScheduledReferencesIn(ctx, job.ProjectID, job.References);
  const task = new assistantTask({
    Name: job.Name,
    Prompt: prompt,
    References: refs,
    Model: model,
    ProjectID: job.ProjectID,
    Notifications: CloneNotificationBindings(job.Notifications),
  });
  ctx = withAssistantSessionOrigin(ctx, AssistantSourceScheduled, job.ID);
  const policy = new scheduledSessionPolicy({
    KeepHistory: true,
    Timeout: job.ExecutionTimeout(),
    Opened: opened,
    ReportUsage: (usedModel, usage) => {
      result.Model = usedModel;
      result.Usage = usage;
    },
  });
  if (job.UsesFixedSession()) {
    policy.Continue = (job.FixedSessionID || "").trim();
  }
  ctx = withScheduledSessionPolicy(ctx, policy);
  let execErr = null;
  try {
    this.executeAssistantTask(ctx, user, task);
  } catch (err) {
    execErr = err;
  }
  this.pruneScheduledTaskSessions(job);
  result.Message = task.LastMessage;
  result.SessionID = task.SessionID;
  if (execErr !== null) {
    if ((task.LastError || "").trim() !== "") {
      throw new Error(task.LastError.trim());
    }
    if (execErr.name === "AbortError") {
      throw new Error("生成已停止");
    }
    throw execErr;
  }
  result.Message = firstNonEmpty(task.NotificationResult, task.LastMessage);
  return result;
}

/**
 * 使用默认上下文规范化定时任务引用的项目资产。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {string} projectID 项目 ID。
 * @param {object[]} refs 引用列表。
 * @returns {AssistantReference[]|null} 规范化后的引用列表；校验失败时抛出错误。
 */
function normalizeScheduledReferences(projectID, refs) {
  return this.normalizeScheduledReferencesIn(null, projectID, refs);
}

/**
 * 校验并去重定时任务引用的项目资产（最多 12 个），仅保留稳定的 Type 与 ID。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object|null} ctx 上下文。
 * @param {string} projectID 项目 ID。
 * @param {object[]} refs 引用列表。
 * @returns {AssistantReference[]|null} 规范化后的引用数组；校验失败时抛出错误。
 */
function normalizeScheduledReferencesIn(ctx, projectID, refs) {
  this.validateScheduledAssets(ctx, projectID);
  if (!refs || refs.length === 0) {
    return null;
  }
  if (refs.length > 12) {
    throw new Error("AI 定时任务最多引用 12 个项目资产");
  }
  const allowed = { agent: true, skill: true, sop: true, issue: true, run: true, repository: true };
  const seen = {};
  const out = [];
  for (const raw of refs) {
    const typ = (raw.Type || "").trim();
    const id = (raw.ID || "").trim();
    if (!allowed[typ]) {
      throw new Error("定时任务引用的项目资产类型无效");
    }
    if (id === "") {
      throw new Error("定时任务引用的项目资产无效");
    }
    const key = typ + "\x00" + id;
    if (seen[key]) {
      continue;
    }
    seen[key] = true;
    let canonical;
    try {
      [canonical] = this.workbenchReference(new AssistantReference({ Type: typ, ID: id }), projectID);
    } catch (err) {
      throw new Error(`定时任务引用资产 ${typ}/${id} 不可用：${err.message}`);
    }
    out.push(new AssistantReference({ Type: canonical.Type, ID: canonical.ID }));
  }
  return out;
}

/**
 * 为定时任务消息中的每个引用补全真实归属项目 ID 与项目名称。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {string} projectID 当前项目 ID。
 * @param {object[]} refs 引用列表。
 * @returns {AssistantReference[]} 补全展示字段后的引用列表；解析失败时抛出错误。
 */
function scheduledMessageReferences(projectID, refs) {
  const out = [];
  for (const ref of refs || []) {
    const [canonical] = this.workbenchReference(ref, projectID);
    let ownerProject = projectID;
    switch (ref.Type) {
      case "issue": {
        const [v, ok] = this.repo.Issue(ref.ID);
        if (ok) ownerProject = v.ProjectID;
        break;
      }
      case "run": {
        const [v, ok] = this.repo.RunState(ref.ID);
        if (ok) ownerProject = v.ExecutionContext.ProjectID;
        break;
      }
      case "repository": {
        const [v, ok] = this.repo.Repository(ref.ID);
        if (ok) ownerProject = v.ProjectID;
        break;
      }
      case "agent": {
        const [v, ok] = this.repo.Agent(ref.ID);
        if (ok && v.Shared) ownerProject = v.ProjectID;
        break;
      }
      case "skill": {
        const [v, ok] = this.repo.Skill(ref.ID);
        if (ok && v.Shared) ownerProject = v.ProjectID;
        break;
      }
      case "sop": {
        const [v, ok] = this.repo.Workflow(ref.ID);
        if (ok && (v.Shared || v.Generic) && v.ProjectID !== "") {
          ownerProject = v.ProjectID;
        }
        break;
      }
    }
    canonical.ProjectID = ownerProject;
    const [p, ok] = this.repo.Project(ownerProject);
    if (ok) {
      canonical.ProjectName = p.Name;
    }
    out.push(canonical);
  }
  return out;
}

/**
 * 选择定时任务的执行账号与凭据（优先 RunAs 绑定成员，其次项目 Owner / 任务创建人，最后回退平台共享 Key）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} job 定时任务定义。
 * @param {string} model 任务指定的模型 ID。
 * @returns {[User, string[]|null]} [执行用户对象, 共享赞助模型列表或 null]；无可用凭据时抛出错误。
 */
function scheduleJobAssistantUser(job, model) {
  const { assistantModelUnspecified } = require("./feature_model.js"); // 尚未转写的同包文件，保留未来路径
  if (job.RunAsUserID > 0) {
    return this.scheduleJobRunAsUser(job, model);
  }
  const candidates = [];
  const add = (id) => {
    if (!id || !this.repo) {
      return;
    }
    const [user, ok] = this.repo.User(id);
    if (ok) {
      candidates.push(user);
    }
  };
  const [project, ok] = this.repo.Project(job.ProjectID);
  if (ok) {
    add(project.OwnerID);
  }
  if (job.SharedTaskID === "") {
    add(job.OwnerUserID);
  }
  for (const user of candidates) {
    const [engine] = assistantModelEngine(scheduledAssistantDefault(this.repo, user, model));
    if (scheduleHasPersonalCredential(this.repo, user, engine)) {
      return [user, null];
    }
  }
  const [engine] = assistantModelEngine(model);
  for (const user of candidates) {
    const [runUser, shared, found] = scheduleCredentialUser(this.repo, user, engine);
    if (found) {
      return [runUser, shared];
    }
  }
  if (assistantModelUnspecified(model)) {
    throw new Error("项目 Owner 缺少可用的执行器凭据。请编辑并保存一次任务，以你的凭据执行");
  }
  throw new Error(`项目 Owner 缺少 ${assistantEngineLabel(engine)} 凭据。请编辑并保存一次任务，以你的凭据执行`);
}

/**
 * 校验并以任务绑定的 RunAs 成员身份解析执行凭据。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} job 定时任务定义。
 * @param {string} model 任务指定的模型 ID。
 * @returns {[User, string[]|null]} [执行用户对象, 共享赞助模型列表或 null]；无权限或无凭据时抛出错误。
 */
function scheduleJobRunAsUser(job, model) {
  const { firstNonEmpty } = require("./assistant_tasks.js"); // 尚未转写的同包文件，保留未来路径
  const { assistantModelUnspecified } = require("./feature_model.js"); // 尚未转写的同包文件，保留未来路径
  const name = firstNonEmpty(job.RunAsName, `用户 ${job.RunAsUserID}`);
  const [user, ok] = this.repo.User(job.RunAsUserID);
  if (!ok) {
    throw new Error(`任务保存人 ${name} 的账号已不存在，请编辑并保存一次任务，以你的凭据执行`);
  }
  if (!scheduleProjectWriter(this.repo, job.ProjectID, user)) {
    throw new Error(`${name} 已不是该项目的可写成员，请编辑并保存一次任务，以你的凭据执行`);
  }
  const [engine] = assistantModelEngine(scheduledAssistantDefault(this.repo, user, model));
  const [runUser, shared, found] = scheduleCredentialUser(this.repo, user, engine);
  if (!found) {
    if (assistantModelUnspecified(model)) {
      throw new Error(`任务保存人 ${name} 缺少可用的执行器凭据，请在个人配置中设置`);
    }
    if (assistantSupportsRunnerLogin(engine)) {
      throw new Error(`任务保存人 ${name} 缺少 ${assistantEngineLabel(engine)} 凭据，请在其默认执行机器启用账号登录，或在个人配置填写 API Key`);
    }
    if (engine !== assistantEngineCodeBuddy) {
      throw new Error(`执行提示词需要 ${name} 的 ${assistantEngineLabel(engine)} API Key：请在该账号的个人配置中配置`);
    }
    throw new Error(`执行提示词需要 ${name} 的 CodeBuddy API Key，平台也没有配置共享 Key：请在该账号的个人配置中配置，或联系平台管理员配置共享 Key`);
  }
  return [runUser, shared];
}

/**
 * 解析用户在定时任务中可用于本机 CLI 登录的默认个人执行机器。
 * @param {object|null} r 仓储 Store。
 * @param {number} userID 用户 ID。
 * @param {string} engine CLI 引擎标识。
 * @returns {Runner} 满足条件的 Runner 对象或零值 Runner。
 */
function scheduleLoginRunner(r, userID, engine) {
  if (!r || userID <= 0 || !assistantSupportsRunnerLogin(engine)) {
    return new Runner();
  }
  const id = r.DefaultRunner(userID);
  if (!id) {
    return new Runner();
  }
  const [machine, ok] = r.Runner(id);
  if (
    !ok ||
    machine.OwnerUserID !== userID ||
    !machine.SupportsCLISettings() ||
    !machine.SupportsProvider(engine) ||
    !runnerUsesLocalLogin(machine, engine)
  ) {
    return new Runner();
  }
  return machine;
}

/**
 * 判断用户是否拥有指定引擎的个人 API Key 或默认执行机器本机登录态。
 * @param {object|null} r 仓储 Store。
 * @param {object} user 用户对象。
 * @param {string} engine 引擎标识。
 * @returns {boolean} 是否具备个人凭据。
 */
function scheduleHasPersonalCredential(r, user, engine) {
  const [key] = assistantEngineCredential(user, engine);
  return key !== "" || scheduleLoginRunner(r, user.ID, engine).ID !== "";
}

/**
 * 解析定时任务的默认模型：保留显式配置，未配置时优先用户默认模型或首个有凭据的引擎默认模型。
 * @param {object|null} r 仓储 Store。
 * @param {object} user 用户对象。
 * @param {string} model 任务配置的模型 ID。
 * @returns {string} 生效模型 ID。
 */
function scheduledAssistantDefault(r, user, model) {
  const { assistantModelUnspecified, personalDefaultModel, featureDefaultModel } = require("./feature_model.js"); // 尚未转写的同包文件，保留未来路径
  model = (model || "").trim();
  if (!assistantModelUnspecified(model)) {
    return model;
  }
  const preferred = personalDefaultModel(user);
  if (preferred !== "") {
    return preferred;
  }
  for (const option of assistantEngineOptions(user, false)) {
    if (!scheduleHasPersonalCredential(r, user, option.ID)) {
      continue;
    }
    if (option.ID === assistantEngineCodeBuddy) {
      return model;
    }
    return featureDefaultModel(user, option.ID);
  }
  return model;
}

/**
 * 为定时任务解析执行用户的最终凭据；无个人 CodeBuddy Key 时可回退到平台共享 Key。
 * @param {object|null} r 仓储 Store。
 * @param {object} user 原始用户对象。
 * @param {string} engine 引擎标识。
 * @returns {[User, string[]|null, boolean]} [带凭据的用户对象, 共享赞助模型列表或 null, 是否解析成功]。
 */
function scheduleCredentialUser(r, user, engine) {
  if (scheduleHasPersonalCredential(r, user, engine)) {
    return [user, null, true];
  }
  if (engine !== assistantEngineCodeBuddy || !r) {
    return [user, null, false];
  }
  const [key, found] = r.SharedCodeBuddyKey();
  if (!found || !(key.APIKey || "").trim() || !key.Models || key.Models.length === 0 || (key.SponsorID !== 0 && key.SponsorID === user.ID)) {
    return [user, null, false];
  }
  const next = new User({
    ...user,
    CodeBuddyAPIKey: key.APIKey,
    CodeBuddyBaseURL: "",
    CodeBuddyInternetEnvironment: key.InternetEnvironment,
  });
  return [next, key.Models, true];
}

/**
 * 判断用户是否对目标项目具有写权限（平台管理员、项目 Owner 或非 viewer 成员）。
 * @param {object} r 仓储 Store（需提供 Project 与 IsPlatformAdmin）。
 * @param {string} projectID 项目 ID。
 * @param {object} user 用户对象。
 * @returns {boolean} 是否具备写权限。
 */
function scheduleProjectWriter(r, projectID, user) {
  if (r.IsPlatformAdmin(user.LoginName)) {
    return true;
  }
  const [project, ok] = r.Project(projectID);
  if (!ok) {
    return false;
  }
  if (project.OwnerID === user.ID) {
    return true;
  }
  for (const member of project.Members || []) {
    if (member.UserID === user.ID && (member.Role || "").toLowerCase() !== "viewer") {
      return true;
    }
  }
  return false;
}

/**
 * 将定时任务执行与引用解析方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantScheduleMethods(HandlersClass) {
  HandlersClass.prototype.prepareScheduleJob = prepareScheduleJob;
  HandlersClass.prototype.runScheduleJobPrompt = runScheduleJobPrompt;
  HandlersClass.prototype.runScheduleJobPromptReporting = runScheduleJobPromptReporting;
  HandlersClass.prototype.runScheduleJobPromptResult = runScheduleJobPromptResult;
  HandlersClass.prototype.normalizeScheduledReferences = normalizeScheduledReferences;
  HandlersClass.prototype.normalizeScheduledReferencesIn = normalizeScheduledReferencesIn;
  HandlersClass.prototype.scheduledMessageReferences = scheduledMessageReferences;
  HandlersClass.prototype.scheduleJobAssistantUser = scheduleJobAssistantUser;
  HandlersClass.prototype.scheduleJobRunAsUser = scheduleJobRunAsUser;
}

module.exports = {
  scheduledUsageReportKey,
  scheduledUsageReport,
  scheduledSessionPolicy,
  scheduledSessionPolicyKey,
  withScheduledSessionPolicy,
  scheduledSessionPolicyFrom,
  validateScheduledRunDrafts,
  scheduleLoginRunner,
  scheduleHasPersonalCredential,
  scheduledAssistantDefault,
  scheduleCredentialUser,
  scheduleProjectWriter,
  attachAssistantScheduleMethods,
};
