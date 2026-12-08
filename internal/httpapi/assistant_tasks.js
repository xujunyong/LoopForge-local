"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_tasks.go
 * 职责边界：提供助手个人定时任务（AssistantTask）的 CRUD 与立即运行 HTTP 处理器、后台定时巡检器、
 * 无人值守对话轮次执行（executeAssistantTask / readScheduledTurn）、到期判断与字符串截断工具。
 */

const { AssistantTask, AssistantMessage, AssistantSourceScheduled, AssistantExecutionTarget } = require("../domain/assistant.js");
const { AssistantGeneration } = require("../domain/assistant_generation.js");
const { ParseNotificationResult, NotificationText, NotificationAIInstructions } = require("../domain/notification_template.js");
const { ExecutionModeRunner } = require("../domain/observability.js");
const { RunnerStatusOnline } = require("../domain/runner.js");
const { DefaultScheduleTimeoutMinutes } = require("../domain/schedule.js");
const { AssistantApprovalAuto } = require("./assistant_approval.js");
const { parseAssistantCron, nextAssistantCron } = require("./assistant_cron.js");
const {
  assistantModelEngine,
  assistantEngineCodeBuddy,
  assistantEngineLabel,
  assistantEngineCredential,
  assistantEngineMissingKey,
  assistantAllowedUserModel,
} = require("./assistant_engines.js");
const {
  assistantModelCatalog,
  withCodeBuddyPersonalModels,
  loadAssistantModels,
  codeBuddyIsDefaultModel,
  assistantAllowedModel,
  refreshOfficialCodeBuddyModels,
} = require("./assistant_models.js");
const {
  scheduledUsageReportKey,
  scheduledUsageReport,
  scheduledSessionPolicyFrom,
  scheduledAssistantDefault,
  scheduleHasPersonalCredential,
  scheduleLoginRunner,
} = require("./assistant_schedule.js");
const {
  assistantConversation,
  newAssistantSessionID,
  assistantRecordID,
  saveAssistantConversation,
} = require("./assistant_session.js");
const { withAssistantSessionOrigin, assistantSessionOriginFrom } = require("./assistant_session_origin.js");

const assistantTask = AssistantTask;
const errAssistantBusy = new Error("assistant busy");

const assistantTaskTickInterval = 30 * 1000;
const assistantTaskRunStale = 4 * 60 * 1000;
const assistantTaskMinInterval = 60;
const assistantTaskMaxInterval = 7 * 24 * 3600;

/**
 * 定时巡检命中的单个待执行任务条目。
 */
class assistantDueTask {
  /**
   * 构造待执行任务条目。
   * @param {object} [init={}] 初始字段（UserID、Task）。
   */
  constructor(init = {}) {
    this.UserID = init.UserID || 0;
    this.Task = init.Task || new assistantTask();
  }
}

/**
 * 列出当前用户的个人助手定时任务（支持按 projectId 过滤）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function listTasks(c) {
  const [current, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录后使用 AI 助手" });
    return;
  }
  let items;
  try {
    items = listAssistantTasks(this.repo, current.ID);
  } catch (_) {
    c.JSON(500, { error: "读取定时任务失败" });
    return;
  }
  const projectID = (c.Query("projectId") || "").trim();
  if (projectID !== "") {
    items = items.filter((item) => item.ProjectID === projectID);
  }
  c.JSON(200, items);
}

/**
 * 创建或更新用户的个人助手定时任务，校验项目权限、资产引用与通知配置权限。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function putTask(c) {
  const { decode } = require("./gin_helpers.js"); // 尚未转写的同包文件，保留未来路径
  const [current, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录后使用 AI 助手" });
    return;
  }
  const input = new assistantTask();
  if (!decode(c, input)) {
    return;
  }
  let existing = new assistantTask();
  try {
    existing = loadAssistantTask(this.repo, current.ID, input.ID);
  } catch (_) {}
  let task;
  try {
    task = normalizeAssistantTask(input, existing);
  } catch (err) {
    c.JSON(400, { error: err.message });
    return;
  }
  if (task.ProjectID === "") {
    c.JSON(400, { error: "请先在顶栏选择项目后再保存定时任务" });
    return;
  }
  const [, projOk] = this.repo.Project(task.ProjectID);
  if (!projOk) {
    c.JSON(404, { error: "项目不存在" });
    return;
  }
  if (!this.workbenchProjectAllowed(c, task.ProjectID, current.ID)) {
    c.JSON(403, { error: "无权访问项目" });
    return;
  }
  if (task.References && task.References.length > 0) {
    try {
      task.References = this.normalizeScheduledReferences(task.ProjectID, task.References);
    } catch (err) {
      c.JSON(400, { error: err.message });
      return;
    }
  }
  if ((task.Notifications && task.Notifications.length > 0) || (existing.Notifications && existing.Notifications.length > 0)) {
    if (!this.notifications || !this.notifications.access(c, task.ProjectID, true)) {
      return;
    }
    if (existing.ID !== "" && existing.ProjectID !== task.ProjectID && !this.notifications.access(c, existing.ProjectID, true)) {
      return;
    }
  }
  task.NotificationSnapshot = existing.NotificationSnapshot;
  task.NotificationResult = existing.NotificationResult;
  if (existing.ID !== "") {
    task.LastStatus = existing.LastStatus;
    task.LastRunAt = existing.LastRunAt;
    task.LastMessage = existing.LastMessage;
    task.LastError = existing.LastError;
    task.SessionID = existing.SessionID;
  }
  try {
    saveAssistantTask(this.repo, current.ID, task);
  } catch (_) {
    c.JSON(500, { error: "保存定时任务失败" });
    return;
  }
  c.JSON(200, task);
}

/**
 * 删除指定个人助手定时任务并清理其关联会话。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function deleteTask(c) {
  const [current, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录后使用 AI 助手" });
    return;
  }
  const id = c.Param("id");
  const [task] = this.repo.AssistantTask(current.ID, id);
  try {
    deleteAssistantTask(this.repo, current.ID, id);
  } catch (_) {
    c.JSON(404, { error: "定时任务不存在" });
    return;
  }
  if (task && (task.SessionID || "").trim() !== "") {
    try {
      this.deleteConversation(current.ID, task.SessionID);
    } catch (_) {}
  }
  this.deleteScheduledSessionsForTask(id);
  c.JSON(200, { ok: true });
}

/**
 * 立即异步触发一次指定个人助手定时任务。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function runTaskNow(c) {
  const { assistantModelUnspecified, errFeatureCredentials } = require("./feature_model.js"); // 尚未转写的同包文件，保留未来路径
  const [current, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录后使用 AI 助手" });
    return;
  }
  const [user, userOk] = this.repo.User(current.ID);
  let task = new assistantTask();
  let loadErr = null;
  try {
    task = loadAssistantTask(this.repo, current.ID, c.Param("id"));
  } catch (err) {
    loadErr = err;
  }
  const model = scheduledAssistantDefault(this.repo, user, task.Model);
  const [engine] = assistantModelEngine(model);
  if (!userOk || !scheduleHasPersonalCredential(this.repo, user, engine)) {
    const msg = assistantModelUnspecified(model) ? errFeatureCredentials.message : assistantEngineMissingKey(engine);
    c.JSON(400, { error: msg });
    return;
  }
  if (loadErr !== null) {
    c.JSON(404, { error: "定时任务不存在" });
    return;
  }
  if (this.active && this.active[assistantTaskActiveKey(task.ID, current.ID)]) {
    c.JSON(429, { error: "该定时任务正在运行，请稍后重试" });
    return;
  }
  Promise.resolve().then(() => this.runStoredAssistantTask(user, task));
  c.JSON(202, task);
}

/**
 * 启动个人助手定时任务的后台 30 秒周期巡检定时器。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @returns {void} 无返回值。
 */
function startTaskTicker() {
  if (process.env.AGENTFLOW_ASSISTANT_TASKS === "0") {
    return;
  }
  setInterval(() => {
    this.tickAssistantTasks();
  }, assistantTaskTickInterval);
}

/**
 * 扫描所有到期且启用的个人助手定时任务并逐个触发执行。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @returns {void} 无返回值。
 */
function tickAssistantTasks() {
  if (!this || !this.repo) {
    return;
  }
  for (const item of listDueAssistantTasks(this.repo, new Date()) || []) {
    const [user, ok] = this.repo.User(item.UserID);
    if (!ok) {
      continue;
    }
    this.runStoredAssistantTask(user, item.Task);
  }
}

/**
 * 执行一条已存储的定时任务并将最新状态与结果回写仓储。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} user 任务归属用户。
 * @param {assistantTask} task 任务对象。
 * @returns {void} 无返回值。
 */
function runStoredAssistantTask(user, task) {
  const { inflightTasks } = require("./inflight.js"); // 尚未转写的同包文件，保留未来路径
  const done = inflightTasks.Add();
  try {
    const ctx = withAssistantSessionOrigin({}, AssistantSourceScheduled, task.ID);
    try {
      this.executeAssistantTask(ctx, user, task);
    } catch (err) {
      if (err === errAssistantBusy) {
        return;
      }
      console.log(`assistant task ${task.ID} user=${user.ID} failed`);
    }
    try {
      this.repo.SaveAssistantTaskResult(user.ID, task);
    } catch (_) {}
  } finally {
    done();
  }
}

/**
 * 以标准助手对话轮次执行一条无人值守定时任务，并把结果读回 task 对象。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} ctx 上下文。
 * @param {object} user 执行用户。
 * @param {assistantTask} task 任务对象（会就地更新状态、结果与会话 ID）。
 * @returns {void} 无返回值；执行失败或忙碌时抛出错误。
 */
function executeAssistantTask(ctx, user, task) {
  const { withAssistantExecMode, assistantExecModeForApproval, assistantExecModeFrom } = require("./assistant_write.js");
  const { assistantModelUnspecified, errFeatureCredentials } = require("./feature_model.js"); // 尚未转写的同包文件，保留未来路径
  const { domainUserToAuth } = require("./auth_tokens.js"); // 尚未转写

  const origin = assistantSessionOriginFrom(ctx);
  if (origin.Source === "") origin.Source = AssistantSourceScheduled;
  if (origin.TaskID === "") origin.TaskID = (task.ID || "").trim();
  ctx = withAssistantSessionOrigin(ctx, origin.Source, origin.TaskID);

  const activeKey = assistantTaskActiveKey(origin.TaskID, user.ID);
  if (!this.active) {
    this.active = {};
  }
  if (this.active[activeKey]) {
    throw errAssistantBusy;
  }
  this.active[activeKey] = true;
  try {
    const policy = scheduledSessionPolicyFrom(ctx);
    const timeout = policy.Timeout || DefaultScheduleTimeoutMinutes * 60 * 1000;
    const deadline = Date.now() + timeout;
    ctx = { ...ctx, deadline };

    try {
      task.References = this.normalizeScheduledReferencesIn(ctx, task.ProjectID, task.References);
    } catch (err) {
      task.LastStatus = "error";
      task.LastError = err.message;
      throw err;
    }
    let messageReferences;
    try {
      messageReferences = this.scheduledMessageReferences(task.ProjectID, task.References);
    } catch (err) {
      task.LastStatus = "error";
      task.LastError = err.message;
      throw err;
    }
    ctx = withAssistantExecMode(ctx, assistantExecModeForApproval(AssistantApprovalAuto));
    const mode = assistantExecModeFrom(ctx);

    task.NotificationResult = "";
    task.LastStatus = "running";
    task.LastError = "";
    task.LastRunAt = new Date();
    if ((task.ID || "").trim() !== "") {
      try {
        saveAssistantTask(this.repo, user.ID, task);
      } catch (_) {}
    }
    let model = scheduledAssistantDefault(this.repo, user, task.Model);
    const [engine] = assistantModelEngine(model);
    const machine = scheduleLoginRunner(this.repo, user.ID, engine);
    const machineOffline = machine.ID !== "" && machine.Status !== RunnerStatusOnline;

    const fail = (msg) => {
      if (Date.now() >= deadline) {
        task.LastStatus = "error";
        task.LastError = "定时任务执行超时";
        const err = new Error("context deadline exceeded");
        err.name = "TimeoutError";
        throw err;
      }
      if (machineOffline) {
        msg = `默认执行机器 ${firstNonEmpty(machine.Name, machine.ID)} 已离线。${msg}`;
      }
      task.LastStatus = "error";
      task.LastError = msg;
      throw new Error(msg);
    };

    let target = null;
    if (machine.ID !== "" && !machineOffline) {
      target = new AssistantExecutionTarget({ Pool: ExecutionModeRunner, RunnerID: machine.ID });
    } else {
      const [key] = assistantEngineCredential(user, engine);
      if (key === "") {
        if (machineOffline) {
          fail(`未配置 ${assistantEngineLabel(engine)} API Key。请启动 Runner，或在个人配置中填写 Key 后重试`);
        }
        if (assistantModelUnspecified(model)) {
          fail(errFeatureCredentials.message);
        }
        fail(assistantEngineMissingKey(engine));
      }
      try {
        model = scheduledRunModel(ctx, model, user);
      } catch (err) {
        fail(err.message);
      }
    }
    const [cliEngine] = assistantModelEngine(model);
    let prevSession = (task.SessionID || "").trim();
    let sessionID = newAssistantSessionID();
    const now = new Date();
    const prompt = new AssistantMessage({
      Role: "user",
      Content: scheduledAssistantPrompt(task, mode),
      AuthorID: user.ID,
      AuthorName: user.LoginName,
      CreatedAt: now,
      References: messageReferences,
    });
    let pending = new assistantConversation({
      ID: sessionID,
      Title: "定时 · " + task.Name,
      ProjectID: task.ProjectID,
      Model: model,
      Executor: cliEngine,
      ExecutionTarget: target,
      Source: origin.Source,
      TaskID: origin.TaskID,
      Messages: [prompt],
    });
    if (policy.Continue !== "") {
      const [prev, ok] = this.repo.AssistantSession(user.ID, policy.Continue);
      if (ok && prev.Source === origin.Source && prev.TaskID === origin.TaskID && prev.ProjectID === task.ProjectID) {
        pending = new assistantConversation({
          ...prev,
          Model: model,
          Executor: cliEngine,
          ExecutionTarget: target,
          Messages: [...(prev.Messages || []), prompt],
        });
        sessionID = prev.ID;
      }
    }
    const req = {
      ApprovalMode: AssistantApprovalAuto,
      ProjectID: task.ProjectID,
      SessionID: sessionID,
      Model: model,
      Executor: cliEngine,
      ExecutionTarget: target,
      Messages: pending.Messages,
    };
    const g = new AssistantGeneration({
      StartedAt: now,
      ActorID: user.ID,
      ActorName: user.LoginName,
      ID: newAssistantSessionID(),
      SessionID: sessionID,
      UserID: user.ID,
      ProjectID: task.ProjectID,
      Status: "running",
      Events: [],
      MessageCount: req.Messages.length,
    });
    try {
      this.repo.BeginAssistantGeneration(g, pending);
    } catch (err) {
      try {
        if (policy.Continue === sessionID) {
          fail("固定会话正在使用中或已更新：" + err.message);
        } else {
          fail("无法创建定时任务会话");
        }
      } catch (_) {}
      throw err;
    }
    task.SessionID = sessionID;
    task.Model = model;
    if (typeof policy.Opened === "function") {
      policy.Opened(sessionID);
    }
    if (typeof policy.ReportUsage === "function") {
      ctx = {
        ...ctx,
        [scheduledUsageReportKey]: new scheduledUsageReport({ GenerationID: g.ID, Report: policy.ReportUsage }),
      };
    }
    this.executeGeneration(ctx, req, g, domainUserToAuth(user));
    let taskIDForCleanup = origin.TaskID;
    if (policy.KeepHistory) {
      prevSession = "";
      taskIDForCleanup = "";
    }
    try {
      this.readScheduledTurn(user, task, g, req.Messages.length, prevSession, taskIDForCleanup);
    } catch (err) {
      if (Date.now() >= deadline) {
        fail(err.message);
      }
      if (machineOffline) {
        fail("使用个人 API Key 执行失败。" + err.message);
      }
      throw err;
    }
  } finally {
    delete this.active[activeKey];
  }
}

/**
 * 读取定时任务刚完成的那一轮回复，剥离通知块、校验草稿落库并清理旧会话。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} user 执行用户。
 * @param {assistantTask} task 任务对象。
 * @param {AssistantGeneration} g 生成记录。
 * @param {number} prompts 本轮用户消息所在下标后一位。
 * @param {string} prevSession 上一次会话 ID。
 * @param {string} taskID 任务 ID。
 * @returns {void} 无返回值；未返回有效结果或草稿未落库时抛出错误。
 */
function readScheduledTurn(user, task, g, prompts, prevSession, taskID) {
  const { jsonObject } = require("./assistant.js");
  const fail = (msg) => {
    task.LastStatus = "error";
    task.LastError = msg;
    throw new Error(msg);
  };
  const [session, ok] = this.repo.AssistantSession(user.ID, g.SessionID);
  let reply = null;
  if (ok && session.Messages.length > prompts && session.Messages[prompts].Role === "assistant") {
    reply = session.Messages[prompts];
  }
  if (!reply || reply.Unfinished !== "") {
    let msg = reply ? reply.Unfinished : "";
    const [latest, found] = this.readGeneration(user.ID, g.SessionID);
    if (found && latest.ID === g.ID) {
      msg = firstNonEmpty(msg, latest.Error);
    }
    fail(firstNonEmpty((msg || "").trim(), "未返回结果"));
  }
  let content = { message: "", drafts: [] };
  try {
    content = JSON.parse(reply.Content) || content;
  } catch (_) {}
  const raw = (content.message || "").trim();
  let message = raw;
  const [, cleaned, has] = ParseNotificationResult(raw);
  if (has && (cleaned || "").trim() !== "") {
    message = cleaned.trim();
    try {
      const payload = JSON.parse(reply.Content);
      if (payload && typeof payload === "object") {
        payload.message = message;
        reply.Content = jsonObject(payload);
        saveAssistantConversation(this.repo, user.ID, session);
      }
    } catch (err) {
      console.log(`scheduled assistant notification strip session=${g.SessionID}: ${err.message}`);
    }
  }
  task.NotificationResult = NotificationText(raw, 18000);
  task.LastMessage = truncateRunes(message, 400);
  if (message === "" && (!content.drafts || content.drafts.length === 0)) {
    fail("未返回结果");
  }
  for (const draft of content.drafts || []) {
    if (!draft.saved) {
      fail("部分平台写入未落库");
    }
  }
  task.LastStatus = "ok";
  task.LastError = "";
  if (prevSession !== "" && prevSession !== g.SessionID) {
    try {
      this.deleteConversation(user.ID, prevSession);
    } catch (_) {}
  }
  if (taskID !== "") {
    this.deleteScheduledSessionsExcept(taskID, g.SessionID);
  }
}

/**
 * 拼装无人值守定时任务的提示词前缀、执行规则与通知说明。
 * @param {assistantTask} task 定时任务对象。
 * @param {object} mode 执行模式（assistantExecMode）。
 * @returns {string} 完整提示词文本。
 */
function scheduledAssistantPrompt(task, mode) {
  let prefix =
    `这是当前项目「${task.ProjectID}」下的无人值守定时任务「${task.Name}」。直接调用当前项目和个人已安装的 MCP，以及 agentflow__* 平台工具，读写立即生效。issues_save 把需求 id 放在 body.id（也可同时放 path.id）。` +
    "运行期间没有人回答问题或确认操作：不要向用户提问或等待确认，有歧义时按最合理、影响最小的理解执行并在汇报里写明假设；某项条件不满足时跳过该项并说明原因，继续处理其余项。" +
    "除非提示词明确要求，不要为完成任务新建或修改沙箱、角色、SOP、项目等平台配置。" +
    "要查看、审查、合并 GitHub 的 PR 或关闭 Issue 时，先调用 workbench_workspace_open 进入工作区，直接用 gh（平台按主机提供令牌），其他 API 用 git credential fill 按主机取令牌；不要在输出里打印令牌。" +
    "全部完成后用自然语言汇报结果。";
  if (mode && mode.DeferSOP) {
    prefix += " 不要调用 issues_dispatch、runs_start、schedule_jobs_run、schedule_jobs_save；需要派发 SOP 时请单独创建触发任务。";
  } else {
    prefix +=
      " 与主页 AI 对话的完全权限模式使用相同的工具和执行权限；按提示词调用 SOP、平台工具、工作区及浏览器工具完成任务。" +
      " 启动、派发或重试 SOP 时直接调用平台工具并保留返回的运行 ID。需要等待 SOP 结果时，用 agentflow__runs_wait，path.id 填派发结果的 runId（runs_start 返回 id）。" +
      "只有 timedOut=true 才继续等待同一运行。收到终态（succeeded、failed、cancelled）或 waiting、paused 后结束等待并如实汇报，必要时用 runs_get 查看原因。";
  }
  return prefix + " 按下面的提示词原文执行。\n" + task.Prompt + NotificationAIInstructions(task.Notifications);
}

/**
 * 校验并规范化定时任务字段（名称、Cron 或间隔秒数、起止时间戳与历史字段继承）。
 * @param {assistantTask} input 输入任务对象。
 * @param {assistantTask} existing 已存在任务对象。
 * @returns {assistantTask} 规范化后的任务对象；校验失败时抛出错误。
 */
function normalizeAssistantTask(input, existing) {
  const out = new assistantTask({ ...input });
  out.ID = assistantTaskID(out.ID);
  out.Name = (out.Name || "").trim();
  out.Prompt = (out.Prompt || "").trim();
  out.Model = (out.Model || "").trim();
  out.ProjectID = (out.ProjectID || "").trim();
  out.Cron = (out.Cron || "").trim();
  if (out.Name === "" || out.Prompt === "") {
    throw new Error("请填写任务名称和指令");
  }
  if (out.ProjectID === "") {
    throw new Error("请先在顶栏选择项目后再保存定时任务");
  }
  if ([...out.Name].length > 80) {
    throw new Error("任务名称过长");
  }
  if (out.Cron !== "") {
    try {
      parseAssistantCron(out.Cron);
    } catch (_) {
      throw new Error("Cron 表达式无效，需为 5 段（分 时 日 月 周，东八区），例如 0 * * * *");
    }
    out.IntervalSec = 0;
  } else {
    if (out.IntervalSec < assistantTaskMinInterval) {
      throw new Error("间隔至少 60 秒，或改用 Cron 表达式");
    }
    if (out.IntervalSec > assistantTaskMaxInterval) {
      throw new Error("间隔过长");
    }
  }
  const now = new Date();
  if (!existing || existing.ID === "") {
    if (out.ID === "") {
      out.ID = newAssistantTaskID();
    }
    out.CreatedAt = now;
    out.LastRunAt = now;
    out.LastStatus = "idle";
  } else {
    if (out.ID === "") {
      out.ID = existing.ID;
    }
    out.CreatedAt = existing.CreatedAt;
    out.SessionID = firstNonEmpty(out.SessionID, existing.SessionID);
    if (!out.LastRunAt) out.LastRunAt = existing.LastRunAt;
    if (!out.LastStatus) out.LastStatus = existing.LastStatus;
    if (!out.LastMessage) out.LastMessage = existing.LastMessage;
    if (!out.LastError && out.LastStatus !== "ok") out.LastError = existing.LastError;
  }
  out.UpdatedAt = now;
  return out;
}

/**
 * 构造定时任务并发防重入锁键。
 * @param {string} taskID 任务 ID。
 * @param {number} userID 用户 ID。
 * @returns {string} 活跃键字符串。
 */
function assistantTaskActiveKey(taskID, userID) {
  taskID = (taskID || "").trim();
  if (taskID !== "") {
    return "task/" + taskID;
  }
  return "task-user/" + String(userID);
}

/**
 * 生成新的定时任务 ID（`at` 前缀 + 36 进制纳秒时间戳）。
 * @returns {string} 唯一任务 ID。
 */
function newAssistantTaskID() {
  const nano = BigInt(Date.now()) * 1000000n + (process.hrtime.bigint() % 1000000n);
  return "at" + nano.toString(36);
}

/**
 * 规范化定时任务 ID。
 * @param {string} id 原始 ID。
 * @returns {string} 安全 ID。
 */
function assistantTaskID(id) {
  return assistantRecordID(id);
}

/**
 * 返回参数列表中首个去空白后非空的字符串。
 * @param {...string} values 字符串列表。
 * @returns {string} 首个非空字符串或空字符串。
 */
function firstNonEmpty(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") {
      return value;
    }
  }
  return "";
}

/**
 * 解析定时任务实际执行的模型，严禁静默切换为其他模型（CodeBuddy 未命中缓存时先刷新一次）。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {string} requested 请求的模型 ID。
 * @param {object} user 执行用户。
 * @returns {string} 校验通过的模型 ID；不可用时抛出错误。
 */
function scheduledRunModel(ctx, requested, user) {
  requested = (requested || "").trim();
  const [engine, id] = assistantModelEngine(requested);
  if (engine === assistantEngineCodeBuddy) {
    const env = user.CodeBuddyInternetEnvironment;
    const catalog = withCodeBuddyPersonalModels(ctx, loadAssistantModels(env, user.CodeBuddyAPIKey), user);
    if (id === "" || codeBuddyIsDefaultModel(id)) {
      return catalog.Default;
    }
    if (assistantAllowedModel(id, catalog) === id) {
      return id;
    }
    refreshOfficialCodeBuddyModels(ctx, user);
    if (assistantAllowedModel(id, loadAssistantModels(env, user.CodeBuddyAPIKey)) === id) {
      return id;
    }
  } else if (assistantAllowedUserModel(requested, new assistantModelCatalog(), user) === requested) {
    return requested;
  }
  throw new Error(`定时任务指定的模型 ${requested} 在负责人的账号下不可用，本次没有运行；请在定时任务里改选可用的模型`);
}

/**
 * 去除首尾空白后按 Unicode 字符数截断字符串。
 * @param {string} text 原始文本。
 * @param {number} max 最大字符数。
 * @returns {string} 截断后的文本。
 */
function truncateRunes(text, max) {
  return limitRunes((text || "").trim(), max);
}

/**
 * 按 Unicode 字符数截断字符串，超出时末尾附加省略号 `…`。
 * @param {string} text 原始文本。
 * @param {number} max 最大字符数。
 * @returns {string} 截断后的文本。
 */
function limitRunes(text, max) {
  const runes = [...String(text || "")];
  if (runes.length <= max) {
    return runes.join("");
  }
  return runes.slice(0, max).join("") + "…";
}

/**
 * 保存个人定时任务。
 * @param {object|null} st 仓储 Store。
 * @param {number} userID 用户 ID。
 * @param {assistantTask} task 任务对象。
 * @returns {void} 无返回值；失败时抛出错误。
 */
function saveAssistantTask(st, userID, task) {
  if (!st) {
    throw new Error("invalid store");
  }
  if (!task.ID) {
    task.ID = newAssistantTaskID();
  }
  if (!task.UpdatedAt) {
    task.UpdatedAt = new Date();
  }
  st.PutAssistantTask(userID, task);
}

/**
 * 读取指定用户的单条个人定时任务。
 * @param {object|null} st 仓储 Store。
 * @param {number} userID 用户 ID。
 * @param {string} id 任务 ID。
 * @returns {assistantTask} 任务对象；不存在时抛出错误。
 */
function loadAssistantTask(st, userID, id) {
  if (!st) {
    throw new Error("task not found");
  }
  const [task, ok] = st.AssistantTask(userID, id);
  if (!ok) {
    throw new Error("task not found");
  }
  return task;
}

/**
 * 列出指定用户的全部个人定时任务。
 * @param {object|null} st 仓储 Store。
 * @param {number} userID 用户 ID。
 * @returns {assistantTask[]} 任务列表；仓储无效时抛出错误。
 */
function listAssistantTasks(st, userID) {
  if (!st) {
    throw new Error("invalid store");
  }
  return st.ListAssistantTasks(userID);
}

/**
 * 删除指定用户的个人定时任务。
 * @param {object|null} st 仓储 Store。
 * @param {number} userID 用户 ID。
 * @param {string} id 任务 ID。
 * @returns {void} 无返回值；不存在时抛出错误。
 */
function deleteAssistantTask(st, userID, id) {
  if (!st) {
    throw new Error("task not found");
  }
  try {
    st.DeleteAssistantTask(userID, id);
  } catch (_) {
    throw new Error("task not found");
  }
}

/**
 * 列出当前时刻已到期的所有启用个人定时任务。
 * @param {object|null} st 仓储 Store。
 * @param {Date} now 当前时间。
 * @returns {assistantDueTask[]|null} 到期任务列表。
 */
function listDueAssistantTasks(st, now) {
  if (!st) {
    return null;
  }
  const due = [];
  for (const task of st.EnabledAssistantTasks() || []) {
    if (!assistantTaskDue(task, now)) {
      continue;
    }
    due.push(new assistantDueTask({ UserID: task.UserID, Task: task }));
  }
  return due;
}

/**
 * 判断单条个人定时任务在 now 时刻是否到期可执行。
 * @param {assistantTask} task 任务对象。
 * @param {Date} now 当前时间。
 * @returns {boolean} 是否到期。
 */
function assistantTaskDue(task, now) {
  if (!task.Enabled) {
    return false;
  }
  const cron = (task.Cron || "").trim();
  if (cron === "" && task.IntervalSec < assistantTaskMinInterval) {
    return false;
  }
  const lastRunMs = task.LastRunAt ? new Date(task.LastRunAt).getTime() : 0;
  if (task.LastStatus === "running" && lastRunMs !== 0 && now.getTime() - lastRunMs < assistantTaskRunStale) {
    return false;
  }
  if (lastRunMs === 0) {
    return true;
  }
  if (cron !== "") {
    try {
      const next = nextAssistantCron(cron, new Date(lastRunMs));
      return next.getTime() <= now.getTime();
    } catch (_) {
      return false;
    }
  }
  return now.getTime() - lastRunMs >= task.IntervalSec * 1000;
}

/**
 * 将定时任务 CRUD、巡检与执行方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantTasksMethods(HandlersClass) {
  HandlersClass.prototype.listTasks = listTasks;
  HandlersClass.prototype.putTask = putTask;
  HandlersClass.prototype.deleteTask = deleteTask;
  HandlersClass.prototype.runTaskNow = runTaskNow;
  HandlersClass.prototype.startTaskTicker = startTaskTicker;
  HandlersClass.prototype.tickAssistantTasks = tickAssistantTasks;
  HandlersClass.prototype.runStoredAssistantTask = runStoredAssistantTask;
  HandlersClass.prototype.executeAssistantTask = executeAssistantTask;
  HandlersClass.prototype.readScheduledTurn = readScheduledTurn;
}

module.exports = {
  assistantTask,
  assistantDueTask,
  errAssistantBusy,
  assistantTaskTickInterval,
  assistantTaskRunStale,
  assistantTaskMinInterval,
  assistantTaskMaxInterval,
  scheduledAssistantPrompt,
  normalizeAssistantTask,
  assistantTaskActiveKey,
  newAssistantTaskID,
  assistantTaskID,
  firstNonEmpty,
  scheduledRunModel,
  truncateRunes,
  limitRunes,
  saveAssistantTask,
  loadAssistantTask,
  listAssistantTasks,
  deleteAssistantTask,
  listDueAssistantTasks,
  assistantTaskDue,
  attachAssistantTasksMethods,
};
