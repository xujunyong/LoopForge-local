"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_stream.go
 * 职责边界：解析 CLI stream-json 单行输出为前端流式活动事件（assistantStreamEvent），
 * 提供去重过滤器（assistantStreamFilter）、工具展示名与细节格式化、子 Agent 归属标注及报告提取。
 */

const { AssistantActivityEvent } = require("../domain/assistant.js");
const { truncateRunes } = require("./assistant.js");

const assistantStreamEvent = AssistantActivityEvent;
const assistantSessionToolPrefix = "mcp__agentflow_session__";

const assistantCLINoticeRe = /^Tool "[^"]+" does not exist in the current tool set\.?$/;
const assistantAgentIDRe = /Agent ID:\s*(agent-[A-Za-z0-9-]+)/;
const assistantAgentTrailerRe = /^\s*\[?\s*(Agent ID|agentId)\s*:.*$/gm;

/**
 * 流式活动事件去重与草稿作用域过滤器。
 */
class assistantStreamFilter {
  /**
   * 构造流式过滤器实例。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.inReply = Boolean(init.inReply);
    this.lastStatus = init.lastStatus || "";
    this.lastTool = init.lastTool || "";
    this.lastDetail = init.lastDetail || "";
    this.seenTools = init.seenTools || null;
    this.agentModels = init.agentModels || null;
    this.answer = init.answer || "";
    this.thinking = init.thinking || "";
  }

  /**
   * 判断一条流式事件是否应当转发给前端并更新内部去重状态。
   * @param {AssistantActivityEvent} ev 流式事件对象。
   * @returns {boolean} 是否转发。
   */
  accept(ev) {
    switch (ev.Kind) {
      case "draftStart":
        this.inReply = true;
        return true;
      case "draftDelta":
        return this.inReply && ev.Detail !== "";
      case "status":
        if (ev.Text === "" || ev.Text === this.lastStatus) {
          return false;
        }
        this.lastStatus = ev.Text;
        return true;
      case "answer": {
        const ref = { value: this.answer };
        const ok = appendStreamText(ref, ev);
        this.answer = ref.value;
        return ok;
      }
      case "tool":
        this.inReply = false;
        return this.acceptTool(ev);
      case "thinkingStart":
        this.inReply = false;
        return true;
      case "toolDone":
        return ev.ID !== "";
      case "thinking": {
        const ref = { value: this.thinking };
        const ok = appendStreamText(ref, ev);
        this.thinking = ref.value;
        return ok;
      }
      case "agentModel":
        if (ev.Parent === "" || ev.Model === "" || (this.agentModels && this.agentModels[ev.Parent] === ev.Model)) {
          return false;
        }
        if (!this.agentModels) {
          this.agentModels = {};
        }
        this.agentModels[ev.Parent] = ev.Model;
        return true;
      default:
        return ev.Text !== "" || ev.Tool !== "";
    }
  }

  /**
   * 对工具调用通告执行隐藏协议工具与按 ID / 上一次调用去重。
   * @param {AssistantActivityEvent} ev 工具调用事件。
   * @returns {boolean} 是否转发。
   */
  acceptTool(ev) {
    if (assistantProtocolTool(ev.Tool)) {
      return false;
    }
    if (ev.ID !== "") {
      if (!this.seenTools) {
        this.seenTools = {};
      }
      const seen = `${ev.Detail}\x00${ev.Subagent}\x00${ev.Input}\x00${ev.AgentID}\x00${ev.Model}`;
      if (Object.prototype.hasOwnProperty.call(this.seenTools, ev.ID)) {
        const previous = this.seenTools[ev.ID];
        if (seen === previous || (ev.Detail === "" && ev.Subagent === "" && ev.Input === "" && ev.Model === "")) {
          return false;
        }
      }
      this.seenTools[ev.ID] = seen;
      this.lastTool = ev.Tool;
      this.lastDetail = ev.Detail;
      return true;
    }
    if (ev.Tool === "") {
      return false;
    }
    if (ev.Tool === this.lastTool && ev.Detail === this.lastDetail) {
      return false;
    }
    this.lastTool = ev.Tool;
    this.lastDetail = ev.Detail;
    return true;
  }
}

/**
 * 累加流式回答或思考文本并丢弃空文本或已被增量覆盖的整段重复块。
 * @param {{ value: string }} acc 累加器引用。
 * @param {AssistantActivityEvent} ev 流式事件。
 * @returns {boolean} 是否转发该事件。
 */
function appendStreamText(acc, ev) {
  if (!ev.Text) {
    return false;
  }
  if (ev.Full && acc.value !== "" && acc.value.includes(ev.Text.trim())) {
    return false;
  }
  acc.value += ev.Text;
  return true;
}

/**
 * 去除会话 MCP 工具名前缀 `mcp__agentflow_session__` 与首尾空白。
 * @param {string} name 原始工具名。
 * @returns {string} 裸工具名。
 */
function assistantSessionToolName(name) {
  const trimmed = (name || "").trim();
  return trimmed.startsWith(assistantSessionToolPrefix) ? trimmed.slice(assistantSessionToolPrefix.length) : trimmed;
}

/**
 * 判断工具是否为隐藏的协议内部工具（submit_assistant_reply / submit_clarification）。
 * @param {string} name 工具名。
 * @returns {boolean} 是否为协议内部工具。
 */
function assistantProtocolTool(name) {
  const bare = assistantSessionToolName(name);
  return bare === "submit_assistant_reply" || bare === "submit_clarification";
}

/**
 * 解析单行 stream-json 输出为流式事件数组，并自动附着子 Agent 的 parent_tool_use_id。
 * @param {string} line 单行 JSON 文本。
 * @returns {AssistantActivityEvent[]|null} 流式事件数组或 null。
 */
function assistantStreamEvents(line) {
  const events = assistantLineEvents(line);
  if (!events || events.length === 0) {
    return events;
  }
  try {
    const origin = JSON.parse((line || "").trim());
    const parent = origin && typeof origin.parent_tool_use_id === "string" ? origin.parent_tool_use_id.trim() : "";
    if (parent !== "") {
      for (const ev of events) {
        ev.Parent = parent;
      }
    }
  } catch (_) {}
  return events;
}

/**
 * 解析单行 stream-json 中的 assistant / stream_event / user / system 事件块。
 * @param {string} line 单行 JSON 文本。
 * @returns {AssistantActivityEvent[]|null} 流式事件数组或 null。
 */
function assistantLineEvents(line) {
  line = (line || "").trim();
  if (line === "" || line[0] !== "{") {
    return null;
  }
  let evt;
  try {
    evt = JSON.parse(line);
  } catch (_) {
    return null;
  }
  if (!evt || typeof evt !== "object") {
    return null;
  }
  const subAgent = typeof evt.parent_tool_use_id === "string" && evt.parent_tool_use_id.trim() !== "";
  switch (evt.type) {
    case "assistant": {
      const out = [];
      const model = evt.message && typeof evt.message.model === "string" ? evt.message.model.trim() : "";
      if (subAgent && model !== "" && !assistantPlaceholderModel(model)) {
        out.push(new assistantStreamEvent({ Kind: "agentModel", Model: truncateRunes(model, 128) }));
      }
      for (const block of (evt.message && Array.isArray(evt.message.content) ? evt.message.content : [])) {
        if (block.type === "thinking") {
          const text = (block.thinking || "").trim();
          if (text !== "") {
            out.push(new assistantStreamEvent({ Kind: "thinking", Text: text, Full: true }));
          }
        } else if (block.type === "text") {
          const text = (block.text || "").trim();
          if (text === "" || text.startsWith("{") || assistantCLINoticeText(text)) {
            continue;
          }
          if (subAgent) {
            out.push(new assistantStreamEvent({ Kind: "agentText", Text: text, Full: true }));
          } else {
            out.push(new assistantStreamEvent({ Kind: "answer", Text: block.text, Full: true }));
          }
        } else if (block.type === "tool_use") {
          const [ev, ok] = assistantToolStreamEvent(block.id || "", block.name || "", JSON.stringify(block.input ?? null));
          if (ok) {
            out.push(ev);
          }
        }
      }
      return out;
    }
    case "stream_event": {
      const inner = evt.event || {};
      if (inner.type === "content_block_start" && inner.content_block) {
        const cb = inner.content_block;
        if (cb.type === "tool_use") {
          if (assistantSessionToolName(cb.name || "") === "submit_assistant_reply") {
            if (subAgent) {
              return null;
            }
            return [new assistantStreamEvent({ Kind: "draftStart", ID: (cb.id || "").trim() })];
          }
          const [ev, ok] = assistantToolStreamEvent(cb.id || "", cb.name || "", JSON.stringify(cb.input ?? null));
          if (ok) {
            return [ev];
          }
        } else if (cb.type === "thinking") {
          return [new assistantStreamEvent({ Kind: "thinkingStart" })];
        }
      }
      const delta = inner.delta || {};
      if (delta.type === "thinking_delta" && delta.thinking) {
        return [new assistantStreamEvent({ Kind: "thinking", Text: delta.thinking })];
      }
      if (delta.type === "input_json_delta" && delta.partial_json && !subAgent) {
        return [new assistantStreamEvent({ Kind: "draftDelta", Detail: delta.partial_json })];
      }
      if (delta.type === "text_delta" && delta.text && !subAgent) {
        return [new assistantStreamEvent({ Kind: "answer", Text: delta.text })];
      }
      return null;
    }
    case "user": {
      const out = [];
      for (const block of (evt.message && Array.isArray(evt.message.content) ? evt.message.content : [])) {
        if (block.type === "tool_result" && typeof block.tool_use_id === "string" && block.tool_use_id.trim() !== "") {
          const done = new assistantStreamEvent({
            Kind: "toolDone",
            ID: block.tool_use_id.trim(),
            Failed: Boolean(block.is_error),
          });
          const report = assistantResultText(block.content);
          const m = assistantAgentIDRe.exec(report);
          if (m) {
            done.AgentID = m[1];
            done.Output = truncateRunes(assistantAgentReport(report), 8000);
          }
          out.push(done);
        }
      }
      return out;
    }
    case "system":
      return [new assistantStreamEvent({ Kind: "status", Text: "已连接模型，开始思考…" })];
    default:
      return null;
  }
}

/**
 * 判断文本是否为 CLI 内置的“工具不存在”恢复提示。
 * @param {string} text 文本内容。
 * @returns {boolean} 是否为 CLI 提示文案。
 */
function assistantCLINoticeText(text) {
  return assistantCLINoticeRe.test((text || "").trim());
}

/**
 * 构造工具调用的流式事件（含 Agent/Task 子代理派发参数解析）。
 * @param {string} id 工具调用 ID。
 * @param {string} name 工具名称。
 * @param {string|Buffer} input 工具参数 JSON。
 * @returns {[AssistantActivityEvent, boolean]} [流式事件, 是否有效展示]。
 */
function assistantToolStreamEvent(id, name, input) {
  name = assistantSessionToolName(name);
  if (name === "" || assistantProtocolTool(name)) {
    return [new assistantStreamEvent(), false];
  }
  const [tool, detail] = assistantToolDisplay(name, input);
  if (tool === "" || assistantProtocolTool(tool)) {
    return [new assistantStreamEvent(), false];
  }
  const text = detail !== "" ? `正在调用 ${tool} · ${detail}` : `正在调用 ${tool}`;
  const event = new assistantStreamEvent({
    Kind: "tool",
    Tool: tool,
    Detail: detail,
    Text: text,
    ID: (id || "").trim(),
  });
  if (name === "Agent" || name === "Task") {
    let dispatch = {};
    try {
      dispatch = JSON.parse(Buffer.isBuffer(input) ? input.toString("utf8") : String(input || "{}")) || {};
    } catch (_) {}
    event.Subagent = typeof dispatch.subagent_type === "string" ? dispatch.subagent_type.trim() : "";
    event.Input = truncateRunes(typeof dispatch.prompt === "string" ? dispatch.prompt.trim() : "", 8000);
    event.Model = assistantDispatchModel(dispatch.model || "");
    const resumeStr = typeof dispatch.resume === "string" ? dispatch.resume.trim() : "";
    const m = assistantAgentIDRe.exec("Agent ID: " + resumeStr);
    if (m) {
      event.AgentID = m[1];
    }
  }
  return [event, true];
}

/**
 * 判断模型名是否为 CLI 合成占位名（如 `<synthetic>`）。
 * @param {string} model 模型名。
 * @returns {boolean} 是否为占位名。
 */
function assistantPlaceholderModel(model) {
  return typeof model === "string" && model.startsWith("<") && model.endsWith(">");
}

/**
 * 规范化 Agent 派发指定的子代理模型名，忽略 default/inherit/占位名。
 * @param {string} model 原始模型名。
 * @returns {string} 规范化模型名或空字符串。
 */
function assistantDispatchModel(model) {
  model = (model || "").trim();
  const lower = model.toLowerCase();
  if (lower === "" || lower === "default" || lower === "inherit" || assistantPlaceholderModel(model)) {
    return "";
  }
  return truncateRunes(model, 128);
}

/**
 * 提取 tool_result 的文本内容（兼容纯字符串或 `{text}` 块数组）。
 * @param {*} content tool_result.content 值。
 * @returns {string} 提取后的纯文本。
 */
function assistantResultText(content) {
  if (content === null || content === undefined) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    let text = "";
    for (const block of content) {
      if (block && typeof block.text === "string") {
        text += block.text + "\n";
      }
    }
    return text;
  }
  return "";
}

/**
 * 移除子代理报告末尾附带的 `Agent ID: ...` 记账行。
 * @param {string} text 原始报告文本。
 * @returns {string} 清理后的报告正文。
 */
function assistantAgentReport(text) {
  return String(text || "").replace(assistantAgentTrailerRe, "").trim();
}

/**
 * 提取 DeferExecuteTool / MCP 包装调用中的内层 params JSON。
 * @param {string|Buffer} input 外层原始参数 JSON。
 * @param {object} m 解析后的外层参数对象。
 * @returns {string} 内层参数 JSON 字符串。
 */
function assistantWrappedToolParams(input, m) {
  if (!m || !Object.prototype.hasOwnProperty.call(m, "params")) {
    return Buffer.isBuffer(input) ? input.toString("utf8") : String(input || "");
  }
  if (typeof m.params === "string") {
    return m.params;
  }
  try {
    return JSON.stringify(m.params);
  } catch (_) {
    return Buffer.isBuffer(input) ? input.toString("utf8") : String(input || "");
  }
}

/**
 * 从 ToolSearch 参数的 tool_names / queries 数组中拼接非空检索名。
 * @param {object} m 解析后的参数对象。
 * @returns {string} 逗号分隔的检索词列表。
 */
function assistantToolSearchNames(m) {
  for (const key of ["tool_names", "queries"]) {
    const values = m && Array.isArray(m[key]) ? m[key] : null;
    if (!values) {
      continue;
    }
    const names = [];
    for (const value of values) {
      if (typeof value === "string" && value.trim() !== "") {
        names.push(value.trim());
      }
    }
    if (names.length > 0) {
      return names.join(", ");
    }
  }
  return "";
}

/**
 * 将工具名称与入参格式化为前端活动面板展示的 [工具名, 摘要细节]。
 * @param {string} name 工具名称。
 * @param {string|Buffer} input 工具参数 JSON。
 * @returns {[string, string]} [展示工具名, 展示细节]。
 */
function assistantToolDisplay(name, input) {
  const { clarifyToolDetail } = require("./clarify_session.js"); // 尚未转写的同包文件，保留未来路径
  name = assistantSessionToolName(name);
  let m = {};
  try {
    const parsed = JSON.parse(Buffer.isBuffer(input) ? input.toString("utf8") : String(input || ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      m = parsed;
    }
  } catch (_) {}
  const str = (...keys) => {
    for (const key of keys) {
      if (typeof m[key] === "string" && m[key].trim() !== "") {
        return m[key].trim();
      }
    }
    return "";
  };
  switch (name) {
    case "Agent":
    case "Task":
      return [name, truncateRunes(str("description"), 160)];
    case "workbench_publish_artifact":
      return ["发布产物", str("title")];
    case "DeferExecuteTool":
    case "MCP": {
      const inner = assistantSessionToolName(str("toolName", "tool", "tool_name", "name", "mcp_tool"));
      if (inner === "" || inner === name) {
        return ["", ""];
      }
      return assistantToolDisplay(inner, assistantWrappedToolParams(input, m));
    }
    case "ToolSearch": {
      const detail = str("query", "q", "search", "pattern");
      if (detail !== "") {
        return [name, detail];
      }
      const names = assistantToolSearchNames(m);
      if (names !== "") {
        return [name, truncateRunes(names, 160)];
      }
      break;
    }
  }
  const lower = name.toLowerCase();
  if (lower.includes("command") || lower === "bash" || lower === "shell" || lower === "exec") {
    const command = str("command", "cmd", "script");
    if (command !== "") {
      return [name, truncateRunes(command, 4000)];
    }
    if (m.body !== undefined) {
      return assistantToolDisplay(name, JSON.stringify(m.body));
    }
  }
  const clarifyDetail = clarifyToolDetail(name, input);
  if (clarifyDetail !== "") {
    return [name, clarifyDetail];
  }
  if (m.path && typeof m.path === "object" && typeof m.path.id === "string") {
    return [name, truncateRunes(m.path.id, 300)];
  }
  return [name, ""];
}

module.exports = {
  assistantStreamEvent,
  assistantStreamFilter,
  appendStreamText,
  assistantSessionToolPrefix,
  assistantSessionToolName,
  assistantProtocolTool,
  assistantStreamEvents,
  assistantLineEvents,
  assistantCLINoticeRe,
  assistantCLINoticeText,
  assistantToolStreamEvent,
  assistantAgentIDRe,
  assistantPlaceholderModel,
  assistantDispatchModel,
  assistantResultText,
  assistantAgentTrailerRe,
  assistantAgentReport,
  assistantWrappedToolParams,
  assistantToolSearchNames,
  assistantToolDisplay,
};
