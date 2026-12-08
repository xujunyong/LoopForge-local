"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_live.go
 * 职责边界：维护助手生成轮次的流式投影状态（文本、草稿增量与活动日志）、本进程活跃生成注册表
 * （assistantLiveGenerations），以及面向浏览器的 SSE 实时推送与跨进程持久化轮询流服务。
 */

const { AssistantStreamSnapshot } = require("../domain/assistant_generation.js");
const { assistantActivityLog } = require("./assistant_activity.js");

/**
 * 跨进程轮询持久化生成记录的时间间隔（500 毫秒），与写入方检查点频率一致。
 */
let assistantPersistedPollInterval = 500;

/**
 * 本进程活跃生成表（对应 Go sync.Map，key: generationID -> assistantLiveGeneration）。
 */
const assistantLiveGenerations = new Map();

/**
 * 助手单轮生成的流式事件投影，用于断线重连时直接下发完整快照。
 */
class assistantStreamProjection {
  /**
   * 构造流式投影实例。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.answer = init.answer || "";
    this.draft = init.draft || "";
    this.activity = init.activity || new assistantActivityLog();
  }

  /**
   * 消费一条 thought 事件 JSON 并增量更新回答正文、草稿文本与活动日志。
   * @param {string|Buffer} raw 事件 JSON 文本。
   * @returns {void} 无返回值。
   */
  add(raw) {
    let ev;
    try {
      ev = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw || ""));
    } catch (_) {
      return;
    }
    if (!ev || typeof ev !== "object") {
      return;
    }
    this.activity.add(ev);
    switch (ev.kind) {
      case "answerReset":
        this.answer = "";
        this.draft = "";
        break;
      case "answer":
        if (!ev.full || !this.answer.includes((ev.text || "").trim())) {
          this.answer += ev.text || "";
        }
        break;
      case "draftStart":
        this.draft = "";
        break;
      case "draftDelta":
        if (this.draft.length < (256 << 10)) {
          this.draft += ev.detail || "";
        }
        break;
    }
  }

  /**
   * 生成当前序号对应的流式投影快照。
   * @param {number} sequence 当前事件序号。
   * @returns {AssistantStreamSnapshot} 流式投影快照对象。
   */
  snapshot(sequence) {
    return new AssistantStreamSnapshot({
      Sequence: sequence,
      Answer: this.answer,
      DraftMessage: assistantDraftMessagePrefix(this.draft),
      DraftJSON: this.draft,
      Activity: this.activity.snapshot(),
    });
  }
}

/**
 * 从不完整的草稿 JSON 中安全提取已完整转义的 `"message"` 字符串前缀，避免半截转义符闪烁。
 * @param {string} raw 原始流式草稿 JSON 片段。
 * @returns {string} 已安全解码的消息前缀文本。
 */
function assistantDraftMessagePrefix(raw) {
  const marker = '"message"';
  const at = (raw || "").indexOf(marker);
  if (at < 0) {
    return "";
  }
  let rest = raw.slice(at + marker.length).trim();
  if (!rest.startsWith(":")) {
    return "";
  }
  rest = rest.slice(1).trim();
  if (!rest.startsWith('"')) {
    return "";
  }
  let safe = 1;
  for (let i = 1; i < rest.length; ) {
    const ch = rest[i];
    if (ch === '"') {
      try {
        return JSON.parse(rest.slice(0, i + 1));
      } catch (_) {
        return "";
      }
    }
    if (ch === "\\") {
      if (i + 1 >= rest.length) {
        i = rest.length;
        break;
      }
      const count = rest[i + 1] === "u" ? 6 : 2;
      if (i + count > rest.length) {
        i = rest.length;
        break;
      }
      i += count;
      safe = i;
    } else {
      i++;
      safe = i;
    }
  }
  try {
    return JSON.parse(rest.slice(0, safe) + '"');
  } catch (_) {
    return "";
  }
}

/**
 * 本进程内单个活跃生成轮次的发布/订阅句柄（用 Promise 广播替代 Go channel close）。
 */
class assistantLiveGeneration {
  /**
   * 构造活跃生成句柄。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.read = init.read || null;
    this.diagnostics = init.diagnostics || null;
    this.cancel = init.cancel || null;
    this._resolve = null;
    this._promise = new Promise((resolve) => {
      this._resolve = resolve;
    });
  }

  /**
   * 广播状态变更信号，唤醒全部等待中的 SSE 读取方并重置下一次等待 Promise。
   * @returns {void} 无返回值。
   */
  publish() {
    const prev = this._resolve;
    this._promise = new Promise((resolve) => {
      this._resolve = resolve;
    });
    if (prev) {
      prev();
    }
  }

  /**
   * 返回用于等待下一次状态变更的 Promise 信号（对应 Go `<-chan struct{}`）。
   * @returns {Promise<void>} 变更通知 Promise。
   */
  signal() {
    return this._promise;
  }
}

/**
 * 向 SSE 响应流写入一条 `event: generation` 数据帧并立即刷新缓冲。
 * @param {object} c Gin 请求上下文。
 * @param {object} g domain.AssistantGeneration 对象。
 * @returns {void} 无返回值。
 */
function writeAssistantSSE(c, g) {
  const raw = JSON.stringify(g);
  c.Writer.Write(Buffer.from(`event: generation\ndata: ${raw}\n\n`, "utf8"));
  c.Writer.Flush();
}

/**
 * 向客户端提供助手生成的 SSE 实时流：本进程运行中直接订阅内存广播，否则回退到持久化轮询流。
 * 注：涉及等待变更广播与心跳定时器，采用 async 函数表达 Go 的 select 循环。
 * @param {object} c Gin 请求上下文。
 * @param {object} persisted 初始持久化生成记录。
 * @param {Function|null} reload 重新从存储读取当前生成记录的回调 `() => [gen, ok]`。
 * @returns {Promise<void>} 异步流结束 Promise。
 */
async function serveAssistantGenerationStream(c, persisted, reload) {
  c.Header("Content-Type", "text/event-stream");
  c.Header("Cache-Control", "no-store");
  c.Header("X-Accel-Buffering", "no");
  if (!assistantLiveGenerations.has(persisted.ID)) {
    if (persisted.Status !== "running" || !reload) {
      writeAssistantSSE(c, persisted);
      return;
    }
    await streamPersistedAssistantGeneration(c, persisted, reload);
    return;
  }
  const live = assistantLiveGenerations.get(persisted.ID);
  let cursor = 0;
  let first = true;
  const reqCtx = c.Request && typeof c.Request.Context === "function" ? c.Request.Context() : null;
  const aborted = () => Boolean(reqCtx && reqCtx.aborted);

  while (!aborted()) {
    const changed = live.signal();
    const g = live.read();
    if (first || (g.Events.length > 0 && cursor < g.Events[0].Sequence - 1)) {
      if (g.Stream !== null) {
        cursor = g.Stream.Sequence;
        g.Events = null;
      }
      first = false;
    } else {
      g.Stream = null;
      g.Events = assistantEventsAfter(g.Events, cursor);
    }
    cursor = latestAssistantEventSequence(g.Events, cursor);
    writeAssistantSSE(c, g);
    if (g.Status !== "running") {
      return;
    }
    // 对应 Go select { case <-changed: case <-ctx.Done(): case <-heartbeat.C: }
    let timer = null;
    const outcome = await Promise.race([
      changed.then(() => "changed"),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("heartbeat"), 10 * 1000);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (aborted()) {
      return;
    }
    if (outcome === "heartbeat") {
      c.Writer.Write(Buffer.from(": heartbeat\n\n", "utf8"));
      c.Writer.Flush();
    }
  }
}

/**
 * 通过定时轮询持久化存储（或迁移回本进程活跃表后切换读取）为跨进程生成提供 SSE 流。
 * @param {object} c Gin 请求上下文。
 * @param {object} g 初始生成记录。
 * @param {Function} reload 重载回调 `() => [gen, ok]`。
 * @returns {Promise<void>} 异步流结束 Promise。
 */
async function streamPersistedAssistantGeneration(c, g, reload) {
  let cursor = 0;
  if (g.Stream !== null) {
    cursor = g.Stream.Sequence;
  }
  cursor = latestAssistantEventSequence(g.Events, cursor);
  writeAssistantSSE(c, g);
  const id = g.ID;
  let cancelRequested = g.CancelRequested;
  let runtimeMode = g.RuntimeMode;
  let workspaceRunID = g.WorkspaceRunID;
  const reqCtx = c.Request && typeof c.Request.Context === "function" ? c.Request.Context() : null;
  const aborted = () => Boolean(reqCtx && reqCtx.aborted);
  let lastHeartbeat = Date.now();

  while (!aborted()) {
    await new Promise((resolve) => setTimeout(resolve, assistantPersistedPollInterval));
    if (aborted()) {
      return;
    }
    if (Date.now() - lastHeartbeat >= 10 * 1000) {
      c.Writer.Write(Buffer.from(": heartbeat\n\n", "utf8"));
      c.Writer.Flush();
      lastHeartbeat = Date.now();
    }
    if (assistantLiveGenerations.has(id)) {
      g = assistantLiveGenerations.get(id).read();
    } else {
      const [current, ok] = reload();
      if (!ok || current.ID !== id) {
        return;
      }
      g = current;
    }
    if (g.Events.length > 0 && cursor < g.Events[0].Sequence - 1 && g.Stream !== null) {
      cursor = g.Stream.Sequence;
      g.Events = null;
    } else {
      g.Stream = null;
      const events = assistantEventsAfter(g.Events, cursor);
      cursor = latestAssistantEventSequence(events, cursor);
      g.Events = events;
      if (
        events.length === 0 &&
        g.Status === "running" &&
        g.CancelRequested === cancelRequested &&
        g.RuntimeMode === runtimeMode &&
        g.WorkspaceRunID === workspaceRunID
      ) {
        continue;
      }
    }
    cancelRequested = g.CancelRequested;
    runtimeMode = g.RuntimeMode;
    workspaceRunID = g.WorkspaceRunID;
    writeAssistantSSE(c, g);
    if (g.Status !== "running") {
      return;
    }
  }
}

/**
 * 过滤出序号严格大于游标的事件数组（始终返回非 null 数组以保证 JSON 序列化为 []）。
 * @param {object[]|null} events 事件数组。
 * @param {number} cursor 当前已读游标序号。
 * @returns {object[]} 新事件数组。
 */
function assistantEventsAfter(events, cursor) {
  const out = [];
  for (const e of events || []) {
    if (e.Sequence > cursor) {
      out.push(e);
    }
  }
  return out;
}

/**
 * 将游标推进至事件列表中的最大序号。
 * @param {object[]|null} events 事件数组。
 * @param {number} cursor 当前游标序号。
 * @returns {number} 更新后的最大序号。
 */
function latestAssistantEventSequence(events, cursor) {
  for (const e of events || []) {
    if (e.Sequence > cursor) {
      cursor = e.Sequence;
    }
  }
  return cursor;
}

module.exports = {
  assistantStreamProjection,
  assistantDraftMessagePrefix,
  assistantLiveGeneration,
  assistantLiveGenerations,
  writeAssistantSSE,
  assistantPersistedPollInterval,
  serveAssistantGenerationStream,
  streamPersistedAssistantGeneration,
  assistantEventsAfter,
  latestAssistantEventSequence,
};
