// agent_tool_call_cancel.js —— 对应 Go 文件：internal/httpapi/agent_tool_call_cancel.go
//
// 文件作用与职责边界：
// 管理会话级 MCP 网关中正在执行的 `tools/call` 取消映射：
// 将 JSON-RPC 请求 ID 规范化为带类型前缀的键（区分字符串与数字），解析 `notifications/cancelled` 中的 `requestId`，
// 并在 `AgentToolSession` 上跟踪与按需取消进行中的工具调用。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(s *AgentToolSession)` 跨文件方法挂载到 `AgentToolSession.prototype`（延迟 `require("./agent_tool_session.js")`）；
// - Go 的 `sync.Mutex` 在单线程 JS 中直接略去；`context.WithCancel` 译为 `AbortController`。

"use strict";

/**
 * 单个进行中工具调用的取消句柄（对应 Go `agentToolCallCancel` 结构体）。
 */
class agentToolCallCancel {
  /**
   * 创建取消句柄，按 Go 零值初始化字段。
   *
   * @param {Partial<agentToolCallCancel>} [init={}] 可选初始字段值。
   * @returns {agentToolCallCancel} 新的 `agentToolCallCancel` 实例。
   */
  constructor(init = {}) {
    this.cancel = init.cancel ?? null;
  }
}

/**
 * 为 JSON-RPC 请求 ID 生成区分类型的键名（字符串前缀 `s:`，数字前缀 `n:`）。
 *
 * @param {any} id JSON-RPC 请求 ID。
 * @returns {string} 规范化键名；空值或不支持类型返回空字符串。
 */
function agentToolRPCIDKey(id) {
  if (id == null) {
    return "";
  }
  if (typeof id === "string") {
    return "s:" + id;
  }
  if (typeof id === "number" && Number.isFinite(id)) {
    const s = String(id);
    return "n:" + (s.endsWith(".0") ? s.slice(0, -2) : s);
  }
  return "";
}

/**
 * 从 `notifications/cancelled` 通知的 `params` 中提取并规范化目标 `requestId`。
 *
 * @param {Buffer | string | Object | null} params JSON-RPC 参数载荷。
 * @returns {string} 规范化请求键名或空字符串。
 */
function cancelledRequestID(params) {
  let payload;
  try {
    if (params == null) {
      return "";
    }
    payload =
      typeof params === "string" || Buffer.isBuffer(params)
        ? JSON.parse(Buffer.isBuffer(params) ? params.toString("utf8") : params)
        : params;
  } catch (_err) {
    return "";
  }
  return agentToolRPCIDKey(payload ? payload.requestId : null);
}

/**
 * 注册一条可被同 ID `notifications/cancelled` 中止的工具调用，返回子上下文信号与清理回调。
 *
 * @param {AbortSignal | null} ctx 父取消信号。
 * @param {any} id JSON-RPC 请求 ID。
 * @returns {[AbortSignal, function(): void]} `[callSignal, done]` 元组。
 */
function trackToolCall(ctx, id) {
  const controller = new AbortController();
  if (ctx && typeof ctx.addEventListener === "function") {
    ctx.addEventListener("abort", () => controller.abort(ctx.reason), { once: true });
  }
  const cancel = () => controller.abort();
  const key = agentToolRPCIDKey(id);
  if (key === "") {
    return [controller.signal, cancel];
  }
  const entry = new agentToolCallCancel({ cancel });
  if (this.toolCalls == null) {
    this.toolCalls = {};
  }
  this.toolCalls[key] = entry;
  return [
    controller.signal,
    () => {
      if (this.toolCalls && this.toolCalls[key] === entry) {
        delete this.toolCalls[key];
      }
      cancel();
    },
  ];
}

/**
 * 按规范化请求键取消正在执行的工具调用并移除登记条目。
 *
 * @param {string} key 规范化请求键名。
 * @returns {void} 无返回值。
 */
function cancelToolCall(key) {
  if (!key) {
    return;
  }
  const entry = this.toolCalls ? this.toolCalls[key] : null;
  if (this.toolCalls) {
    delete this.toolCalls[key];
  }
  if (entry != null && typeof entry.cancel === "function") {
    entry.cancel();
  }
}

/**
 * 将本文件的跨文件方法挂载到 `AgentToolSession.prototype`。
 *
 * @param {Function} SessionClass `AgentToolSession` 构造函数。
 * @returns {void} 无返回值。
 */
function attachAgentToolCallCancelMethods(SessionClass) {
  SessionClass.prototype.trackToolCall = trackToolCall;
  SessionClass.prototype.cancelToolCall = cancelToolCall;
}

module.exports = {
  agentToolCallCancel,
  agentToolRPCIDKey,
  cancelledRequestID,
  attachAgentToolCallCancelMethods,
};
