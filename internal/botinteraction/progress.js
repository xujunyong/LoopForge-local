// progress.js —— 对应 Go 文件：internal/botinteraction/progress.go
//
// 文件作用与职责边界：
// 管理企业微信单气泡流式进度回复：提供向上下文上报公开阶段文案的 `ReportProgress`，
// 跟踪单条交互的流式发送状态（`responseStream`），并通过 `progressTurn` 每 8 秒周期刷新已等待耗时，
// 让慢模型或排队任务在同一条回复气泡中保持可见。
//
// Go 与 JS 语法差异说明：
// - Go 的 `context.WithValue(ctx, progressKey{}, publish)` 译为在上下文对象上附加私有符号属性 `progressKey`；
// - Go 的 `sync.Mutex` 在单线程 JS 中直接略去；`s.streams` 为 `Map`（对应 `sync.Map`）；
// - Go 的后台 `go func()` + `time.NewTicker(8 * time.Second)` 译为 `setInterval` 定时器并返回停止回调。

"use strict";

const { ReplyError } = require("./socket.js");

const progressKey = Symbol("botinteraction.progressKey");

const errorsStreamUnavailable = new Error("流式回复不可用");

/**
 * 向当前上下文绑定的进度发布器上报公开状态文案（切勿传入模型思考、工具参数、凭据或未定稿正文）。
 * 使用场景：AI 助手或工具执行过程中向企业微信流式气泡汇报阶段进展。
 *
 * @param {Object | null} ctx 执行上下文对象。
 * @param {string} status 公开阶段状态描述。
 * @returns {void} 无返回值。
 */
function ReportProgress(ctx, status) {
  if (ctx && typeof ctx[progressKey] === "function") {
    ctx[progressKey](status);
  }
}

/**
 * 单条交互的流式回复状态（对应 Go `responseStream` 结构体）。
 */
class responseStream {
  /**
   * 创建流式回复状态对象，按 Go 零值初始化字段。
   *
   * @param {Partial<responseStream>} [init={}] 可选初始字段值。
   * @returns {responseStream} 新的 `responseStream` 实例。
   */
  constructor(init = {}) {
    this.started = init.started ?? false;
    this.disabled = init.disabled ?? false;
    this.finished = init.finished ?? false;
  }
}

/**
 * 通过长连接向指定交互消息发送流式回复分片或终态回复。
 *
 * @param {AbortSignal} ctx 调用取消信号。
 * @param {Object} item 交互事件对象（`domain.BotInteraction`）。
 * @param {string} content 回复内容。
 * @param {boolean} finish 是否结束流式气泡。
 * @returns {void} 无返回值；失败时抛出错误。
 */
function stream(ctx, item, content, finish) {
  this.streamWithState(ctx, item, content, finish, this.streamState(item.ID));
}

/**
 * 获取或初始化指定交互 ID 对应的 `responseStream` 状态对象。
 *
 * @param {string} id 交互记录 ID。
 * @returns {responseStream} 对应的流式状态对象。
 */
function streamState(id) {
  let state = this.streams.get(id);
  if (!state) {
    state = new responseStream();
    this.streams.set(id, state);
  }
  return state;
}

/**
 * 在持有所属 `responseStream` 状态的前提下发送 `aibot_respond_msg` 流式帧；
 * 命中业务拒绝错误（`ReplyError`）时自动禁用后续流式回复。
 *
 * @param {AbortSignal} ctx 调用取消信号。
 * @param {Object} item 交互事件对象（`domain.BotInteraction`）。
 * @param {string} content 回复内容。
 * @param {boolean} finish 是否为终态帧。
 * @param {responseStream} state 该消息对应的流式状态。
 * @returns {void} 无返回值；流式不可用或发送失败时抛出错误。
 */
function streamWithState(ctx, item, content, finish, state) {
  if (state.finished) {
    return;
  }
  if (state.disabled || item.RequestID === "") {
    if (finish) {
      throw errorsStreamUnavailable;
    }
    return;
  }
  if (state.started && content === "已收到，正在处理…") {
    return;
  }
  try {
    this.request(ctx, "aibot_respond_msg", item.RequestID, {
      msgtype: "stream",
      stream: { id: item.ID, content, finish },
    });
  } catch (err) {
    state.disabled = err instanceof ReplyError;
    throw err;
  }
  state.started = true;
  state.finished = finish;
}

/**
 * 为单轮交互启动流式进度上报定时任务（每 8 秒刷新一次阶段文案与已等待秒数），
 * 返回附带进度发布器的子上下文与停止回调。
 *
 * @param {Object} ctx 父上下文对象。
 * @param {Object} item 交互事件对象（`domain.BotInteraction`）。
 * @returns {[Object, function(): void]} `[childCtx, stop]` 元组。
 */
function progressTurn(ctx, item) {
  let phase = "正在理解你的请求";
  const publish = (status) => {
    phase = status;
  };
  const started = Date.now();
  try {
    this.stream(ctx, item, "已收到，正在处理…", false);
  } catch (_err) {
    // 初始回执失败忽略
  }
  const timer = setInterval(() => {
    if (ctx && ctx.aborted) {
      clearInterval(timer);
      return;
    }
    const secs = Math.floor((Date.now() - started) / 1000);
    try {
      this.stream(ctx, item, `${phase}…（已等待 ${secs} 秒）`, false);
    } catch (_err) {
      // 进度推送失败不影响主流程
    }
  }, 8000);
  const childCtx = Object.create(ctx ?? null);
  childCtx[progressKey] = publish;
  const stop = () => {
    clearInterval(timer);
  };
  return [childCtx, stop];
}

/**
 * 将本文件的跨文件方法挂载到 `socket.prototype`。
 *
 * @param {Function} SocketClass `botinteraction.socket` 构造函数。
 * @returns {void} 无返回值。
 */
function attachProgressMethods(SocketClass) {
  SocketClass.prototype.stream = stream;
  SocketClass.prototype.streamState = streamState;
  SocketClass.prototype.streamWithState = streamWithState;
  SocketClass.prototype.progressTurn = progressTurn;
}

module.exports = {
  ReportProgress,
  attachProgressMethods,
};
