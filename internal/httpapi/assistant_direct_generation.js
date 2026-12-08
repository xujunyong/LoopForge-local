"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_direct_generation.go
 * 职责边界：为同步共享对话占用与 /generations 相同的持久化生成槽位，启动后台轮询守护以检测
 * 替换/取消/检查点刷新，并返回收尾释放函数。
 */

const { AssistantGeneration } = require("../domain/assistant_generation.js");
const { newAssistantDiagnosticsCollector } = require("./assistant_diagnostics.js");

/**
 * 为同步共享对话申请持久化生成记录与后台心跳守护，防止并发请求同时写入共享对话转录。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {AbortSignal|object} ctx 请求取消上下文。
 * @param {object} req 助手对话请求对象（assistantRequest）。
 * @param {number} ownerID 会话归属用户 ID。
 * @param {object} actor 当前发起请求的用户对象（domain.User）。
 * @param {Function} cancel 触发当前请求取消的回调函数。
 * @returns {[AssistantGeneration, object, Function]} [生成记录, 诊断采集器, 收尾回调函数]；申请失败时抛出错误。
 */
function claimDirectSharedGeneration(ctx, req, ownerID, actor, cancel) {
  const { newAssistantSessionID, assistantConversation } = require("./assistant_session.js"); // 尚未转写的同包文件，保留未来路径
  const { assistantDirectGenerations } = require("./assistant_generations.js"); // 尚未转写的同包文件，保留未来路径
  const { inflightTasks } = require("./inflight.js"); // 尚未转写的同包文件，保留未来路径

  const g = new AssistantGeneration({
    ID: newAssistantSessionID(),
    SessionID: req.SessionID,
    UserID: ownerID,
    ActorID: actor.ID,
    ActorName: actor.LoginName,
    ProjectID: req.ProjectID,
    Status: "running",
    StartedAt: new Date(),
  });
  const pending = new assistantConversation({
    ID: req.SessionID,
    Shared: true,
    ProjectID: req.ProjectID,
    Model: req.Model,
    Effort: req.Effort,
    RunID: req.RunID,
    Messages: req.Messages,
  });
  this.repo.BeginAssistantGeneration(g, pending);
  const diagnostics = newAssistantDiagnosticsCollector(g);
  assistantDirectGenerations.set(g.ID, true);
  const untrack = inflightTasks.Add();

  // 对应 Go 后台 goroutine + time.NewTicker(500ms)，轮询生成状态并定期写检查点。
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || (ctx && ctx.aborted)) {
      clearInterval(timer);
      return;
    }
    const [current, ok] = this.repo.PeekAssistantGeneration(ownerID, req.SessionID);
    if (!ok || current.ID !== g.ID) {
      diagnostics.terminate("GENERATION_SUPERSEDED", "当前生成记录已被替换或移除", actor);
      cancel();
      clearInterval(timer);
      return;
    }
    if (current.Status !== "running") {
      diagnostics.terminate("GENERATION_STATUS_CHANGED", "生成状态已变更为 " + current.Status, actor);
      cancel();
      clearInterval(timer);
      return;
    }
    if (current.CancelRequested) {
      diagnostics.terminate("USER_CANCELLED", "用户主动停止了本轮生成", actor);
      cancel();
      clearInterval(timer);
      return;
    }
    try {
      this.checkpointRunningGeneration(g, diagnostics);
    } catch (err) {
      diagnostics.terminate("CHECKPOINT_FAILED", "保存生成检查点失败：" + err.message, actor);
      cancel();
      clearInterval(timer);
    }
  }, 500);

  if (ctx && typeof ctx.addEventListener === "function") {
    ctx.addEventListener("abort", () => clearInterval(timer), { once: true });
  }

  /**
   * 结束本次同步共享生成：停止后台轮询、更新最终状态并写入检查点、释放登记。
   * @param {boolean} completed 本轮是否正常完成。
   * @returns {void} 无返回值。
   */
  const finish = (completed) => {
    try {
      stopped = true;
      clearInterval(timer);
      g.Status = "failed";
      if (completed) {
        g.Status = "completed";
      } else {
        const [current, ok] = this.repo.PeekAssistantGeneration(ownerID, req.SessionID);
        const ctxErr = Boolean(ctx && (ctx.aborted || (typeof ctx.Err === "function" && ctx.Err() !== null)));
        if (ctxErr || (ok && current.ID === g.ID && current.CancelRequested)) {
          g.Status = "cancelled";
        }
      }
      if (g.Status === "failed") {
        g.Failure = diagnostics.snapshot(g).Failure;
        if (g.Failure !== null) {
          g.Error = g.Failure.Message;
        }
      }
      try {
        this.repo.CheckpointAssistantGeneration(g, diagnostics.snapshot(g));
      } catch (_) {
        // 忽略收尾检查点写入错误，与 Go 原文一致。
      }
    } finally {
      assistantDirectGenerations.delete(g.ID);
      untrack();
    }
  };

  return [g, diagnostics, finish];
}

/**
 * 将本文件的同步共享生成占用方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantDirectGenerationMethods(HandlersClass) {
  HandlersClass.prototype.claimDirectSharedGeneration = claimDirectSharedGeneration;
}

module.exports = {
  attachAssistantDirectGenerationMethods,
};
