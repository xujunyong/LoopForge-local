// assistant_cli_usage.js —— 对应 Go 文件：internal/httpapi/assistant_cli_usage.go
//
// 文件作用与职责边界：
// 收集单次原生 CLI 调用过程中流式输出的 Token 用量快照（`assistantCLIUsage`）：
// 优先采用终态 `result`/`error`/`usage` 帧中的权威用量；若进程异常中断无终态帧，则按消息 ID 合并
// `message_start`/`message_delta`/`assistant` 快照回退统计，避免重复计费。

"use strict";

const { TokenUsage } = require("../domain/run.js");
const { ParseTokenUsage } = require("../runtime/protocol_tools.js");
const { assistantUsageReported, assistantTurnUsage } = require("./assistant.js");

/**
 * 单次 CLI 调用内的 Token 用量收集器（对应 Go `assistantCLIUsage` 结构体）。
 */
class assistantCLIUsage {
  /**
   * 创建用量收集器，按 Go 零值初始化字段。
   *
   * @param {Partial<assistantCLIUsage>} [init={}] 可选初始字段值。
   * @returns {assistantCLIUsage} 新的 `assistantCLIUsage` 实例。
   */
  constructor(init = {}) {
    this.final = init.final ?? null;
    this.messages = init.messages ?? {};
    this.active = init.active ?? "";
    this.anonymous = init.anonymous ?? false;
    this.next = init.next ?? 0;
  }

  /**
   * 消费一行 CLI stdout JSON 事件，更新终态权威用量或按消息 ID 合并增量用量。
   *
   * @param {string} line 单行 JSON 字符串。
   * @returns {void} 无返回值。
   */
  consume(line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch (_err) {
      return;
    }
    if (!frame || typeof frame !== "object") {
      return;
    }
    switch (frame.type) {
      case "result":
      case "error":
      case "usage": {
        const u = ParseTokenUsage(frame.usage);
        if (assistantUsageReported(u)) {
          this.final = u;
        }
        break;
      }
      case "assistant": {
        let id = (frame.message && frame.message.id) ?? "";
        if (id === "") {
          id = this.active;
          if (id === "") {
            this.next++;
            id = "anonymous-" + String(this.next);
          }
        } else if (this.anonymous && this.active !== "") {
          this.message(id, this.messages[this.active]);
          delete this.messages[this.active];
        }
        this.message(id, frame.message ? frame.message.usage : null);
        this.active = "";
        this.anonymous = false;
        break;
      }
      case "stream_event": {
        const ev = frame.event ?? {};
        if (ev.type === "message_start") {
          this.active = (ev.message && ev.message.id) ?? "";
          this.anonymous = this.active === "";
          if (this.anonymous) {
            this.next++;
            this.active = "anonymous-" + String(this.next);
          }
          this.message(this.active, ev.message ? ev.message.usage : null);
        } else if (ev.type === "message_delta") {
          this.message(this.active, ev.usage);
        }
        break;
      }
    }
  }

  /**
   * 将单条消息的用量字段浅合并到 `this.messages[id]` 中。
   *
   * @param {string} id 消息 ID。
   * @param {Record<string, any> | null} usage 原始用量映射。
   * @returns {void} 无返回值。
   */
  message(id, usage) {
    if (!usage || typeof usage !== "object" || Object.keys(usage).length === 0) {
      return;
    }
    if (!id) {
      id = this.active;
    }
    if (this.messages == null) {
      this.messages = {};
    }
    if (this.messages[id] == null) {
      this.messages[id] = {};
    }
    for (const [key, value] of Object.entries(usage)) {
      this.messages[id][key] = value;
    }
  }

  /**
   * 返回本次调用的最终 `TokenUsage`（有终态快照时直接返回，否则汇总各消息快照）。
   *
   * @returns {TokenUsage} 汇总后的用量对象。
   */
  snapshot() {
    if (this.final != null) {
      return this.final;
    }
    const total = new assistantTurnUsage();
    for (const message of Object.values(this.messages ?? {})) {
      total.add(ParseTokenUsage(message));
    }
    const u = total.snapshot();
    if (u != null) {
      return u;
    }
    return new TokenUsage();
  }
}

module.exports = {
  assistantCLIUsage,
};
