"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_generation.go
 * 职责边界：实现异步助手生成的启动（startGeneration）、查询/取消/流式订阅（generation）、
 * 后台执行与工作区租约续租/检查点协程（executeGeneration）、中途转向指令（steerGeneration / followSteer）
 * 及部分转录落盘（commitTurnTranscript）。
 */

const crypto = require("crypto");
const { AssistantMessage, AssistantSourceSOPDesigner } = require("../domain/assistant.js");
const { AssistantGeneration, AssistantSteer } = require("../domain/assistant_generation.js");
const { AssistantFailure } = require("../domain/assistant_diagnostics.js");
const { WithConversationWorkspaceToken } = require("../engine/conversation_workspace.js");
const { AgentCLIAntigravity } = require("../runtime/agent_cli.js");
const { assistantDiagnosticsKey } = require("./assistant_diagnostics.js");
const { assistantRunnerTurnModelKey, assistantRunnerTurnModel } = require("./assistant_effort.js");
const {
  assistantModelEngine,
  assistantEngineCodeBuddy,
  assistantTurnCatalogModel,
  assistantEngineSwitchRefusal,
  assistantConversationEngine,
  assistantModelHasEnginePrefix,
  assistantRequestModel,
  assistantValidEngineModel,
} = require("./assistant_engines.js");
const { draftExecutionTarget } = require("./assistant_execution.js");
const { classifyAssistantFailure } = require("./assistant_failure.js");
const { newAssistantGenerationRecorder } = require("./assistant_generation_recorder.js");
const { assistantLiveGenerations, serveAssistantGenerationStream } = require("./assistant_live.js");
const { requireAssistantApprovalUser, normalizeAssistantApprovalMode } = require("./assistant_approval.js");

const assistantGenerationSinkKey = Symbol("assistantGenerationSinkKey");
const assistantFreshCLIKey = Symbol("assistantFreshCLIKey");

/**
 * 供内部模拟调用 `/api/assistant/chat` 时捕获响应头、状态码与前 16KB 响应体的写入器。
 */
class generationHTTPWriter {
  /**
   * 构造内部 HTTP 响应捕获器。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.header = init.header || {};
    this.body = Buffer.alloc(0);
    this.status = init.status || 200;
  }

  /**
   * 返回响应头映射对象。
   * @returns {object} 响应头对象。
   */
  Header() {
    return this.header;
  }

  /**
   * 记录 HTTP 响应状态码。
   * @param {number} code HTTP 状态码。
   * @returns {void} 无返回值。
   */
  WriteHeader(code) {
    this.status = code;
  }

  /**
   * 追加写入响应体，最多保留前 16384 字节。
   * @param {Buffer|string} p 待写入数据块。
   * @returns {number} 输入数据块长度。
   */
  Write(p) {
    const chunk = Buffer.isBuffer(p) ? p : Buffer.from(String(p || ""), "utf8");
    if (this.body.length < 16384) {
      this.body = Buffer.concat([this.body, chunk]);
    }
    return chunk.length;
  }

  /**
   * 空实现的 Flush 方法，满足流式写入接口。
   * @returns {void} 无返回值。
   */
  Flush() {}
}

/**
 * 启动一轮异步助手生成：校验参数、权限、模型/思考强度与执行机器，写入持久化 running 记录并派发后台执行。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function startGeneration(c) {
  const { decodeLimit } = require("./gin_helpers.js"); // 尚未转写的同包文件，保留未来路径
  const { assistantRequestBodyLimit } = require("./assistant.js");
  const { assistantRecordID, newAssistantSessionID, assistantConversation } = require("./assistant_session.js"); // 尚未转写的同包文件，保留未来路径
  const { normalizeAssistantSurface } = require("./assistant_source.js"); // 尚未转写的同包文件，保留未来路径
  const { sharedTranscriptPrefix } = require("./assistant_shared.js"); // 尚未转写的同包文件，保留未来路径
  const { inflightTasks } = require("./inflight.js"); // 尚未转写的同包文件，保留未来路径

  const [current, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  const [stored, userOk] = this.repo.User(current.ID);
  if (!userOk) {
    c.JSON(400, { error: "当前用户不可用" });
    return;
  }
  const body = {};
  if (!decodeLimit(c, body, assistantRequestBodyLimit)) {
    return;
  }
  const req = body;
  if (body.clientRequestId && (body.clientRequestId.length > 64 || assistantRecordID(body.clientRequestId) !== body.clientRequestId)) {
    c.JSON(400, { error: "发送请求 ID 无效" });
    return;
  }
  if (!requireAssistantApprovalUser(c, current.ID, req.ApprovalUserID)) {
    return;
  }
  try {
    normalizeAssistantSurface(req);
  } catch (err) {
    c.JSON(400, { error: err.message });
    return;
  }
  if (!Array.isArray(req.Messages) || req.Messages.length === 0 || req.Messages[req.Messages.length - 1].Role !== "user") {
    c.JSON(400, { error: "请提供用户消息" });
    return;
  }
  for (const m of req.Messages) {
    if ((m.Role !== "user" && m.Role !== "assistant") || (m.Content || "").trim() === "") {
      c.JSON(400, { error: "消息无效" });
      return;
    }
  }
  if (!req.SessionID) {
    req.SessionID = newAssistantSessionID();
  }
  if (assistantRecordID(req.SessionID) !== req.SessionID || req.SessionID.length > 64) {
    c.JSON(400, { error: "会话 ID 无效" });
    return;
  }
  let ownerID;
  let shared;
  try {
    [ownerID, shared] = this.conversationScope(c, req.SessionID, req.RunID, req.ProjectID, stored.ID);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  try {
    this.bindSOPDesignerTranscript(ownerID, req);
  } catch (err) {
    c.JSON(409, { error: err.message });
    return;
  }
  const [old] = this.repo.AssistantSession(ownerID, req.SessionID);
  if (old.ID !== "" && old.ExecutionLocked()) {
    const oldExec = old.Execution();
    if (req.ExecutionTarget && (req.ExecutionTarget.Pool !== oldExec.Pool || req.ExecutionTarget.RunnerID !== oldExec.RunnerID)) {
      c.JSON(409, { error: "会话执行机器已固定，不能更换" });
      return;
    }
    req.ExecutionTarget = oldExec;
  } else {
    try {
      req.ExecutionTarget = this.newExecutionTarget(stored.ID, req.ProjectID, draftExecutionTarget(old, req.ExecutionTarget));
    } catch (targetErr) {
      c.JSON(400, { error: targetErr.message });
      return;
    }
  }
  req.Model = this.assistantChatRequestModel(req, old, stored);
  let [cliEngine] = assistantModelEngine(req.Model);
  const loginRunner = this.assistantLoginRunner(stored.ID, req.ExecutionTarget, cliEngine);
  const runnerLogin = loginRunner.ID !== "";
  const [user, model, refusal] = this.assistantTurnUser(stored, req.Model, runnerLogin);
  if (refusal !== "") {
    c.JSON(400, { error: refusal });
    return;
  }
  req.Model = model;
  try {
    this.validateAssistantTriggerHistory(ownerID, req);
  } catch (err) {
    c.JSON(400, { error: err.message });
    return;
  }
  if (shared && old.ID !== "") {
    if (!sharedTranscriptPrefix(old.Messages, req.Messages)) {
      c.JSON(409, { error: "共享会话已更新，请重新打开后发送" });
      return;
    }
    for (let i = old.Messages.length; i < req.Messages.length; i++) {
      if (req.Messages[i].Role !== "user") {
        c.JSON(400, { error: "不能伪造共享回复" });
        return;
      }
      req.Messages[i].AuthorID = user.ID;
      req.Messages[i].AuthorName = user.LoginName;
      req.Messages[i].SpeakerName = "";
      req.Messages[i].SpeakerAgentID = "";
      req.Messages[i].Model = "";
      req.Messages[i].Usage = null;
    }
  }
  try {
    this.authorizeWorkbenchTurn(c, req, user.ID);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  const [catalogEngine, modelID] = assistantModelEngine(req.Model);
  let catalog = null;
  if (catalogEngine === assistantEngineCodeBuddy) {
    catalog = this.turnCatalog(c.Request.Context(), user, modelID);
  }
  if (!runnerLogin) {
    try {
      req.Model = assistantTurnCatalogModel(req.Model, catalog, user, req.RequireExactModel);
    } catch (err) {
      c.JSON(400, { error: err.message });
      return;
    }
  }
  [cliEngine] = assistantModelEngine(req.Model);
  req.Executor = cliEngine;
  let cliModel;
  try {
    cliModel = this.resolveAssistantTurnModel(c.Request.Context(), user, req.Model, req.Effort, loginRunner);
  } catch (err) {
    c.JSON(400, { error: err.message });
    return;
  }
  const executor = this.forkExecutor(c, old, user.ID);
  const switchRefusal = assistantEngineSwitchRefusal(assistantConversationEngine(req.Messages, executor), req.Model);
  if (switchRefusal !== "") {
    c.JSON(409, { error: switchRefusal });
    return;
  }
  try {
    this.buildWorkbenchContext(c, req, user);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  const freshCLI = old.ID !== "" && assistantConversationEngine(old.Messages, executor) !== cliEngine;
  if (old.ID !== "") {
    if (req.Messages.length < old.Messages.length) {
      c.JSON(409, { error: "会话已更新，请重新打开后发送" });
      return;
    }
    for (let i = 0; i < old.Messages.length; i++) {
      if (JSON.stringify(old.Messages[i]) !== JSON.stringify(req.Messages[i])) {
        c.JSON(409, { error: "会话已更新，请重新打开后发送" });
        return;
      }
    }
  }
  const sentAt = new Date();
  for (let i = old.Messages.length; i < req.Messages.length; i++) {
    if (req.Messages[i].Role === "user") {
      req.Messages[i].AuthorID = user.ID;
      req.Messages[i].AuthorName = user.LoginName;
      req.Messages[i].CreatedAt = sentAt;
    }
  }
  const g = new AssistantGeneration({
    StartedAt: new Date(),
    ActorID: user.ID,
    ActorName: user.LoginName,
    ID: newAssistantSessionID(),
    ClientRequestID: body.clientRequestId || "",
    SessionID: req.SessionID,
    UserID: ownerID,
    ProjectID: req.ProjectID,
    Status: "running",
    Events: [],
    MessageCount: req.Messages.length,
  });
  let issueID = old.IssueID;
  if (issueID === "" && req.linkedIssueID) {
    issueID = req.linkedIssueID;
  }
  const pending = new assistantConversation({
    ExecutionTarget: req.ExecutionTarget,
    ID: req.SessionID,
    Shared: old.Shared,
    ProjectID: req.ProjectID,
    IssueID: issueID,
    Model: req.Model,
    Effort: req.Effort,
    Executor: req.Executor,
    RunID: req.RunID,
    Messages: req.Messages,
    TitleEdited: old.TitleEdited,
    TitleGenerated: old.TitleGenerated,
  });
  if (typeof req.sopDesigner === "function" && req.sopDesigner()) {
    pending.Source = AssistantSourceSOPDesigner;
    pending.WorkflowID = req.WorkflowID;
  }
  if (old.TitleEdited || old.TitleGenerated) {
    pending.Title = old.Title;
  } else {
    for (const message of req.Messages) {
      if (message.Role === "user") {
        const runes = [...(message.Content || "").trim()];
        pending.Title = runes.length > 36 ? runes.slice(0, 36).join("") + "…" : runes.join("");
        break;
      }
    }
  }
  if (req.RunID !== "" && this.engine) {
    try {
      req.workspaceToken = this.engine.BeginConversationWorkspaceUse(req.RunID);
    } catch (err) {
      c.JSON(409, { error: err.message });
      return;
    }
  }
  try {
    this.repo.BeginAssistantGeneration(g, pending);
  } catch (err) {
    if (req.workspaceToken) {
      try {
        this.repo.FinishWorkspaceUse(req.RunID, req.workspaceToken, new Date(), null, "");
      } catch (_) {}
    }
    c.JSON(409, { error: err.message });
    return;
  }
  this.recordGenerationWorkspaceLease(g, req.RunID, req.workspaceToken);
  // 断开与浏览器 HTTP 请求的取消关联，仅显式取消可终止后台生成。
  const parent = { [assistantFreshCLIKey]: freshCLI };
  if (runnerLogin && cliEngine === AgentCLIAntigravity) {
    parent[assistantRunnerTurnModelKey] = new assistantRunnerTurnModel({
      runnerID: loginRunner.ID,
      model: req.Model,
      effort: req.Effort,
      resolved: cliModel,
    });
  }
  const [, sharedModels] = this.assistantChatUser(stored);
  this.scheduleAssistantTitle(
    this.helperExecutionContext(parent, ownerID, req.ExecutionTarget),
    ownerID,
    user,
    old,
    req.SessionID,
    req.Messages,
    req.Model,
    sharedModels
  );
  const done = inflightTasks.Add();
  // 对应 Go 后台 goroutine 执行生成主循环。
  Promise.resolve()
    .then(() => {
      try {
        this.executeGeneration(parent, req, g, current);
      } finally {
        done();
      }
    });
  c.JSON(202, { id: g.ID, sessionId: g.SessionID, status: g.Status, executionTarget: req.ExecutionTarget });
}

/**
 * 查询当前生成状态、订阅 SSE 实时流，或在 POST 时请求取消本轮生成。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function generation(c) {
  const { parseQueryInt64 } = require("./gin_helpers.js"); // 尚未转写的同包文件，保留未来路径
  const [user, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  let ownerID;
  try {
    if (c.Request.Method === "POST") {
      [ownerID] = this.conversationScope(c, c.Param("id"), "", "", user.ID);
    } else {
      [ownerID] = this.conversationReadScope(c, c.Param("id"), user.ID);
    }
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  const [g, found] = this.currentGeneration(ownerID, c.Param("id"));
  if (!found) {
    c.JSON(404, { error: "生成不存在" });
    return;
  }
  if (c.Request.Method === "POST") {
    try {
      this.repo.CancelAssistantGeneration(ownerID, g.SessionID, c.Query("generationId"));
    } catch (err) {
      c.JSON(409, { error: err.message });
      return;
    }
    if (assistantLiveGenerations.has(g.ID)) {
      const live = assistantLiveGenerations.get(g.ID);
      if (live && typeof live.cancel === "function") {
        live.cancel();
      }
    }
    c.JSON(200, { ok: true });
    return;
  }
  if (c.Query("stream") === "1") {
    serveAssistantGenerationStream(c, g, () => this.currentGeneration(ownerID, g.SessionID));
    return;
  }
  const after = parseQueryInt64(c.Request, "after");
  if (after > 0 && g.Events.length > 0 && after >= g.Events[0].Sequence - 1) {
    g.Stream = null;
  }
  const events = [];
  for (const ev of g.Events || []) {
    if (ev.Sequence > after) {
      events.push(ev);
    }
  }
  g.Events = events;
  c.Header("Cache-Control", "no-store");
  c.JSON(200, g);
}

/**
 * 后台执行一轮生成：启动工作区续租与状态/检查点心跳定时器、调用内部 chat 处理器、
 * 结束后收尾转录与最终检查点，并在存在 steer 指令时自动衔接下一轮。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} parent 父上下文。
 * @param {object} req 助手对话请求对象。
 * @param {AssistantGeneration} g 生成记录对象。
 * @param {object|null} actor 认证用户对象（auth.User）。
 * @returns {void} 无返回值。
 */
function executeGeneration(parent, req, g, actor) {
  const { assistantControlScopeKey, assistantControlScope } = require("./assistant_tasks.js"); // 尚未转写的同包文件，保留未来路径
  const { requestUserContextKey } = require("./auth.js"); // 尚未转写的同包文件，保留未来路径
  const { trackAssistantWorkspaceSave } = require("./assistant_workspace.js"); // 尚未转写的同包文件，保留未来路径

  const ac = new AbortController();
  const cancel = () => ac.abort();
  const ctx = { ...parent, signal: ac.signal, aborted: false, Err: () => (ac.signal.aborted ? new Error("context canceled") : null) };
  ac.signal.addEventListener("abort", () => {
    ctx.aborted = true;
  }, { once: true });

  const rec = newAssistantGenerationRecorder(g, cancel);
  try {
    ctx[assistantDiagnosticsKey] = rec.diagnostics;
    let [diagUser] = this.repo.User(g.UserID);
    if (actor && actor.ID && actor.ID !== g.UserID) {
      const [u, found] = this.repo.User(actor.ID);
      if (found) {
        diagUser = u;
      }
    }
    const sink = (kind, value) => rec.sink(kind, value);

    // 独立的工作区续租定时器，与生成检查点解耦。
    let renewTimer = null;
    if (req.workspaceToken) {
      renewTimer = setInterval(() => {
        try {
          this.engine.RenewConversationWorkspaceUse(req.RunID, req.workspaceToken);
        } catch (err) {
          rec.diagnostics.terminate("WORKSPACE_LEASE_LOST", "会话工作区续租失败：" + err.message, diagUser);
          cancel();
          clearInterval(renewTimer);
        }
      }, 500);
    }

    // 状态巡检与检查点心跳定时器。
    const heartbeatTimer = setInterval(() => {
      const [old, ok] = this.repo.PeekAssistantGeneration(g.UserID, g.SessionID);
      if (ok && old.ID === g.ID && old.Steer !== null) {
        rec.g.Steer = old.Steer;
      }
      if (!ok || old.ID !== g.ID) {
        rec.diagnostics.terminate("GENERATION_SUPERSEDED", "当前生成记录已被替换或移除", diagUser);
        if (rec.live.cancel) rec.live.cancel();
      } else if (old.Status !== "running") {
        rec.diagnostics.terminate("GENERATION_STATUS_CHANGED", "生成状态已变更为 " + old.Status, diagUser);
        if (rec.live.cancel) rec.live.cancel();
      } else if (old.CancelRequested) {
        if (old.Steer !== null) {
          rec.diagnostics.terminate("USER_STEER", "用户在生成途中发送新指令转向下一轮", diagUser);
        } else {
          rec.diagnostics.terminate("USER_CANCELLED", "用户主动停止了本轮生成", diagUser);
        }
        if (rec.live.cancel) rec.live.cancel();
      }
      const snapshot = rec.snapshot();
      try {
        this.checkpointRunningGeneration(snapshot, rec.diagnostics);
      } catch (err) {
        rec.diagnostics.terminate("CHECKPOINT_FAILED", "保存生成检查点失败：" + err.message, diagUser);
        cancel();
      }
    }, 500);

    const writer = new generationHTTPWriter({ header: {}, status: 200 });
    try {
      const body = JSON.stringify(req);
      let chatCtx = {
        ...ctx,
        [assistantGenerationSinkKey]: sink,
        [assistantControlScopeKey]: new assistantControlScope({
          RunID: req.RunID,
          SessionID: g.SessionID,
          GenerationID: g.ID,
          MessageIndex: req.Messages.length - 1,
        }),
      };
      chatCtx = WithConversationWorkspaceToken(chatCtx, req.workspaceToken, req.RunID);
      if (actor) {
        chatCtx[requestUserContextKey] = actor;
      }
      this.chat({
        Request: { Context: () => chatCtx, Method: "POST", URL: "/api/assistant/chat", Body: body },
        Writer: writer,
      });
    } catch (_) {
      rec.diagnostics.terminate("SERVER_PANIC", "服务端处理生成时发生未捕获异常", diagUser);
      const failure = new AssistantFailure({
        Code: "INTERNAL_ERROR",
        Phase: "server",
        Message: "生成异常中断，请重试",
        Suggestion: "请携带诊断编号联系管理员排查服务端日志。",
      });
      sink("error", { error: failure.Message, failure });
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      clearInterval(heartbeatTimer);
    }

    let workspaceWarning = "";
    if (req.workspaceToken) {
      try {
        const result = this.engine.EndConversationWorkspaceUseAsync(ctx, req.RunID, req.workspaceToken);
        trackAssistantWorkspaceSave(req.RunID, result);
      } catch (err) {
        workspaceWarning = "工作区保存未完成，暂缓回收：" + err.message;
      }
    }

    g = rec.snapshot();
    if (workspaceWarning !== "") {
      g.WorkspaceWarning = workspaceWarning;
    }
    if (writer.status >= 400 && g.Error === "") {
      try {
        const result = JSON.parse(writer.body.toString("utf8"));
        g.Error = result.error || "";
        g.Failure = result.failure || null;
      } catch (_) {}
    }
    if (g.Reply && g.Reply.length > 0) {
      g.Status = "completed";
    } else {
      g.Status = "failed";
      if (g.Error === "") {
        g.Error = "生成未完成，请重试";
      }
      if (ctx.Err() !== null) {
        const term = rec.diagnostics.termination();
        if (term && term.Code === "WORKSPACE_LEASE_LOST") {
          g.Status = "failed";
          g.Error = "会话工作区续租失败，生成已中断";
          g.Failure = new AssistantFailure({
            Code: "WORKSPACE_LEASE_LOST",
            Phase: "server",
            Message: g.Error,
            Suggestion: "检查已执行操作及工作区状态后再重试；可下载诊断信息排查。",
          });
        } else if (ctx.Err().name === "TimeoutError") {
          const failure = classifyAssistantFailure(ctx, ctx.Err());
          failure.Message = "生成超时";
          g.Error = failure.Message;
          g.Failure = failure;
          rec.diagnostics.terminate(failure.Code, failure.Message, diagUser);
        } else {
          g.Status = "cancelled";
          g.Error = "生成已停止";
          g.Failure = null;
        }
      }
    }
    if (g.Status === "failed" && g.Failure === null) {
      g.Failure = rec.diagnostics.failureForMessage(g.Error);
    }

    let steer = null;
    let finishErr = null;
    try {
      steer = this.repo.CloseAssistantGenerationSteering(g.UserID, g.SessionID, g.ID);
    } catch (err) {
      finishErr = err;
      console.log("assistant generation steering close failed:", err);
    }
    if (finishErr === null) {
      g.Steer = steer;
      g.CancelRequested = g.CancelRequested || steer !== null;
      if (g.Status !== "completed" || steer !== null) {
        try {
          this.commitTurnTranscript(g, steer, g.Status !== "completed" && steer === null);
        } catch (err) {
          console.log("assistant transcript keep failed:", err);
          steer = null;
        }
      }
      try {
        this.repo.CheckpointAssistantGeneration(g, rec.diagnostics.snapshot(g));
      } catch (err) {
        finishErr = err;
        console.log("assistant generation checkpoint failed:", err);
      }
    }
    rec.g = g;
    rec.live.publish();
    if (finishErr !== null) {
      return;
    }
    if (steer !== null) {
      this.followSteer(parent, g, steer, actor);
    } else if (g.Status === "completed") {
      this.expireProposalLater(parent, g, req, actor);
    }
  } finally {
    rec.close();
    cancel();
  }
}

/**
 * 在当前轮次生成进行中接收用户的新指令（steer），校验权限与 CLI 一致性后写入转向指令并请求中止当前轮次。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function steerGeneration(c) {
  const { decode } = require("./gin_helpers.js"); // 尚未转写的同包文件，保留未来路径
  const { firstNonEmpty } = require("./assistant_tasks.js"); // 尚未转写的同包文件，保留未来路径
  const [current, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  const body = {};
  if (!decode(c, body) || !requireAssistantApprovalUser(c, current.ID, body.approvalUserId)) {
    return;
  }
  const [stored, userOk] = this.repo.User(current.ID);
  if (!userOk) {
    c.JSON(400, { error: "当前用户不可用" });
    return;
  }
  let ownerID;
  try {
    [ownerID] = this.conversationScope(c, c.Param("id"), "", "", stored.ID);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  let content = (body.content || "").trim();
  if (content === "" && (!body.attachments || body.attachments.length === 0)) {
    c.JSON(400, { error: "请提供用户消息" });
    return;
  }
  if (content === "") {
    content = "请阅读本轮附件并回答。";
  }
  const [g, hasGen] = this.readGeneration(ownerID, c.Param("id"));
  if (!hasGen || g.Status !== "running") {
    c.JSON(409, { error: "当前没有进行中的回复" });
    return;
  }
  const queryGenID = (c.Query("generationId") || "").trim();
  if (queryGenID !== "" && queryGenID !== g.ID) {
    c.JSON(409, { error: "这一轮已经结束，请重新发送" });
    return;
  }
  const [session, sessOk] = this.repo.AssistantSession(ownerID, g.SessionID);
  if (!sessOk) {
    c.JSON(404, { error: "会话不存在" });
    return;
  }
  const executor = this.forkExecutor(c, session, stored.ID);
  let cliEngine = assistantConversationEngine(session.Messages, executor);
  if (cliEngine === "") {
    [cliEngine] = assistantModelEngine(assistantRequestModel(executor, session.Model));
  }
  let model = firstNonEmpty(body.model, session.Model).trim();
  if (!assistantModelHasEnginePrefix(model)) {
    model = assistantRequestModel(cliEngine, model);
  } else if (model.startsWith(assistantEngineCodeBuddy + ":")) {
    model = model.slice(assistantEngineCodeBuddy.length + 1).trim();
  }
  const switchRefusal = assistantEngineSwitchRefusal(cliEngine, model);
  if (switchRefusal !== "") {
    c.JSON(409, { error: switchRefusal });
    return;
  }
  const target = session.Execution();
  const loginRunner = this.assistantLoginRunner(stored.ID, target, cliEngine);
  const runnerLogin = loginRunner.ID !== "";
  const [user, resolvedModel, refusal] = this.assistantTurnUser(stored, model, runnerLogin);
  if (refusal !== "") {
    c.JSON(400, { error: refusal });
    return;
  }
  model = resolvedModel;
  const [eng, id] = assistantModelEngine(model);
  if (eng !== assistantEngineCodeBuddy && !assistantValidEngineModel(id)) {
    c.JSON(400, { error: "模型 ID 无效" });
    return;
  }
  let catalog = null;
  if (eng === assistantEngineCodeBuddy) {
    catalog = this.turnCatalog(c.Request.Context(), user, model);
  }
  if (!runnerLogin) {
    try {
      model = assistantTurnCatalogModel(model, catalog, user, Boolean(body.requireExactModel));
    } catch (err) {
      c.JSON(400, { error: err.message });
      return;
    }
  }
  const catalogRefusal = assistantEngineSwitchRefusal(cliEngine, model);
  if (catalogRefusal !== "") {
    c.JSON(409, { error: catalogRefusal });
    return;
  }
  try {
    this.resolveAssistantTurnModel(c.Request.Context(), user, model, body.effort || "", loginRunner);
  } catch (err) {
    c.JSON(400, { error: err.message });
    return;
  }
  const probe = {
    ProjectID: session.ProjectID,
    SessionID: session.ID,
    RunID: session.RunID,
    Messages: [{ Role: "user", Content: content, Attachments: body.attachments || [], References: body.references || [] }],
  };
  try {
    this.prepareWorkbenchContext(c, probe, user);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  const message = probe.Messages[0];
  const steer = new AssistantSteer({
    Content: message.Content,
    Attachments: message.Attachments,
    References: message.References,
    Model: model,
    RequireExactModel: Boolean(body.requireExactModel),
    Effort: body.effort || "",
    ApprovalMode: normalizeAssistantApprovalMode(body.approvalMode || ""),
    ActorID: user.ID,
    ActorName: user.LoginName,
    TriggerID: crypto.randomBytes(16).toString("hex"),
  });
  try {
    this.repo.SteerAssistantGeneration(ownerID, g.SessionID, g.ID, steer);
  } catch (err) {
    c.JSON(409, { error: err.message });
    return;
  }
  c.JSON(200, { ok: true });
}

/**
 * 将中断或转向前的部分助手回复以及待执行的 steer 用户消息提交到会话转录。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {AssistantGeneration} g 已结束的生成记录。
 * @param {AssistantSteer|null} steer 转向指令对象。
 * @param {boolean} stopped 是否因用户手动停止而结束。
 * @returns {void} 无返回值；保存失败时抛出错误。
 */
function commitTurnTranscript(g, steer, stopped) {
  const { firstNonEmpty } = require("./assistant_tasks.js"); // 尚未转写的同包文件，保留未来路径
  const { turnTranscriptMessage } = require("./assistant_unfinished.js"); // 尚未转写的同包文件，保留未来路径
  const { saveAssistantConversation } = require("./assistant_session.js"); // 尚未转写的同包文件，保留未来路径
  const [session, ok] = this.repo.AssistantSession(g.UserID, g.SessionID);
  if (!ok) {
    throw new Error("会话不存在");
  }
  let trigger = "";
  let triggerID = "";
  if (steer) {
    trigger = firstNonEmpty(steer.Trigger, "steer");
    triggerID = firstNonEmpty(steer.TriggerID, g.ID);
    for (const message of session.Messages || []) {
      if (triggerID !== "" && message.Role === "user" && message.Trigger === trigger && message.TriggerID === triggerID) {
        return;
      }
    }
  }
  let changed = false;
  const [message, worth] = turnTranscriptMessage(g, session.Model, stopped);
  if (worth && (session.Messages.length === 0 || session.Messages[session.Messages.length - 1].Role !== "assistant")) {
    session.Messages.push(message);
    changed = true;
  }
  if (steer) {
    let content = (steer.Content || "").trim();
    if (content === "") {
      content = "请阅读本轮附件并回答。";
    }
    session.Messages.push(
      new AssistantMessage({
        Role: "user",
        Content: content,
        AuthorID: steer.ActorID,
        AuthorName: steer.ActorName,
        CreatedAt: new Date(),
        Attachments: steer.Attachments,
        References: steer.References,
        Trigger: trigger,
        TriggerID: triggerID,
      })
    );
    changed = true;
  }
  if (!changed) {
    return;
  }
  if (session.Shared) {
    this.repo.CommitAssistantTranscript(g.UserID, g.ID, session);
    return;
  }
  saveAssistantConversation(this.repo, g.UserID, session);
}

/**
 * 在上一轮因 steer 结束后，基于已落盘的最新用户消息自动开启下一轮生成。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} parent 父上下文。
 * @param {AssistantGeneration} prev 上一轮生成记录。
 * @param {AssistantSteer} steer 转向指令对象。
 * @param {object|null} actor 认证用户对象。
 * @returns {void} 无返回值。
 */
function followSteer(parent, prev, steer, actor) {
  const { domainUserToAuth } = require("./auth.js"); // 尚未转写的同包文件，保留未来路径
  const { newAssistantSessionID } = require("./assistant_session.js"); // 尚未转写的同包文件，保留未来路径
  const [session, ok] = this.repo.AssistantSession(prev.UserID, prev.SessionID);
  if (!ok || !session.Messages || session.Messages.length === 0) {
    return;
  }
  const last = session.Messages[session.Messages.length - 1];
  if (last.Role !== "user" || (steer.TriggerID !== "" && last.TriggerID !== steer.TriggerID)) {
    return;
  }
  if (steer.ActorID) {
    const [stored, found] = this.repo.User(steer.ActorID);
    if (found) {
      actor = domainUserToAuth(stored);
    }
  }
  if ((steer.Model || "").trim() !== "") {
    session.Model = steer.Model;
  }
  session.Effort = steer.Effort;
  const req = {
    ProjectID: session.ProjectID,
    SessionID: session.ID,
    RunID: session.RunID,
    Executor: session.Executor,
    ExecutionTarget: session.ExecutionTarget,
    Model: session.Model,
    RequireExactModel: steer.RequireExactModel,
    Effort: session.Effort,
    ApprovalMode: steer.ApprovalMode,
    Messages: session.Messages,
    workspaceToken: "",
  };
  if (req.RunID !== "" && this.engine) {
    try {
      req.workspaceToken = this.engine.BeginConversationWorkspaceUse(req.RunID);
    } catch (_) {
      return;
    }
  }
  const next = new AssistantGeneration({
    StartedAt: new Date(),
    ActorID: steer.ActorID,
    ActorName: steer.ActorName,
    ID: newAssistantSessionID(),
    SessionID: req.SessionID,
    UserID: prev.UserID,
    ProjectID: req.ProjectID,
    Status: "running",
    Events: [],
    MessageCount: req.Messages.length,
  });
  try {
    this.repo.BeginAssistantGeneration(next, session);
  } catch (_) {
    if (req.workspaceToken && this.engine) {
      try {
        this.repo.FinishWorkspaceUse(req.RunID, req.workspaceToken, new Date(), null, "");
      } catch (_) {}
    }
    return;
  }
  this.recordGenerationWorkspaceLease(next, req.RunID, req.workspaceToken);
  this.executeGeneration(parent, req, next, actor);
}

/**
 * 将本文件的异步生成生命周期方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantGenerationMethods(HandlersClass) {
  HandlersClass.prototype.startGeneration = startGeneration;
  HandlersClass.prototype.generation = generation;
  HandlersClass.prototype.executeGeneration = executeGeneration;
  HandlersClass.prototype.steerGeneration = steerGeneration;
  HandlersClass.prototype.commitTurnTranscript = commitTurnTranscript;
  HandlersClass.prototype.followSteer = followSteer;
}

module.exports = {
  assistantGenerationSinkKey,
  assistantFreshCLIKey,
  generationHTTPWriter,
  attachAssistantGenerationMethods,
};
