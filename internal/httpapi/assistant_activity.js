// assistant_activity.js —— 对应 Go 文件：internal/httpapi/assistant_activity.go
//
// 文件作用与职责边界：
// 管理 AI 助手单轮流式活动日志（`assistantActivityLog`）与可见回复去重拼装：
// 合并同代理的流式思考/正文片段、按 512 条与 512KB 上限控制元数据体积、折叠重复段落与 CLI 噪音提示、
// 对面向用户的活动事件执行密钥脱敏（`publicAssistantEvent`），以及剥离仅用于前端展示的执行元数据构造模型上下文消息（`assistantPromptMessages`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Mutex` 在单线程 JS 中直接略去；
// - Go 的 `strings.SplitSeq` 译为 `String.prototype.split`。

"use strict";

const { AssistantActivityEvent } = require("../domain/assistant.js");

/**
 * AI 助手单轮流式活动日志累加器（对应 Go `assistantActivityLog` 结构体）。
 */
class assistantActivityLog {
  /**
   * 创建活动日志累加器，按 Go 零值初始化字段。
   *
   * @param {Partial<assistantActivityLog>} [init={}] 可选初始字段值。
   * @returns {assistantActivityLog} 新的 `assistantActivityLog` 实例。
   */
  constructor(init = {}) {
    this.events = init.events ?? [];
    this.leadingSpace = init.leadingSpace ?? "";
    this.bytes = init.bytes ?? 0;
    this.truncated = init.truncated ?? false;
  }

  /**
   * 追加一条流式事件：按事件类型合并思考/正文增量、就地更新 Docker 构建步骤详情，并受 512 条 / 512KB 上限保护。
   *
   * @param {Object} event 流式事件对象（`assistantStreamEvent`）。
   * @returns {void} 无返回值。
   */
  add(event) {
    const { truncateRunes } = require("./assistant.js");
    const { assistantDockerBuildTool } = require("./assistant_workspace_build.js"); // 尚未转写

    switch (event.Kind) {
      case "answerReset":
        this.dropTextLocked();
        return;
      case "answer":
      case "text":
        this.appendTextLocked(event);
        return;
      case "thinkingStart":
      case "thinking":
      case "tool":
      case "toolDone":
      case "status":
      case "agentText":
      case "agentModel":
        break;
      default:
        return;
    }
    this.leadingSpace = "";
    const ev = Object.assign(new AssistantActivityEvent(), event);
    const starting = ev.Kind === "thinkingStart";
    if (starting) {
      ev.Kind = "thinking";
      ev.ID = `thinking-${this.events.length}`;
      ev.Text = "";
    }
    if (
      !starting &&
      ev.Kind === "thinking" &&
      this.events.length > 0 &&
      this.events[this.events.length - 1].Kind === "thinking" &&
      this.events[this.events.length - 1].Parent === ev.Parent
    ) {
      const last = this.events[this.events.length - 1];
      if (ev.Full && last.Text.includes((ev.Text ?? "").trim())) {
        return;
      }
      if (last.Text.length + ev.Text.length > 32000 || this.bytes + ev.Text.length > 512 << 10) {
        this.truncated = true;
        return;
      }
      last.Text += ev.Text;
      this.bytes += ev.Text.length;
      return;
    }
    if (ev.Kind === "agentText") {
      for (const existing of this.events) {
        if (existing.Kind === "agentText" && existing.Parent === ev.Parent && existing.Text === ev.Text) {
          return;
        }
      }
    }
    ev.Input = truncateRunes(ev.Input, 8000);
    ev.Output = truncateRunes(ev.Output, 8000);
    if (ev.Kind === "tool" && ev.Tool === assistantDockerBuildTool && ev.ID !== "") {
      for (let i = this.events.length - 1; i >= 0; i--) {
        const step = this.events[i];
        if (step.Kind === "tool" && step.Tool === ev.Tool && step.ID === ev.ID) {
          const detail = truncateRunes(ev.Detail, 4000);
          const nextBytes = this.bytes - step.Detail.length + detail.length;
          if (nextBytes > 512 << 10) {
            this.truncated = true;
            return;
          }
          this.bytes = nextBytes;
          step.Detail = detail;
          return;
        }
      }
    }
    const size = ev.Text.length + ev.Detail.length + ev.Input.length + ev.Output.length;
    if (this.events.length >= 512 || this.bytes + size > 512 << 10) {
      this.truncated = true;
      return;
    }
    ev.Text = truncateRunes(ev.Text, 32000);
    ev.Detail = truncateRunes(ev.Detail, 4000);
    ev.Full = false;
    this.events.push(ev);
    this.bytes += ev.Text.length + ev.Detail.length + ev.Input.length + ev.Output.length;
  }

  /**
   * 合并连续的正文增量块并抑制 CLI 在工具调用后重复发送的完整正文副本。
   *
   * @param {Object} event 正文类流式事件。
   * @returns {void} 无返回值。
   */
  appendTextLocked(event) {
    const { limitRunes } = require("./assistant_stream.js"); // 尚未转写
    let text = event.Text ?? "";
    if (text === "") {
      return;
    }
    const continues = this.events.length > 0 && this.events[this.events.length - 1].Kind === "text";
    const trimmed = text.trim();
    if (!continues && trimmed === "") {
      if (!event.Full && this.leadingSpace.length + text.length <= 32000) {
        this.leadingSpace += text;
      }
      return;
    }
    if (!event.Full) {
      text = this.leadingSpace + text;
    }
    this.leadingSpace = "";
    if (event.Full && trimmed !== "") {
      for (const existing of this.events) {
        if (existing.Kind === "text" && existing.Text.includes(trimmed)) {
          return;
        }
      }
      if (continues) {
        const last = this.events[this.events.length - 1];
        const previous = last.Text.trim();
        if (
          previous !== "" &&
          (trimmed.startsWith(previous) || replyCompact(trimmed).startsWith(replyCompact(previous)))
        ) {
          if (text.length > 32000 || this.bytes - last.Text.length + text.length > 512 << 10) {
            this.truncated = true;
            return;
          }
          this.bytes += text.length - last.Text.length;
          last.Text = text;
          return;
        }
      }
    }
    if (continues) {
      const last = this.events[this.events.length - 1];
      if (last.Text.length + text.length > 32000 || this.bytes + text.length > 512 << 10) {
        this.truncated = true;
        return;
      }
      last.Text += text;
      this.bytes += text.length;
      return;
    }
    if (this.events.length >= 512 || this.bytes + text.length > 512 << 10) {
      this.truncated = true;
      return;
    }
    const ev = Object.assign(new AssistantActivityEvent(), event, {
      Kind: "text",
      Full: false,
      Tool: "",
      Detail: "",
      Text: limitRunes(text, 32000),
      ID: event.ID || `text-${this.events.length}`,
    });
    this.events.push(ev);
    this.bytes += ev.Text.length;
  }

  /**
   * 丢弃已累积的全部 `text` 事件（响应 `answerReset` 重写事件）。
   *
   * @returns {void} 无返回值。
   */
  dropTextLocked() {
    const kept = [];
    let used = 0;
    for (const event of this.events) {
      if (event.Kind === "text") {
        continue;
      }
      kept.push(event);
      used += event.Text.length + event.Detail.length;
    }
    this.events = kept;
    this.bytes = used;
    this.leadingSpace = "";
  }

  /**
   * 生成当前活动日志快照；若发生截断则在尾部追加状态提示条目。
   *
   * @returns {AssistantActivityEvent[]} 活动事件快照数组。
   */
  snapshot() {
    const out = this.events.slice();
    if (this.truncated) {
      out.push(new AssistantActivityEvent({ Kind: "status", Text: "部分执行记录超过保存上限，已省略。" }));
    }
    return out;
  }

  /**
   * 生成面向指定用户的脱敏活动日志快照。
   *
   * @param {Object} user 用户对象（`domain.User`）。
   * @returns {AssistantActivityEvent[]} 脱敏后的活动事件数组。
   */
  forUser(user) {
    return this.snapshot().map((ev) => publicAssistantEvent(ev, user));
  }
}

/**
 * 去除首部空行与尾部空白，同时保留首个非空行的前导缩进（避免破坏 Markdown 代码块）。
 *
 * @param {string} text 原始回复文本。
 * @returns {string} 修剪后的文本。
 */
function trimAssistantReplyText(text) {
  text = (text ?? "").replace(/\s+$/, "");
  while (true) {
    const idx = text.indexOf("\n");
    if (idx < 0) {
      return text;
    }
    const line = text.slice(0, idx);
    if (line.trim() !== "") {
      return text;
    }
    text = text.slice(idx + 1);
  }
}

/**
 * 去除文本中全部空白字符，用于忽略空白差异的重复段落比对。
 *
 * @param {string} text 原始文本。
 * @returns {string} 紧凑无空白文本。
 */
function replyCompact(text) {
  return (text ?? "").trim().split(/\s+/).filter(Boolean).join("");
}

/**
 * 当两段文本去空白后相同时，优先保留包含更多空格与换行的较长版本。
 *
 * @param {string} primary 主文本。
 * @param {string} alternate 备选文本。
 * @returns {string} 更完整的文本版本。
 */
function replyRicher(primary, alternate) {
  return alternate.length > primary.length ? alternate : primary;
}

/**
 * 按双换行 `\n\n` 切分非空段落列表。
 *
 * @param {string} text 原始文本。
 * @returns {string[]} 非空段落数组。
 */
function replyParagraphs(text) {
  const out = [];
  for (const part of (text ?? "").split("\n\n")) {
    if (part.trim() !== "") {
      out.push(part);
    }
  }
  return out;
}

/**
 * 去除回复末尾重复的尾段或整段复读副本，仅保留去重后的段落。
 *
 * @param {string} text 原始回复文本。
 * @returns {string} 去重后的回复文本。
 */
function dropRepeatedReply(text) {
  let parts = replyParagraphs(text);
  const originalCount = parts.length;
  while (parts.length >= 2 && replyCompact(parts[parts.length - 1]) === replyCompact(parts[parts.length - 2])) {
    parts = parts.slice(0, -1);
  }
  if (parts.length >= 2 && parts.length % 2 === 0) {
    const mid = parts.length / 2;
    if (replyCompact(parts.slice(0, mid).join("\n\n")) === replyCompact(parts.slice(mid).join("\n\n"))) {
      parts = parts.slice(0, mid);
    }
  }
  if (parts.length === originalCount && originalCount > 0) {
    return text;
  }
  return parts.join("\n\n");
}

/**
 * 合并流式活动中的全部 `text` 段落与 CLI 最终 `result` 文本，消除重复拷贝并保留工具调用前后的完整正文。
 *
 * @param {string} final CLI 返回的最终文本。
 * @param {AssistantActivityEvent[]} events 本轮活动事件列表。
 * @returns {string} 最终展示给用户的完整回复文本。
 */
function assistantVisibleReply(final, events) {
  const { assistantCLINoticeText } = require("./assistant_stream.js"); // 尚未转写
  final = stripAssistantCLINotices(final);
  const parts = [];
  for (const event of events ?? []) {
    if (event.Kind !== "text") {
      continue;
    }
    const text = (event.Text ?? "").trim();
    if (text !== "" && !assistantCLINoticeText(text)) {
      parts.push((event.Text ?? "").replace(/^[\r\n]+|[\r\n]+$/g, ""));
    }
  }
  const joined = parts.join("\n\n");
  final = trimAssistantReplyText(final);
  if (joined === "") {
    return dropRepeatedReply(final);
  }
  const compactJoined = replyCompact(joined);
  const compactFinal = replyCompact(final);
  if (
    final === "" ||
    compactFinal === "" ||
    compactFinal === compactJoined + compactJoined ||
    joined.includes(final)
  ) {
    return joined;
  }
  if (compactFinal === compactJoined) {
    return replyRicher(joined, final);
  }
  if (final.includes(joined) || compactFinal.startsWith(compactJoined)) {
    const repeated = dropRepeatedReply(final);
    if (replyCompact(repeated) === compactJoined) {
      return replyRicher(joined, repeated);
    }
    return repeated;
  }
  const last = parts[parts.length - 1];
  if (replyCompact(final) === replyCompact(last)) {
    if (final.length > last.length && joined.endsWith(last)) {
      return joined.slice(0, joined.length - last.length) + final;
    }
    return joined;
  }
  if (final.startsWith(last)) {
    const suffix = trimAssistantReplyText(final.slice(last.length));
    if (suffix === "" || replyCompact(suffix) === replyCompact(last)) {
      return joined;
    }
    return dropRepeatedReply(joined + "\n\n" + suffix);
  }
  return dropRepeatedReply(joined + "\n\n" + final);
}

/**
 * 剥离 CLI 输出中的 `"Tool ... does not exist in the current tool set"` 提示行；若全为提示行则原样保留。
 *
 * @param {string} text 原始文本。
 * @returns {string} 清洗后的文本。
 */
function stripAssistantCLINotices(text) {
  const { assistantCLINoticeText } = require("./assistant_stream.js"); // 尚未转写
  if (!(text ?? "").includes("does not exist in the current tool set")) {
    return text;
  }
  const kept = text.split("\n").filter((line) => !assistantCLINoticeText(line));
  const stripped = trimAssistantReplyText(kept.join("\n"));
  if (stripped === "") {
    return text;
  }
  return stripped;
}

/**
 * 判断一次中断或完成的对话轮次是否包含值得持久化保留的正文、思考或工具活动。
 *
 * @param {string} text 回复正文。
 * @param {AssistantActivityEvent[]} events 活动事件列表。
 * @returns {boolean} 是否值得保留。
 */
function transcriptWorthKeeping(text, events) {
  if ((text ?? "").trim() !== "") {
    return true;
  }
  for (const event of events ?? []) {
    if ((event.Kind === "text" || event.Kind === "thinking") && (event.Text ?? "").trim() !== "") {
      return true;
    }
    if (event.Kind === "tool" || event.Kind === "toolDone") {
      return true;
    }
  }
  return false;
}

/**
 * 为流式活动事件补齐时间戳并对 `Text`/`Detail`/`Input`/`Output` 执行用户密钥脱敏。
 *
 * @param {Object} event 流式事件对象。
 * @param {Object} user 用户对象（`domain.User`）。
 * @returns {Object} 脱敏后的事件副本。
 */
function publicAssistantEvent(event, user) {
  const { redactAssistantSecrets } = require("./assistant_secret_stream.js"); // 尚未转写
  const out = Object.assign({}, event);
  if (out.At == null) {
    out.At = new Date();
  }
  out.Text = redactAssistantSecrets(out.Text, user);
  out.Detail = redactAssistantSecrets(out.Detail, user);
  out.Input = redactAssistantSecrets(out.Input, user);
  out.Output = redactAssistantSecrets(out.Output, user);
  return out;
}

/**
 * 复制会话消息列表供模型提示词使用，剥离仅供 UI 展示的 `Activity`/`RunIDs`/`Assets`/`Model`/`Usage` 并展开未完成消息。
 *
 * @param {Array<Object>} messages 原始会话消息数组（`domain.AssistantMessage[]`）。
 * @returns {Array<Object>} 适用于模型上下文的消息数组副本。
 */
function assistantPromptMessages(messages) {
  const { assistantUnfinishedPromptContent } = require("./assistant_unfinished.js"); // 尚未转写
  return (messages ?? []).map((msg) => {
    const copy = Object.assign({}, msg, {
      Activity: null,
      RunIDs: null,
      Assets: null,
      Model: "",
      Usage: null,
    });
    if (copy.Unfinished !== "") {
      copy.Content = assistantUnfinishedPromptContent(msg);
      copy.Unfinished = "";
    }
    return copy;
  });
}

module.exports = {
  assistantActivityLog,
  trimAssistantReplyText,
  replyCompact,
  replyRicher,
  replyParagraphs,
  dropRepeatedReply,
  assistantVisibleReply,
  stripAssistantCLINotices,
  transcriptWorthKeeping,
  publicAssistantEvent,
  assistantPromptMessages,
};
