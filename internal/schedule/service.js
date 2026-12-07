// service.js —— 对应 Go 文件：internal/schedule/service.go
//
// 文件作用与职责边界：
// 实现定时任务调度服务（`Service`）：负责 15 秒周期到期扫描、服务重启后的中断任务恢复、
// 串行化需求扫描与 SOP 派发、AI 提示词助手执行与用量记录、基线阻断器合并、
// 以及单次执行记录（`ScheduleJobExecution`）的持久化。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Mutex`（`mu`、`dispatchMu`）在单线程 JS 中直接略去；
// - Go 的 `chan struct{}` 停止信号与 `time.NewTicker(15 * time.Second)` 译为 `setInterval` + 停止标志；
// - Go 的 `go func()` 异步执行译为 `Promise.resolve().then(...)`；
// - Go 的 `(domain.ScheduleJob, error)` 译为成功返回任务对象、失败 `throw Error`。

"use strict";

const { Next } = require("../cronexpr/cron.js");
const { NotificationText, ParseNotificationResult } = require("../domain/notification_template.js");
const { NewTraceID } = require("../domain/schedule_execution.js");
const {
  ScheduleJobKind,
  ScheduleJobExecutionID,
  ScheduleJobExecution,
  ScheduleJobExecutionRun,
} = require("../domain/schedule.js");

const ErrAlreadyRunning = new Error("该定时任务正在运行");
const errNotDue = new Error("schedule job is not due");
const interruptedReason = "上次运行中断（服务重启）";

/**
 * 单次 AI 提示词定时运行的结果对象（对应 Go `AssistantRunResult` 结构体）。
 */
class AssistantRunResult {
  /**
   * 创建 AI 运行结果对象，按 Go 零值初始化字段。
   *
   * @param {Partial<AssistantRunResult>} [init={}] 可选初始字段值。
   * @returns {AssistantRunResult} 新的 `AssistantRunResult` 实例。
   */
  constructor(init = {}) {
    this.Message = init.Message ?? "";
    this.SessionID = init.SessionID ?? "";
    this.Model = init.Model ?? "";
    this.Usage = init.Usage ?? null;
  }
}

/**
 * 定时任务调度服务（对应 Go `Service` 结构体）。
 */
class Service {
  /**
   * 创建调度服务实例，按 Go 零值初始化字段。
   *
   * @param {Partial<Service>} [init={}] 可选初始字段值。
   * @returns {Service} 新的 `Service` 实例。
   */
  constructor(init = {}) {
    this.repo = init.repo ?? null;
    this.sync = init.sync ?? null;
    this.dispatch = init.dispatch ?? null;
    this.runDispatch = init.runDispatch ?? null;
    this.guard = init.guard ?? null;
    this.assistant = init.assistant ?? null;
    this.assistantRun = init.assistantRun ?? null;
    this.ticker = init.ticker ?? null;
    this.stopped = init.stopped ?? false;
    this.startedAt = init.startedAt ?? null;
    this.running = init.running ?? {};
    this.lastFinishedAt = init.lastFinishedAt ?? {};
  }

  /**
   * 注入基线阻断检查回调，在派发 SOP 前检测各仓库是否存在集成阻断。
   *
   * @param {function(Object, Array<Object>): Object.<string, Object>} g 基线检查函数。
   * @returns {void} 无返回值。
   */
  SetBaselineGuard(g) {
    this.guard = g;
  }

  /**
   * 注入简化版 AI 提示词预处理回调。
   *
   * @param {function(Object): string} fn 提示词执行函数。
   * @returns {void} 无返回值。
   */
  SetAssistantPrep(fn) {
    this.assistant = fn;
  }

  /**
   * 注入可上报 Studio 会话 ID 与 Token 用量的 AI 提示词执行回调。
   *
   * @param {function(Object, function(string): void): AssistantRunResult} fn 会话版提示词执行函数。
   * @returns {void} 无返回值。
   */
  SetAssistantSessionPrep(fn) {
    this.assistantRun = fn;
  }

  /**
   * 注入返回启动后 `runID` 的 SOP 派发函数，供执行记录关联运行。
   *
   * @param {function(Object, Object, string): string} d 运行派发函数。
   * @returns {void} 无返回值。
   */
  SetRunDispatcher(d) {
    this.runDispatch = d;
  }

  /**
   * 立即启动定时调度器并恢复服务重启前中断的任务。
   *
   * @returns {void} 无返回值。
   */
  Start() {
    this.StartAfter(null);
  }

  /**
   * 立即启动 15 秒周期定时器，并等待可选的 `recoveryGate` Promise 完成后再标记历史中断任务为失败。
   * 使用场景：平滑交接重启期间避免误杀前任进程仍在执行的任务。
   *
   * @param {Promise<void> | null} recoveryGate 可选恢复门控 Promise（`null` 表示立即恢复）。
   * @returns {void} 无返回值。
   */
  StartAfter(recoveryGate) {
    if (this.ticker != null) {
      return;
    }
    this.stopped = false;
    this.startedAt = new Date();
    if (recoveryGate == null) {
      this.recoverInterruptedJobs();
    } else {
      Promise.resolve(recoveryGate).then(() => {
        if (!this.stopped) {
          this.recoverInterruptedJobs();
        }
      });
    }
    this.ticker = setInterval(() => {
      if (!this.stopped) {
        this.runDueJobs();
      }
    }, 15 * 1000);
  }

  /**
   * 停止周期定时器；已在执行中的任务继续运行至结束。
   *
   * @returns {void} 无返回值。
   */
  Stop() {
    if (this.ticker == null || this.stopped) {
      return;
    }
    this.stopped = true;
    clearInterval(this.ticker);
    this.ticker = null;
  }

  /**
   * 将数据库中遗留为 `running` 状态的定时任务及早于本次启动时间的执行记录标记为重启中断失败。
   *
   * @returns {void} 无返回值。
   */
  recoverInterruptedJobs() {
    for (const job of this.repo.ScheduleJobs() ?? []) {
      if (job.LastStatus !== "running") {
        continue;
      }
      job.LastStatus = "failed";
      job.LastError = interruptedReason;
      console.log(`schedule job ${job.ID} trace=${job.LastTraceID}: ${interruptedReason}`);
      this.saveResult(job);
    }
    const cutoff = this.startedAt ?? new Date();
    try {
      this.repo.FailRunningScheduleJobExecutions(cutoff, interruptedReason);
    } catch (err) {
      console.log(`schedule executions recover: ${err.message}`);
    }
  }

  /**
   * 以当前 UTC 时间扫描并异步触发所有到期的定时任务。
   *
   * @returns {void} 无返回值。
   */
  runDueJobs() {
    this.runDueJobsAt(new Date());
  }

  /**
   * 在指定时间点检查全部定时任务，认领已到期任务并异步派发执行。
   *
   * @param {Date} now 判定基准时间。
   * @returns {void} 无返回值。
   */
  runDueJobsAt(now) {
    for (const job of this.repo.ScheduleJobs() ?? []) {
      let claimed;
      try {
        claimed = this.claimJob(job.ID, now);
      } catch (err) {
        if (err === ErrAlreadyRunning || err?.cause === ErrAlreadyRunning || err === errNotDue || err?.cause === errNotDue) {
          continue;
        }
        console.log(`schedule job ${job.ID}: ${err.message}`);
        continue;
      }
      this.executeAsync(claimed, "timer");
    }
  }

  /**
   * 按定时触发来源同步执行指定定时任务。
   *
   * @param {string} id 定时任务 ID。
   * @returns {Object} 执行完成后的 `domain.ScheduleJob`。
   */
  RunJob(id) {
    return this.runJob(id, "timer");
  }

  /**
   * 按手动触发来源同步执行指定定时任务。
   *
   * @param {string} id 定时任务 ID。
   * @returns {Object} 执行完成后的 `domain.ScheduleJob`。
   */
  RunNow(id) {
    return this.runJob(id, "manual_run");
  }

  /**
   * 认领定时任务、持久化 `lastStatus="running"` 后立即返回，并在后台异步执行；关闭 HTTP 连接不会取消运行。
   * 使用场景：前端点击「立即运行」异步触发。
   *
   * @param {string} id 定时任务 ID。
   * @returns {Object} 已标记为运行中的 `domain.ScheduleJob`。
   */
  StartNow(id) {
    const job = this.claim(id);
    this.executeAsync(job, "manual_run");
    return job;
  }

  /**
   * 在后台微任务中执行已认领的定时任务，并在 `finally` 中释放运行态占位。
   *
   * @param {Object} job 已认领的定时任务对象。
   * @param {string} triggerOrigin 触发来源（`"timer"` 或 `"manual_run"`）。
   * @returns {void} 无返回值。
   */
  executeAsync(job, triggerOrigin) {
    Promise.resolve().then(() => {
      try {
        this.execute(job, triggerOrigin);
      } catch (execErr) {
        console.log(`schedule job ${job.ID} trace=${job.LastTraceID}: ${execErr.message}`);
      } finally {
        this.release(job.ID);
      }
    });
  }

  /**
   * 同步认领、执行并释放单个定时任务。
   *
   * @param {string} id 定时任务 ID。
   * @param {string} triggerOrigin 触发来源。
   * @returns {Object} 更新后的 `domain.ScheduleJob`。
   */
  runJob(id, triggerOrigin) {
    const job = this.claim(id);
    try {
      return this.execute(job, triggerOrigin);
    } finally {
      this.release(job.ID);
    }
  }

  /**
   * 无到期时间校验地直接认领指定定时任务。
   *
   * @param {string} id 定时任务 ID。
   * @returns {Object} 已持久化为 `running` 状态的任务对象。
   */
  claim(id) {
    return this.claimJob(id, null);
  }

  /**
   * 校验任务存在、未运行中且（当 `dueAt` 非空时）已到期，然后占用运行态并持久化新 TraceID。
   *
   * @param {string} id 定时任务 ID。
   * @param {Date | null} dueAt 可选到期判定时间；为 `null` 时跳过到期判定。
   * @returns {Object} 持久化后的任务对象。
   */
  claimJob(id, dueAt) {
    const [job, ok] = this.repo.ScheduleJob(id);
    if (!ok) {
      throw new Error("schedule job not found");
    }
    if (this.running[id] || job.LastStatus === "running") {
      throw ErrAlreadyRunning;
    }
    if (dueAt != null) {
      const candidate = { ...job };
      // 任务运行期间错过的 Cron 触发直接丢弃而非排队：以上次完成时间作为下界。
      const finished = this.lastFinishedAt[id];
      if (
        (job.Cron ?? "").trim() !== "" &&
        finished != null &&
        (candidate.LastRunAt == null || finished.getTime() > candidate.LastRunAt.getTime())
      ) {
        candidate.LastRunAt = finished;
      }
      if (!jobDue(candidate, dueAt)) {
        throw errNotDue;
      }
    }
    this.running[id] = true;
    job.LastRunAt = new Date();
    job.LastStatus = "running";
    job.LastError = "";
    job.LastDispatched = 0;
    job.LastPulled = 0;
    job.LastAssistantMessage = "";
    job.NotificationResult = "";
    job.LastSessionID = "";
    job.LastTraceID = NewTraceID();
    return this.saveResult(job);
  }

  /**
   * 释放任务运行态占位并记录最近完成时间。
   *
   * @param {string} id 定时任务 ID。
   * @returns {void} 无返回值。
   */
  release(id) {
    delete this.running[id];
    this.lastFinishedAt[id] = new Date();
  }

  /**
   * 为已认领的任务创建执行记录并执行任务主体。
   *
   * @param {Object} job 定时任务对象。
   * @param {string} triggerOrigin 触发来源。
   * @returns {Object} 执行完成后的任务对象。
   */
  execute(job, triggerOrigin) {
    const exec = this.beginExecution(job, triggerOrigin);
    return this.executeJob(job, triggerOrigin, exec);
  }

  /**
   * 执行定时任务主体：依次运行可选 AI 提示词、扫描符合条件的需求、执行基线阻断校验并按上限派发 SOP。
   *
   * @param {Object} job 定时任务对象。
   * @param {string} triggerOrigin 触发来源。
   * @param {Object | null} exec 当前 `ScheduleJobExecution` 记录对象。
   * @returns {Object} 保存后的任务对象。
   */
  executeJob(job, triggerOrigin, exec) {
    const finish = (result, err) => {
      this.finishExecution(exec, result);
      const saved = this.saveResult(result);
      if (err != null) {
        err.job = saved;
        throw err;
      }
      return saved;
    };

    if ((this.assistant != null || this.assistantRun != null) && ((job.AssistantPrompt ?? "").trim() !== "" || (job.SharedTaskID ?? "") !== "")) {
      let run = new AssistantRunResult();
      let prepErr = null;
      try {
        run = this.runAssistant(job, exec);
      } catch (err) {
        prepErr = err;
        if (err?.runResult) {
          run = err.runResult;
        }
      }
      const msg = run.Message ?? "";
      let sessionID = run.SessionID ?? "";
      if (sessionID === "" && exec != null) {
        sessionID = exec.SessionID ?? "";
      }
      if (exec != null && typeof exec.RecordUsage === "function") {
        exec.RecordUsage(run.Model, run.Usage);
      }
      job.LastSessionID = sessionID;
      if (sessionID !== "" && job.UsesFixedSession()) {
        job.FixedSessionID = sessionID;
      }
      job.NotificationResult = NotificationText(msg, 18000);
      const [, plain] = ParseNotificationResult(msg);
      job.LastAssistantMessage = NotificationText(plain, 1200);
      if (prepErr != null) {
        job.LastStatus = "failed";
        job.LastError = prepErr.message;
        job.LastPulled = 0;
        job.Blockers = null;
        return finish(job, prepErr);
      }
    }
    if (!job.DispatchesSOP()) {
      job.LastPulled = 0;
      job.LastDispatched = 0;
      job.LastStatus = "success";
      job.LastError = "";
      job.Blockers = null;
      return finish(job, null);
    }
    const matched = this.matchingIssues(job);
    job.LastPulled = matched.length;
    const eligible = this.eligibleIssues(job, matched);
    let blocked = {};
    if (this.guard != null && eligible.length > 0) {
      try {
        blocked = this.guard(job, eligible) ?? {};
      } catch (guardErr) {
        job.LastStatus = "failed";
        job.LastError = guardErr.message;
        job.LastDispatched = 0;
        job.Blockers = null;
        return finish(job, guardErr);
      }
    }
    let dispatched = 0;
    const limit = job.DispatchLimit();
    for (const issue of eligible) {
      if (dispatched >= limit) {
        break;
      }
      if (issueBlocked(this.repo, issue, blocked)) {
        continue;
      }
      let runID;
      try {
        runID = this.dispatchIssue(job, issue, triggerOrigin);
      } catch (err) {
        if (err.message.includes("已经跑过") || err.message.includes("澄清未达标")) {
          continue;
        }
        job.LastStatus = "failed";
        job.LastError = err.message;
        job.LastDispatched = dispatched;
        job.Blockers = null;
        return finish(job, err);
      }
      if (exec != null) {
        exec.Runs.push(new ScheduleJobExecutionRun({ IssueID: issue.ID, IssueTitle: issue.Title, RunID: runID }));
      }
      dispatched += 1;
    }
    job.LastDispatched = dispatched;
    if (Object.keys(blocked).length > 0) {
      job.LastStatus = "waiting";
      job.LastError = joinBlockReasons(blocked);
      job.Blockers = mergeBlockers(job.Blockers, blocked, new Date());
      return finish(job, null);
    }
    job.LastStatus = "success";
    job.LastError = "";
    job.Blockers = null;
    return finish(job, null);
  }

  /**
   * 调用已注册的 AI 助手回调（优先会话版 `assistantRun`，否则回退简化版 `assistant`）。
   *
   * @param {Object} job 定时任务对象。
   * @param {Object | null} exec 当前执行记录。
   * @returns {AssistantRunResult} AI 助手运行结果。
   */
  runAssistant(job, exec) {
    if (this.assistantRun != null) {
      return this.assistantRun(job, (sessionID) => this.recordOpenedSession(job, exec, sessionID));
    }
    const msg = this.assistant(job);
    return new AssistantRunResult({ Message: msg });
  }

  /**
   * 在提示词尚在执行时即刻持久化已打开的 Studio 会话 ID，防止进程崩溃或重启后丢失关联。
   *
   * @param {Object} job 定时任务对象。
   * @param {Object | null} exec 当前执行记录。
   * @param {string} sessionID 打开的 Studio 会话 ID。
   * @returns {void} 无返回值。
   */
  recordOpenedSession(job, exec, sessionID) {
    if (sessionID === "") {
      return;
    }
    if (exec != null && exec.SessionID !== sessionID) {
      exec.SessionID = sessionID;
      try {
        this.repo.PutScheduleJobExecution(exec);
      } catch (err) {
        console.log(`schedule job ${job.ID} trace=${exec.TraceID}: record session: ${err.message}`);
      }
    }
    try {
      this.repo.SaveScheduleJobRunSession(job.ID, job.LastRunAt, sessionID);
    } catch (err) {
      console.log(`schedule job ${job.ID} trace=${job.LastTraceID}: record session: ${err.message}`);
    }
  }

  /**
   * 派发单个需求到对应工作流（优先 `runDispatch` 以返回 `runID`）。
   *
   * @param {Object} job 定时任务对象。
   * @param {Object} issue 需求对象（`domain.Issue`）。
   * @param {string} triggerOrigin 触发来源。
   * @returns {string} 新建的运行 ID 或 `""`。
   */
  dispatchIssue(job, issue, triggerOrigin) {
    if (this.runDispatch != null) {
      return this.runDispatch(job, issue, triggerOrigin);
    }
    if (this.dispatch == null) {
      throw new Error("schedule dispatcher is not configured");
    }
    this.dispatch(job, issue, triggerOrigin);
    return "";
  }

  /**
   * 创建并落库一条 `running` 状态的定时任务执行记录。
   *
   * @param {Object} job 定时任务对象。
   * @param {string} triggerOrigin 触发来源。
   * @returns {ScheduleJobExecution} 新建的执行记录对象。
   */
  beginExecution(job, triggerOrigin) {
    const traceID = job.LastTraceID || NewTraceID();
    const started = job.LastRunAt ?? new Date();
    const exec = new ScheduleJobExecution({
      ID: ScheduleJobExecutionID(traceID),
      JobID: job.ID,
      JobName: job.Name,
      JobKind: ScheduleJobKind(job),
      ProjectID: job.ProjectID,
      TraceID: traceID,
      TriggerOrigin: triggerOrigin,
      Status: "running",
      StartedAt: started,
    });
    try {
      this.repo.PutScheduleJobExecution(exec);
    } catch (err) {
      console.log(`schedule job ${job.ID} trace=${traceID}: record execution: ${err.message}`);
    }
    return exec;
  }

  /**
   * 在定时任务执行结束时回填终态、耗时与摘要并落库。
   *
   * @param {ScheduleJobExecution | null} exec 执行记录对象。
   * @param {Object} result 执行结束的任务对象。
   * @returns {void} 无返回值。
   */
  finishExecution(exec, result) {
    if (exec == null) {
      return;
    }
    const finished = new Date();
    exec.Status = result.LastStatus;
    exec.Error = result.LastError;
    exec.Pulled = result.LastPulled;
    exec.Dispatched = result.LastDispatched;
    exec.AssistantMessage = result.LastAssistantMessage;
    exec.SessionID = result.LastSessionID;
    exec.FinishedAt = finished;
    if (exec.StartedAt != null) {
      exec.DurationMs = finished.getTime() - exec.StartedAt.getTime();
    }
    try {
      this.repo.PutScheduleJobExecution(exec);
    } catch (err) {
      console.log(`schedule job ${exec.JobID} trace=${exec.TraceID}: record execution: ${err.message}`);
    }
  }

  /**
   * 从已匹配需求中筛选具备派发资格的需求（能解析出工作流、尚无任务、未交付锁定、未关闭且未被自动化忽略）。
   *
   * @param {Object} job 定时任务对象。
   * @param {Array<Object>} matched 初步匹配的需求列表。
   * @returns {Array<Object>} 可派发的需求列表。
   */
  eligibleIssues(job, matched) {
    const eligible = [];
    for (const issue of matched ?? []) {
      if (job.ResolveWorkflow(issue) === "") {
        continue;
      }
      if (
        this.repo.IssueHasTask(issue.ID) ||
        issue.DeliveryLocked() ||
        issue.GongfengClosed() ||
        issue.Status === "done" ||
        issue.Status === "closed" ||
        issue.Status === "cancelled" ||
        issue.AutomationState === "ignored"
      ) {
        continue;
      }
      eligible.push(issue);
    }
    return eligible;
  }

  /**
   * 筛选满足项目、状态与来源条件的全部需求。
   *
   * @param {Object} job 定时任务对象。
   * @returns {Array<Object>} 匹配的需求列表。
   */
  matchingIssues(job) {
    const out = [];
    for (const issue of this.repo.Issues() ?? []) {
      if ((job.ProjectID ?? "") !== "" && issue.ProjectID !== job.ProjectID) {
        continue;
      }
      if (!job.MatchesIssueStatus(issue.Status)) {
        continue;
      }
      if (!job.MatchesIssueSource(issue.Source)) {
        continue;
      }
      out.push(issue);
    }
    return out;
  }

  /**
   * 持久化定时任务运行状态或结果，并重新读取最新存储行返回。
   *
   * @param {Object} result 任务对象。
   * @returns {Object} 存储中的最新任务对象。
   */
  saveResult(result) {
    try {
      if (result.LastStatus === "running") {
        this.repo.PutScheduleJob(result);
      } else {
        this.repo.SaveScheduleJobResult(result);
      }
    } catch (err) {
      console.log(`schedule job ${result.ID} trace=${result.LastTraceID}: save ${result.LastStatus} result: ${err.message}`);
    }
    const [stored, ok] = this.repo.ScheduleJob(result.ID);
    if (ok) {
      return stored;
    }
    return result;
  }
}

/**
 * 创建新的定时任务调度服务实例。
 * 使用场景：控制面启动装配调度模块。
 *
 * @param {Object} st 仓储对象（`repo.Store`）。
 * @param {Object | null} sy 跟踪同步服务（`tracker.Service`）。
 * @param {function(Object, Object, string): void} d 需求派发回调（`Dispatcher`）。
 * @returns {Service} 新的 `Service` 实例。
 */
function New(st, sy, d) {
  return new Service({ repo: st, sync: sy, dispatch: d, running: {}, lastFinishedAt: {} });
}

/**
 * 判断定时任务在 `now` 时刻是否到期（支持 Cron 表达式与固定间隔秒数，最小间隔 30 秒）。
 *
 * @param {Object} job 定时任务对象。
 * @param {Date} now 判定基准时间。
 * @returns {boolean} 是否已到期。
 */
function jobDue(job, now) {
  if (!job.Enabled) {
    return false;
  }
  if (job.LastStatus === "running") {
    return false;
  }
  const cron = (job.Cron ?? "").trim();
  if (cron !== "") {
    if (job.LastRunAt == null) {
      return true;
    }
    try {
      const next = Next(cron, job.LastRunAt);
      return next.getTime() <= now.getTime();
    } catch {
      return false;
    }
  }
  let interval = (job.IntervalSec ?? 0) * 1000;
  if (interval < 30 * 1000) {
    interval = 30 * 1000;
  }
  if (job.LastRunAt == null) {
    return true;
  }
  return now.getTime() - job.LastRunAt.getTime() >= interval;
}

/**
 * 判断需求关联的任一仓库是否处于基线阻断状态。
 *
 * @param {Object} st 仓储对象。
 * @param {Object} issue 需求对象。
 * @param {Object.<string, Object>} blocked 仓库 ID 到阻断对象的映射表。
 * @returns {boolean} 需求是否被阻断。
 */
function issueBlocked(st, issue, blocked) {
  for (const repoID of issueRepositoryIDs(st, issue)) {
    if (Object.prototype.hasOwnProperty.call(blocked, repoID)) {
      return true;
    }
  }
  return false;
}

/**
 * 列出定时派发需求涉及的全部仓库 ID：优先需求自身绑定仓库，其次回退项目默认仓库。
 *
 * @param {Object} st 仓储对象。
 * @param {Object} issue 需求对象。
 * @returns {string[]} 仓库 ID 列表。
 */
function issueRepositoryIDs(st, issue) {
  const ids = issue.EffectiveRepositoryIDs();
  if (ids && ids.length > 0) {
    return ids;
  }
  const [p, ok] = st.Project(issue.ProjectID);
  if (ok) {
    const id = (p.DefaultRepositoryID ?? "").trim();
    if (id !== "") {
      return [id];
    }
  }
  return [];
}

/**
 * 将阻断映射中的非空去重原因用中文分号拼接。
 *
 * @param {Object.<string, Object>} blocked 阻断映射表。
 * @returns {string} 拼接后的阻断摘要文本。
 */
function joinBlockReasons(blocked) {
  const seen = {};
  const parts = [];
  for (const blocker of Object.values(blocked ?? {})) {
    const reason = (blocker.Reason ?? "").trim();
    if (reason === "" || seen[reason]) {
      continue;
    }
    seen[reason] = true;
    parts.push(reason);
  }
  return parts.join("；");
}

/**
 * 将新上报的阻断项与历史阻断列表合并：已持续阻断的仓库保留原有 `Since` 时间戳，并按 `RepositoryID` 升序排列。
 *
 * @param {Array<Object>} prev 历史阻断列表。
 * @param {Object.<string, Object>} blocked 最新阻断映射表。
 * @param {Date} now 当前时间。
 * @returns {Array<Object>} 合并排序后的阻断列表。
 */
function mergeBlockers(prev, blocked, now) {
  const since = {};
  for (const b of prev ?? []) {
    if ((b.RepositoryID ?? "") !== "" && b.Since != null) {
      since[b.RepositoryID] = b.Since;
    }
  }
  const out = [];
  for (const [repoID, rawBlocker] of Object.entries(blocked ?? {})) {
    const b = { ...rawBlocker };
    if ((b.RepositoryID ?? "") === "") {
      b.RepositoryID = repoID;
    }
    if (since[b.RepositoryID] != null) {
      b.Since = since[b.RepositoryID];
    } else {
      b.Since = now;
    }
    out.push(b);
  }
  out.sort((a, b) => (a.RepositoryID < b.RepositoryID ? -1 : a.RepositoryID > b.RepositoryID ? 1 : 0));
  return out;
}

module.exports = {
  ErrAlreadyRunning,
  AssistantRunResult,
  Service,
  New,
};
