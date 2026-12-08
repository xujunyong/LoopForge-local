"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_diagnostic_evidence.go
 * 职责边界：向诊断采集器与单次 CLI 尝试写入结构化证据，包括时间线裁剪、平台终止原因、
 * 进程遥测事件、CLI 版本提取、协议事件与工具调用起止记录。
 */

const {
  AssistantDiagnosticEvent,
  AssistantDiagnosticTermination,
  AssistantDiagnosticProcess,
  AssistantDiagnosticTool,
} = require("../domain/assistant_diagnostics.js");
const { CLIVersionEvent, NormalizeCLIVersion } = require("../runtime/cli_version.js");
const { AgentCLIZCode } = require("../runtime/agent_cli.js");

const diagnosticTimelineLimit = 160;

const diagnosticRequestID = /\b(?:request[ _-]?id|x-request-id)\s*[=:]\s*["']?([A-Za-z0-9_.:/-]{4,160})/i;
const diagnosticTraceID = /\b(?:trace[ _-]?id|x-trace-id)\s*[=:]\s*["']?([A-Za-z0-9_.:/-]{4,160})/i;
const diagnosticHTTPStatus = /\b(?:HTTP(?:\/[0-9.]+)?\s+|status(?:\s+code)?[\s:=]+)([1-5][0-9]{2})\b/i;
const codexDiagnosticVersion = /\b[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?/;

/**
 * 从诊断事件消息文本中提取 RequestID、TraceID 与 HTTP 状态码。
 * @param {AssistantDiagnosticEvent} e 待补充元数据的诊断事件对象。
 * @returns {void} 无返回值。
 */
function diagnosticTextMetadata(e) {
  const reqMatch = diagnosticRequestID.exec(e.Message || "");
  if (e.RequestID === "" && reqMatch && reqMatch.length > 1) {
    e.RequestID = reqMatch[1];
  }
  const traceMatch = diagnosticTraceID.exec(e.Message || "");
  if (e.TraceID === "" && traceMatch && traceMatch.length > 1) {
    e.TraceID = traceMatch[1];
  }
  const statusMatch = diagnosticHTTPStatus.exec(e.Message || "");
  if (e.StatusCode === 0 && statusMatch && statusMatch.length > 1) {
    const parsed = parseInt(statusMatch[1], 10);
    if (!Number.isNaN(parsed)) {
      e.StatusCode = parsed;
    }
  }
}

/**
 * 判断诊断事件是否为无 RequestID 的“Reconnecting...”占位重试事件。
 * @param {AssistantDiagnosticEvent|null} e 诊断事件对象。
 * @returns {boolean} 是否为占位重试事件。
 */
function isPlaceholderRetryEvent(e) {
  if (!e) {
    return false;
  }
  return e.RequestID === "" && (e.Message || "").trim().startsWith("Reconnecting...");
}

/**
 * 仅从失败的工具返回内容中提取可读错误文本，成功输出与普通正文不保留。
 * @param {string|Buffer|*} raw 工具返回的原始 JSON 数据。
 * @returns {string} 截断后的错误文本；无法解析时返回空字符串。
 */
function diagnosticErrorText(raw) {
  const { truncateRunes } = require("./assistant.js"); // 尚未转写的同包文件，保留未来路径
  let rawStr = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw.toString("utf8") : JSON.stringify(raw ?? "");
  if (Buffer.byteLength(rawStr, "utf8") > (256 << 10)) {
    rawStr = Buffer.from(rawStr, "utf8").subarray(0, 256 << 10).toString("utf8");
  }
  try {
    const parsed = JSON.parse(rawStr);
    if (typeof parsed === "string") {
      return truncateRunes(parsed, 2048);
    }
    if (Array.isArray(parsed)) {
      let text = "";
      for (const b of parsed) {
        if (b && b.type === "text" || (b && b.Type === "text")) {
          text += (b.text || b.Text || "") + "\n";
          if (text.length > 8192) {
            break;
          }
        }
      }
      return truncateRunes(text.trim(), 2048);
    }
    if (parsed && typeof parsed === "object") {
      const msg = parsed.message || parsed.Message || "";
      const err = parsed.error || parsed.Error || "";
      return truncateRunes((msg + " " + err).trim(), 2048);
    }
  } catch (_) {
    // 忽略无法解析的 JSON 片段
  }
  return "";
}

/**
 * 将单条原生 CLI 协议事件归类为诊断时间线里程碑，并返回是否需要按次去重。
 * @param {object} raw 解析后的原生 JSON 对象。
 * @returns {[string, boolean]} [里程碑名称, 是否去重]；空名称表示非里程碑事件。
 */
function nativeMilestone(raw) {
  const get = (v, key) => (v && typeof v[key] === "string" ? v[key] : "");
  const result = raw && raw.result && typeof raw.result === "object" ? raw.result : null;
  const eventSub = raw && raw.event && typeof raw.event === "object" ? raw.event : null;
  const method = get(raw, "method");
  const kind = get(raw, "type");
  if ((kind === "system" && get(raw, "subtype") === "init") || get(result, "userAgent") !== "" || get(raw, "event") === "init") {
    return ["cli.initialized", true];
  }
  if (method === "turn/started" || kind === "turn_start") {
    return ["model.turn_started", false];
  }
  if (
    method === "item/agentMessage/delta" ||
    method === "item/reasoning/summaryTextDelta" ||
    method === "item/reasoning/textDelta" ||
    (kind === "stream_event" && get(eventSub, "type") === "content_block_delta") ||
    kind === "model.streaming" ||
    kind === "message_update"
  ) {
    return ["model.first_output_delta", true];
  }
  if (method === "turn/completed") {
    return ["model.turn_finished", false];
  }
  if (kind === "result" || kind === "final" || kind === "agent_end") {
    return ["protocol.result_received", false];
  }
  return ["", false];
}

/**
 * 将诊断证据相关方法挂载到 assistantDiagnosticsCollector 与 assistantDiagnosticAttempt 原型上。
 * @param {Function} CollectorClass assistantDiagnosticsCollector 构造函数。
 * @param {Function} AttemptClass assistantDiagnosticAttempt 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantDiagnosticEvidenceMethods(CollectorClass, AttemptClass) {
  /**
   * 追加一条时间线事件；超出上限时保留前 24 条初始记录与尾部最新记录。
   * @param {AssistantDiagnosticEvent} e 诊断事件对象。
   * @returns {void} 无返回值。
   */
  CollectorClass.prototype.appendTimelineLocked = function appendTimelineLocked(e) {
    this.timelineSequence++;
    e.Sequence = this.timelineSequence;
    if (!e.At) {
      e.At = new Date();
    }
    if (this.report.Timeline.length === diagnosticTimelineLimit) {
      this.report.Timeline = this.report.Timeline.slice(0, 24).concat(this.report.Timeline.slice(25));
      this.dropLocked("timeline", 1);
    }
    this.report.Timeline.push(e);
  };

  /**
   * 标记诊断报告发生截断，并累计各类丢弃数量。
   * @param {string} kind 丢弃类别名。
   * @param {number} n 丢弃条数或字符数。
   * @returns {void} 无返回值。
   */
  CollectorClass.prototype.dropLocked = function dropLocked(kind, n) {
    this.report.Truncated = true;
    if (!this.report.Dropped) {
      this.report.Dropped = {};
    }
    this.report.Dropped[kind] = (this.report.Dropped[kind] || 0) + n;
  };

  /**
   * 记录一条平台侧诊断事件并打印日志。
   * @param {string} kind 事件类型。
   * @param {string} message 事件描述文本。
   * @param {object} user 当前用户对象（用于密钥脱敏）。
   * @returns {void} 无返回值。
   */
  CollectorClass.prototype.platform = function platform(kind, message, user) {
    if (!this) {
      return;
    }
    const { sanitizeAssistantDiagnostic } = require("./assistant_diagnostics.js");
    const { assistantDiagnosticInstance } = require("./assistant_diagnostic_environment.js");
    const e = new AssistantDiagnosticEvent({
      Kind: kind,
      Source: "platform",
      Message: sanitizeAssistantDiagnostic(message, user, 2048),
    });
    this.appendTimelineLocked(e);
    const id = this.report.GenerationID;
    console.log(`assistant diagnostic=${id} instance=${assistantDiagnosticInstance.InstanceID} event=${kind}: ${e.Message}`);
  };

  /**
   * 记录本轮生成的首个明确终止原因（先到先得，避免后续清理覆盖真实根因）。
   * @param {string} code 终止原因错误码。
   * @param {string} message 终止说明。
   * @param {object} user 当前用户对象（用于脱敏）。
   * @returns {void} 无返回值。
   */
  CollectorClass.prototype.terminate = function terminate(code, message, user) {
    if (!this) {
      return;
    }
    const { sanitizeAssistantDiagnostic } = require("./assistant_diagnostics.js");
    const { assistantDiagnosticInstance } = require("./assistant_diagnostic_environment.js");
    const sanitized = sanitizeAssistantDiagnostic(message, user, 2048);
    if (this.report.Termination !== null) {
      return;
    }
    const now = new Date();
    this.report.Termination = new AssistantDiagnosticTermination({
      At: now,
      Code: code,
      Source: "platform",
      Message: sanitized,
    });
    this.appendTimelineLocked(
      new AssistantDiagnosticEvent({
        At: now,
        Source: "platform",
        Kind: "generation.termination",
        Code: code,
        Message: sanitized,
      })
    );
    const id = this.report.GenerationID;
    console.log(`assistant diagnostic=${id} instance=${assistantDiagnosticInstance.InstanceID} termination=${code}: ${sanitized}`);
  };

  /**
   * 记录一次工具调用开始；若同一来源/尝试/ID 已存在则仅补全工具名。
   * @param {string} source 工具来源（如 "cli"、"gateway"）。
   * @param {string} id 工具调用 ID（为空时自动分配 gateway 序号）。
   * @param {string} name 工具名称。
   * @param {string} parent 父级工具调用 ID。
   * @param {string} attemptID 所属 CLI 尝试 ID。
   * @param {object} user 当前用户对象。
   * @returns {string} 脱敏后的工具调用 ID。
   */
  CollectorClass.prototype.toolStart = function toolStart(source, id, name, parent, attemptID, user) {
    if (!this) {
      return "";
    }
    const { sanitizeAssistantDiagnostic } = require("./assistant_diagnostics.js");
    if (id === "") {
      this.toolSequence++;
      id = `gateway/${this.toolSequence}`;
    }
    id = sanitizeAssistantDiagnostic(id, user, 160);
    for (let i = 0; i < this.report.Tools.length; i++) {
      const t = this.report.Tools[i];
      if (t.ID === id && t.Source === source && t.AttemptID === attemptID) {
        if (name !== "") {
          t.Name = sanitizeAssistantDiagnostic(name, user, 120);
        }
        return id;
      }
    }
    if (this.report.Tools.length >= 80) {
      let drop = -1;
      for (let i = 0; i < this.report.Tools.length; i++) {
        if (this.report.Tools[i].Status === "completed") {
          drop = i;
          break;
        }
      }
      if (drop === -1) {
        drop = 0;
      }
      this.report.Tools.splice(drop, 1);
      this.dropLocked("tools", 1);
    }
    const now = new Date();
    const safeName = sanitizeAssistantDiagnostic(name, user, 120);
    this.report.Tools.push(
      new AssistantDiagnosticTool({
        ID: id,
        AttemptID: attemptID,
        Source: source,
        Name: safeName,
        ParentID: sanitizeAssistantDiagnostic(parent, user, 160),
        Status: "running",
        StartedAt: now,
      })
    );
    this.appendTimelineLocked(
      new AssistantDiagnosticEvent({
        At: now,
        Source: source,
        Kind: "tool.started",
        AttemptID: attemptID,
        ToolID: id,
        Tool: safeName,
      })
    );
    return id;
  };

  /**
   * 记录一次工具调用结束及其失败详情或退出码。
   * @param {string} source 工具来源。
   * @param {string} id 工具调用 ID。
   * @param {string} attemptID 所属 CLI 尝试 ID。
   * @param {string} message 失败时的错误信息。
   * @param {boolean} failed 是否失败。
   * @param {number|null} exitCode 子进程退出码（可为 null）。
   * @param {object} user 当前用户对象。
   * @returns {void} 无返回值。
   */
  CollectorClass.prototype.toolEnd = function toolEnd(source, id, attemptID, message, failed, exitCode, user) {
    if (!this) {
      return;
    }
    const { sanitizeAssistantDiagnostic } = require("./assistant_diagnostics.js");
    for (let i = this.report.Tools.length - 1; i >= 0; i--) {
      const t = this.report.Tools[i];
      if (t.ID !== id || t.Source !== source || t.AttemptID !== attemptID || t.FinishedAt !== null) {
        continue;
      }
      const now = new Date();
      t.FinishedAt = now;
      t.ExitCode = exitCode;
      t.Status = "completed";
      const e = new AssistantDiagnosticEvent({
        At: now,
        Source: source,
        Kind: "tool.completed",
        AttemptID: attemptID,
        ToolID: id,
        Tool: t.Name,
      });
      if (failed) {
        t.Status = "failed";
        e.Kind = "tool.failed";
        t.Error = sanitizeAssistantDiagnostic(message, user, 1024);
        if (t.Error === "") {
          t.Error = "工具返回失败标记，未提供错误详情";
        }
        e.Message = t.Error;
        diagnosticTextMetadata(e);
        t.StatusCode = e.StatusCode;
        t.RequestID = e.RequestID;
        t.TraceID = e.TraceID;
      }
      this.appendTimelineLocked(e);
      return;
    }
  };

  /**
   * 消费子进程遥测事件，更新进程状态、PID、耗时统计、标准输出/错误行数与 CLI 版本。
   * @param {object} event domain.TelemetryEvent 遥测事件对象。
   * @returns {void} 无返回值。
   */
  AttemptClass.prototype.process = function processEvent(event) {
    if (!this) {
      return;
    }
    const { sanitizeAssistantDiagnostic } = require("./assistant_diagnostics.js");
    const attrs = event.Attributes || {};
    if (event.Name === CLIVersionEvent) {
      const version = typeof attrs.version === "string" ? attrs.version : "";
      const source = typeof attrs.source === "string" ? attrs.source : "";
      this.recordCLIVersion(version, source);
      return;
    }
    const now = event.Timestamp ? event.Timestamp : new Date();
    this.update((attempt) => {
      if (!attempt.Process) {
        attempt.Process = new AssistantDiagnosticProcess({ State: "not_started" });
      }
      const p = attempt.Process;
      switch (event.Name) {
        case "process.started":
          p.PID = typeof attrs.pid === "number" ? attrs.pid : 0;
          p.State = "running";
          p.StartedAt = now;
          break;
        case "process.start_failed":
          p.State = "start_failed";
          p.FinishedAt = now;
          break;
        case "process.finished":
          if (p.State !== "start_failed") {
            p.State = "exited";
          }
          p.FinishedAt = now;
          p.Signal = typeof attrs.signal === "string" ? attrs.signal : "";
          p.UserCPUMs = typeof attrs.userCpuMs === "number" ? attrs.userCpuMs : 0;
          p.SystemCPUMs = typeof attrs.systemCpuMs === "number" ? attrs.systemCpuMs : 0;
          if (typeof attrs.exitCode === "number") {
            attempt.ExitCode = attrs.exitCode;
          }
          if (attrs.outputIncomplete === true) {
            this.d.dropLocked("processOutputIncomplete", 1);
          }
          break;
        case "process.stdout":
          p.StdoutLines++;
          if (p.FirstStdoutAt === null) {
            p.FirstStdoutAt = now;
          }
          p.LastStdoutAt = now;
          break;
        case "process.stderr":
          p.StderrLines++;
          if (p.FirstStderrAt === null) {
            p.FirstStderrAt = now;
          }
          p.LastStderrAt = now;
          break;
      }
      if (event.Name !== "process.stdout" && event.Name !== "process.stderr") {
        // process.started.Message 包含命令行参数，刻意丢弃。
        const e = new AssistantDiagnosticEvent({
          At: now,
          Source: "process",
          Kind: event.Name,
          AttemptID: this.id,
        });
        if (event.Name === "process.start_failed") {
          e.Message = sanitizeAssistantDiagnostic(event.Message, this.user, 1024);
        }
        if (event.Name === "process.finished" && p.Signal !== "") {
          e.Message = "signal: " + p.Signal;
        }
        this.d.appendTimelineLocked(e);
      }
    });
  };

  /**
   * 记录规范化后的 CLI 版本及其来源。
   * @param {string} version 原始版本号字符串。
   * @param {string} source 版本来源标识。
   * @returns {void} 无返回值。
   */
  AttemptClass.prototype.recordCLIVersion = function recordCLIVersion(version, source) {
    version = NormalizeCLIVersion(version);
    if (version === "") {
      return;
    }
    if (source === "managed_inventory" || source === "package_metadata" || source === "version_probe") {
      this.update((attempt) => {
        if (attempt.CLIVersion === "") {
          attempt.CLIVersion = version;
          attempt.VersionSource = source;
        }
        if (source === "managed_inventory" && attempt.BinarySource !== "explicit_override") {
          attempt.BinarySource = source;
        }
      });
    }
  };

  /**
   * 将一条 CLI 协议诊断事件写入尝试记录与全局时间线，并维护首个错误事件。
   * @param {AssistantDiagnosticEvent} e 诊断事件对象。
   * @returns {void} 无返回值。
   */
  AttemptClass.prototype.recordEvent = function recordEvent(e) {
    e.Source = "cli";
    e.AttemptID = this.id;
    diagnosticTextMetadata(e);
    this.update((attempt) => {
      const isErr = e.Kind.includes("error") || e.Kind.includes("fail") || e.StatusCode >= 400;
      if (isErr && (attempt.FirstError === null || (isPlaceholderRetryEvent(attempt.FirstError) && !isPlaceholderRetryEvent(e)))) {
        attempt.FirstError = new AssistantDiagnosticEvent({ ...e });
      }
      if (attempt.Events.length === 40) {
        attempt.Events = attempt.Events.slice(0, 8).concat(attempt.Events.slice(9));
        this.d.dropLocked("protocolEvents", 1);
      }
      attempt.Events.push(e);
      this.d.appendTimelineLocked(e);
    });
  };

  /**
   * 解析 stream-json 行中的 tool_use / tool_result 块，追踪 CLI 内部工具调用状态。
   * @param {string} line CLI 标准输出中的单行 JSON 文本。
   * @returns {void} 无返回值。
   */
  AttemptClass.prototype.tools = function tools(line) {
    if (!this || Buffer.byteLength(line, "utf8") > (256 << 10)) {
      return;
    }
    let event;
    try {
      event = JSON.parse(line);
    } catch (_) {
      return;
    }
    if (!event || typeof event !== "object") {
      return;
    }
    const parent = event.parent_tool_use_id || "";
    if (
      event.type === "stream_event" &&
      event.event &&
      event.event.type === "content_block_start" &&
      event.event.content_block &&
      event.event.content_block.type === "tool_use"
    ) {
      const b = event.event.content_block;
      this.d.toolStart("cli", b.id || "", b.name || "", parent, this.id, this.user);
    }
    const content = (event.message && Array.isArray(event.message.content)) ? event.message.content : [];
    for (const b of content) {
      if (event.type === "assistant" && b.type === "tool_use" && b.id) {
        this.d.toolStart("cli", b.id, b.name || "", parent, this.id, this.user);
      }
      if (event.type === "user" && b.type === "tool_result" && b.tool_use_id) {
        let message = "";
        if (b.is_error) {
          message = diagnosticErrorText(b.content);
        }
        this.d.toolEnd("cli", b.tool_use_id, this.id, message, Boolean(b.is_error), null, this.user);
      }
    }
  };

  /**
   * 从原生 CLI 协议对象中提取版本号、原生会话/轮次 ID、里程碑以及 Codex item 工具调用状态。
   * @param {object} raw 解析后的原生 JSON 对象。
   * @returns {void} 无返回值。
   */
  AttemptClass.prototype.nativeMetadata = function nativeMetadata(raw) {
    const { sanitizeAssistantDiagnostic } = require("./assistant_diagnostics.js");
    const get = (v, key) => (v && typeof v[key] === "string" ? v[key] : "");
    const params = raw && raw.params && typeof raw.params === "object" ? raw.params : null;
    const result = raw && raw.result && typeof raw.result === "object" ? raw.result : null;
    let version = "";
    for (const key of ["claude_code_version", "codebuddy_version", "cliVersion"]) {
      const value = NormalizeCLIVersion(get(raw, key));
      if (value !== "") {
        version = value;
      }
    }
    // Codex initialize 返回 userAgent，仅提取版本号，不保留宿主信息。
    const agent = get(result, "userAgent");
    if (agent.includes("codex")) {
      const m = codexDiagnosticVersion.exec(agent);
      const value = NormalizeCLIVersion(m ? m[0] : "");
      if (value !== "") {
        version = value;
      }
    }
    const method = get(raw, "method");
    const [milestone, dedupe] = nativeMilestone(raw);
    this.update((attempt) => {
      if (version !== "") {
        attempt.CLIVersion = version;
        attempt.VersionSource = "native_handshake";
      } else if (attempt.Engine === AgentCLIZCode && get(raw, "type") === "session.updated") {
        // ZCode 在请求元数据中携带版本号，仅提取版本号，不保留请求头。
        const payload = raw.payload && typeof raw.payload === "object" ? raw.payload : null;
        const headers = payload && payload.requestHeaders && typeof payload.requestHeaders === "object" ? payload.requestHeaders : null;
        const value = NormalizeCLIVersion(get(headers, "x-zcode-app-version"));
        if (value !== "") {
          attempt.CLIVersion = value;
          attempt.VersionSource = "native_protocol";
        }
      }
      for (const key of ["session_id", "sessionId", "sessionID", "conversation_id"]) {
        const id = get(raw, key);
        if (id !== "") {
          attempt.NativeSessionID = sanitizeAssistantDiagnostic(id, this.user, 160);
        }
      }
      const paramThreadID = get(params, "threadId");
      if (paramThreadID !== "") {
        attempt.NativeSessionID = sanitizeAssistantDiagnostic(paramThreadID, this.user, 160);
      }
      if (result && result.thread && typeof result.thread === "object" && get(result.thread, "id") !== "") {
        attempt.NativeSessionID = sanitizeAssistantDiagnostic(get(result.thread, "id"), this.user, 160);
      }
      if (params && params.turn && typeof params.turn === "object" && get(params.turn, "id") !== "") {
        attempt.NativeTurnID = sanitizeAssistantDiagnostic(get(params.turn, "id"), this.user, 160);
      }
      if (milestone !== "") {
        if (dedupe) {
          for (const existing of this.d.report.Timeline) {
            if (existing.AttemptID === this.id && existing.Kind === milestone) {
              return;
            }
          }
        }
        this.d.appendTimelineLocked(
          new AssistantDiagnosticEvent({
            Source: "cli",
            Kind: milestone,
            AttemptID: this.id,
          })
        );
      }
    });
    if (method !== "item/started" && method !== "item/completed") {
      return;
    }
    const item = params && params.item && typeof params.item === "object" ? params.item : null;
    const id = get(item, "id");
    let name = "";
    switch (get(item, "type")) {
      case "mcpToolCall":
        name = "mcp__" + get(item, "server") + "__" + get(item, "tool");
        break;
      case "commandExecution":
        name = "Bash";
        break;
      case "webSearch":
        name = "WebSearch";
        break;
    }
    if (id === "" || name === "") {
      return;
    }
    this.d.toolStart("cli", id, name, "", this.id, this.user);
    if (method === "item/completed") {
      let exitCode = null;
      if (item && typeof item.exitCode === "number") {
        exitCode = Math.trunc(item.exitCode);
      }
      const status = get(item, "status");
      const failed = status === "failed" || status === "declined" || (item && item.error != null) || (exitCode !== null && exitCode !== 0);
      let message = "";
      if (failed) {
        message = diagnosticErrorText(JSON.stringify(item ? item.error : null));
        if (message === "" && exitCode !== null) {
          message = `工具进程退出码 ${exitCode}`;
        }
      }
      this.d.toolEnd("cli", id, this.id, message, failed, exitCode, this.user);
    }
  };
}

module.exports = {
  diagnosticTimelineLimit,
  diagnosticRequestID,
  diagnosticTraceID,
  diagnosticHTTPStatus,
  codexDiagnosticVersion,
  diagnosticTextMetadata,
  isPlaceholderRetryEvent,
  diagnosticErrorText,
  nativeMilestone,
  attachAssistantDiagnosticEvidenceMethods,
};
