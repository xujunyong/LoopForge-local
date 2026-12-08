"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_generation_recorder.go
 * 职责边界：将运行中轮次的流式事件（thought/result/error/runtime_mode/workspace_warning）
 * 累积至生成记录并通知实时 SSE 订阅者，同时提供运行中检查点与诊断心跳写入辅助方法。
 */

const { AssistantModePlatform, AssistantModeWorkspace } = require("../domain/assistant.js");
const { AssistantGeneration, AssistantGenerationEvent } = require("../domain/assistant_generation.js");
const { newAssistantDiagnosticsCollector } = require("./assistant_diagnostics.js");
const {
  assistantStreamProjection,
  assistantLiveGeneration,
  assistantLiveGenerations,
} = require("./assistant_live.js");

/**
 * 运行中助手生成轮次的流式事件记录器，对话轮次与定时任务共用。
 */
class assistantGenerationRecorder {
  /**
   * 构造流式事件记录器。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.g = init.g || new AssistantGeneration();
    this.sequence = init.sequence || 0;
    this.eventBytes = init.eventBytes || 0;
    this.projection = init.projection || new assistantStreamProjection();
    this.live = init.live || new assistantLiveGeneration();
    this.diagnostics = init.diagnostics || null;
  }

  /**
   * 从活跃生成注册表中注销当前轮次（应在最终检查点落盘后调用）。
   * @returns {void} 无返回值。
   */
  close() {
    assistantLiveGenerations.delete(this.g.ID);
  }

  /**
   * 构造包含当前流式投影与事件切片副本的生成快照。
   * @returns {AssistantGeneration} 生成快照副本。
   */
  snapshotLocked() {
    const copy = new AssistantGeneration({
      ...this.g,
      Events: [...(this.g.Events || [])],
      Stream: this.projection.snapshot(this.sequence),
    });
    return copy;
  }

  /**
   * 返回当前生成记录的线程安全快照副本。
   * @returns {AssistantGeneration} 生成快照副本。
   */
  snapshot() {
    return this.snapshotLocked();
  }

  /**
   * 记录一条对话协议事件并唤醒所有实时 SSE 订阅者。
   * @param {string} kind 事件类型（"runtime_mode" | "thought" | "result" | "workspace_warning" | "error"）。
   * @param {*} value 事件载荷。
   * @returns {void} 无返回值。
   */
  sink(kind, value) {
    try {
      const raw = JSON.stringify(value);
      switch (kind) {
        case "runtime_mode": {
          let update = null;
          try {
            update = JSON.parse(raw);
          } catch (_) {}
          if (update && (update.mode === AssistantModePlatform || update.mode === AssistantModeWorkspace)) {
            this.g.RuntimeMode = update.mode;
            this.g.WorkspaceRunID = update.workspaceRunId || "";
          }
          break;
        }
        case "thought": {
          const byteLen = Buffer.byteLength(raw, "utf8");
          if (byteLen > (256 << 10)) {
            return;
          }
          this.sequence++;
          this.projection.add(raw);
          this.eventBytes += byteLen;
          this.g.Events.push(new AssistantGenerationEvent({ Sequence: this.sequence, Data: raw }));
          while (this.g.Events.length > 500 || this.eventBytes > (2 << 20)) {
            const removed = this.g.Events.shift();
            this.eventBytes -= Buffer.byteLength(removed.Data || "", "utf8");
          }
          break;
        }
        case "result":
          this.g.Reply = raw;
          break;
        case "workspace_warning":
          this.g.WorkspaceWarning = String(value);
          break;
        case "error": {
          let e = null;
          try {
            e = JSON.parse(raw);
          } catch (_) {}
          if (e) {
            this.g.Error = e.error || "";
            this.g.Failure = e.failure || null;
          }
          break;
        }
      }
    } finally {
      this.live.publish();
    }
  }

  /**
   * 返回当前轮次累积的工具与思考活动日志快照，供持久会话转录使用。
   * @returns {object[]} domain.AssistantActivityEvent 数组。
   */
  activity() {
    return this.projection.activity.snapshot();
  }
}

/**
 * 创建生成记录器并将其注册到全局活跃生成表（assistantLiveGenerations）。
 * @param {AssistantGeneration} g 生成记录对象。
 * @param {...Function} cancel 可选取消回调函数。
 * @returns {assistantGenerationRecorder} 新建的记录器实例。
 */
function newAssistantGenerationRecorder(g, ...cancel) {
  const r = new assistantGenerationRecorder({
    g,
    live: new assistantLiveGeneration(),
    diagnostics: newAssistantDiagnosticsCollector(g),
  });
  r.live.read = () => r.snapshot();
  r.live.diagnostics = () => r.diagnostics.snapshot(r.snapshot());
  if (cancel.length > 0 && typeof cancel[0] === "function") {
    r.live.cancel = () => {
      const running = r.g.Status === "running";
      if (running) {
        r.g.CancelRequested = true;
        cancel[0]();
        r.live.publish();
      }
    };
  }
  assistantLiveGenerations.set(g.ID, r.live);
  return r;
}

/**
 * 每拍刷新运行中轮次的租约心跳，仅当诊断证据发生变化或重写间隔到期时才重写完整诊断载荷。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {AssistantGeneration} g 当前生成快照。
 * @param {object|null} d 诊断采集器（assistantDiagnosticsCollector）。
 * @returns {void} 无返回值；写入失败时抛出错误。
 */
function checkpointRunningGeneration(g, d) {
  if (!d) {
    this.repo.CheckpointAssistantGeneration(g);
    return;
  }
  const [report, shouldWrite] = d.checkpointSnapshot(g);
  if (!shouldWrite) {
    this.repo.HeartbeatAssistantGeneration(g);
    return;
  }
  this.repo.CheckpointAssistantGeneration(g, report);
}

/**
 * 将本文件的检查点刷新方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantGenerationRecorderMethods(HandlersClass) {
  HandlersClass.prototype.checkpointRunningGeneration = checkpointRunningGeneration;
}

module.exports = {
  assistantGenerationRecorder,
  newAssistantGenerationRecorder,
  attachAssistantGenerationRecorderMethods,
};
