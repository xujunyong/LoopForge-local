// assistant_codex_usage.js —— 对应 Go 文件：internal/httpapi/assistant_codex_usage.go
//
// 文件作用与职责边界：
// 计算 Codex App Server 协议中单次调用与线程累计 Token 用量的差值增量（`collectUsage`），
// 避免续接线程把历史轮次的累计 Token 重复计入本轮，并输出统一的 `usage` 协议行。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(s *codexAppServer)` 跨文件方法通过 `attachCodexUsageMethods` 挂载到 `codexAppServer.prototype`。

"use strict";

/**
 * Codex App Server 上报的 Token 用量结构（对应 Go `codexTokenUsage` 结构体）。
 */
class codexTokenUsage {
  /**
   * 创建 Codex 用量对象，按 Go 零值初始化字段。
   *
   * @param {Partial<codexTokenUsage>} [init={}] 可选初始字段值。
   * @returns {codexTokenUsage} 新的 `codexTokenUsage` 实例。
   */
  constructor(init = {}) {
    this.InputTokens = init.InputTokens ?? init.inputTokens ?? 0;
    this.CachedInputTokens = init.CachedInputTokens ?? init.cachedInputTokens ?? 0;
    this.CacheWriteInputTokens = init.CacheWriteInputTokens ?? init.cacheWriteInputTokens ?? 0;
    this.OutputTokens = init.OutputTokens ?? init.outputTokens ?? 0;
    this.ReasoningTokens = init.ReasoningTokens ?? init.reasoningOutputTokens ?? 0;
    this.TotalTokens = init.TotalTokens ?? init.totalTokens ?? 0;
  }
}

/**
 * 根据本步 `last` 用量与线程累计 `total` 快照计算本次增量，累加至 `this.usageSum` 并生成一条标准 `usage` 行。
 *
 * @param {codexTokenUsage} last 单次模型调用用量。
 * @param {codexTokenUsage | null} total 线程累计用量快照（可选）。
 * @returns {string[] | null} 包含单条 `usage` JSON 行的数组；若累计值回退则返回 `null`。
 */
function collectUsage(last, total) {
  const { codexLine } = require("./assistant_engine_codex.js"); // 尚未转写
  let delta = new codexTokenUsage(last);
  if (total != null && this.usageTotal != null) {
    const prev = this.usageTotal;
    if (
      total.InputTokens < prev.InputTokens ||
      total.OutputTokens < prev.OutputTokens ||
      total.CachedInputTokens < prev.CachedInputTokens ||
      total.CacheWriteInputTokens < prev.CacheWriteInputTokens ||
      total.TotalTokens < prev.TotalTokens
    ) {
      return null;
    }
    delta = new codexTokenUsage({
      InputTokens: total.InputTokens - prev.InputTokens,
      CachedInputTokens: total.CachedInputTokens - prev.CachedInputTokens,
      CacheWriteInputTokens: total.CacheWriteInputTokens - prev.CacheWriteInputTokens,
      OutputTokens: total.OutputTokens - prev.OutputTokens,
      TotalTokens: total.TotalTokens - prev.TotalTokens,
      ReasoningTokens: Math.max(0, total.ReasoningTokens - prev.ReasoningTokens),
    });
  }
  if (total != null) {
    this.usageTotal = new codexTokenUsage(total);
  }
  if (delta.TotalTokens === 0) {
    delta.TotalTokens = delta.InputTokens + delta.OutputTokens;
  }
  this.usageSum.InputTokens += delta.InputTokens;
  this.usageSum.CachedInputTokens += delta.CachedInputTokens;
  this.usageSum.CacheWriteInputTokens += delta.CacheWriteInputTokens;
  this.usageSum.OutputTokens += delta.OutputTokens;
  this.usageSum.ReasoningTokens += delta.ReasoningTokens;
  this.usageSum.TotalTokens += delta.TotalTokens;
  const u = this.usageSum;
  this.usage = {
    input_tokens: u.InputTokens,
    cached_input_tokens: u.CachedInputTokens,
    cache_creation_input_tokens: u.CacheWriteInputTokens,
    output_tokens: u.OutputTokens,
    reasoning_tokens: u.ReasoningTokens,
    total_tokens: u.TotalTokens,
  };
  return [codexLine({ type: "usage", usage: this.usage })];
}

/**
 * 将本文件的跨文件方法挂载到 `codexAppServer.prototype`。
 *
 * @param {Function} CodexClass `codexAppServer` 构造函数。
 * @returns {void} 无返回值。
 */
function attachCodexUsageMethods(CodexClass) {
  CodexClass.prototype.collectUsage = collectUsage;
}

module.exports = {
  codexTokenUsage,
  attachCodexUsageMethods,
};
