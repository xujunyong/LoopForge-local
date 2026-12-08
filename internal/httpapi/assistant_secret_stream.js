"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_secret_stream.go
 * 职责边界：对模型流式增量事件执行跨分片凭据缓冲脱敏（assistantSecretStream），
 * 暂存可能构成密钥前缀的尾部片段并在确认安全或流结束时刷出，防止单个密钥跨多个 delta 泄露。
 */

const { redactAssistantSecrets } = require("./assistant_mcp.js");

/**
 * 缓冲中的单条流式密钥前缀片段。
 */
class assistantSecretFragment {
  /**
   * 构造片段对象。
   * @param {object} [init={}] 初始字段（event、text）。
   */
  constructor(init = {}) {
    this.event = init.event || null;
    this.text = init.text || "";
  }
}

/**
 * 流式凭据脱敏缓冲器，仅保留可能匹配某个密钥前缀的后缀。
 */
class assistantSecretStream {
  /**
   * 构造流式脱敏缓冲器。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.pending = init.pending || {};
  }

  /**
   * 推入一条流式事件，执行跨分片密钥脱敏与前缀滞留，返回可安全发出的事件列表。
   * @param {object} event 流式事件对象（assistantStreamEvent）。
   * @param {object} user 当前用户对象（domain.User）。
   * @returns {object[]|null} 可安全发送的事件数组；整段暂存时返回 null。
   */
  push(event, user) {
    const { publicAssistantEvent } = require("./assistant_activity.js");
    const { gitSecretRedactions } = require("./git_secret_redaction.js"); // 尚未转写的同包文件，保留未来路径
    const ev = { ...event };
    const kind = ev.Kind || ev.kind || "";
    if (kind === "answerReset" || kind === "draftStart") {
      for (const key of Object.keys(this.pending)) {
        if (key.startsWith("draftDelta\x00") || (kind === "answerReset" && key.startsWith("answer\x00"))) {
          delete this.pending[key];
        }
      }
    }
    const fieldName = assistantSecretFieldName(ev);
    if (!fieldName) {
      return [publicAssistantEvent(ev, user)];
    }
    const key = `${kind}\x00${ev.Parent || ev.parent || ""}\x00${ev.ID || ev.id || ""}`;
    if (ev.Full || ev.full) {
      delete this.pending[key];
      return [publicAssistantEvent(ev, user)];
    }
    const prevText = this.pending[key] ? this.pending[key].text : "";
    const text = redactAssistantSecrets(prevText + (ev[fieldName] || ""), user);
    const secrets = streamSecretsFrom(gitSecretRedactions, user);
    let keep = 0;
    for (const secret of secrets) {
      for (let n = Math.min(secret.length - 1, text.length); n > keep; n--) {
        if (text.endsWith(secret.slice(0, n))) {
          keep = n;
          break;
        }
      }
    }
    ev[fieldName] = text.slice(0, text.length - keep);
    if (keep > 0) {
      this.pending[key] = new assistantSecretFragment({ event: ev, text: text.slice(text.length - keep) });
    } else {
      delete this.pending[key];
    }
    if (ev[fieldName] === "") {
      return null;
    }
    return [publicAssistantEvent(ev, user)];
  }

  /**
   * 在流结束时按字典序刷出所有尚未构成完整密钥的缓冲后缀。
   * @param {object} user 当前用户对象。
   * @returns {object[]} 刷出的事件数组。
   */
  flush(user) {
    const { publicAssistantEvent } = require("./assistant_activity.js");
    const keys = Object.keys(this.pending).sort();
    const events = [];
    for (const key of keys) {
      const fragment = this.pending[key];
      const ev = { ...fragment.event };
      const fieldName = assistantSecretFieldName(ev);
      if (fieldName) {
        ev[fieldName] = fragment.text;
        events.push(publicAssistantEvent(ev, user));
      }
    }
    this.pending = {};
    return events;
  }
}

/**
 * 返回流式事件中需要执行跨分片脱敏的文本字段名；无需缓冲的事件返回 null。
 * @param {object} event 流式事件对象。
 * @returns {string|null} 字段名或 null。
 */
function assistantSecretFieldName(event) {
  const kind = event.Kind || event.kind || "";
  if (kind === "answer" || kind === "thinking" || kind === "agentText") {
    return "Text" in event ? "Text" : "text";
  }
  if (kind === "draftDelta") {
    return "Detail" in event ? "Detail" : "detail";
  }
  return null;
}

/**
 * 汇总全局 Git 秘密注册表与当前用户个人凭据中的全部待防护密钥列表。
 * 对应 Go `(*gitSecretRegistry).streamSecrets(user)`。
 * @param {object|null} registry gitSecretRegistry 实例。
 * @param {object} user 当前用户对象。
 * @returns {string[]} 密钥字符串数组。
 */
function streamSecretsFrom(registry, user) {
  const secrets = registry && Array.isArray(registry.sorted) ? [...registry.sorted] : [];
  for (const raw of [
    user && user.CodeBuddyAPIKey,
    user && user.CodexAPIKey,
    user && user.ClaudeCodeAPIKey,
    user && user.GitToken,
  ]) {
    const trimmed = (raw || "").trim();
    if (trimmed !== "") {
      secrets.push(trimmed);
    }
  }
  return secrets;
}

module.exports = {
  assistantSecretFragment,
  assistantSecretStream,
  assistantSecretFieldName,
  streamSecretsFrom,
};
