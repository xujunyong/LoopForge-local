"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_diagnostics.go
 * 职责边界：实现助手生成轮次的诊断采集器（assistantDiagnosticsCollector）与单次 CLI 尝试句柄
 * （assistantDiagnosticAttempt），负责快照与检查点去重、结构化失败归因、stderr/协议元数据提取、
 * 敏感信息脱敏，以及诊断报告查询/下载 HTTP 处理器。
 */

const crypto = require("crypto");
const {
  AssistantDiagnostics,
  AssistantDiagnosticEvent,
  AssistantDiagnosticTermination,
  AssistantCLIAttempt,
  AssistantFailure,
} = require("../domain/assistant_diagnostics.js");
const { AnalyzeAssistantDiagnostics } = require("../domain/assistant_diagnostic_analysis.js");
const {
  assistantDiagnosticEnvironment,
  attachAssistantDiagnosticEnvironmentMethods,
} = require("./assistant_diagnostic_environment.js");
const {
  diagnosticTextMetadata,
  attachAssistantDiagnosticEvidenceMethods,
} = require("./assistant_diagnostic_evidence.js");

const assistantDiagnosticsKey = Symbol("assistantDiagnosticsKey");

/**
 * 运行中轮次诊断证据强制重写间隔（10 秒），需远小于 45 秒的检查点丢失判定阈值。
 */
const assistantDiagnosticsRewriteInterval = 10 * 1000;

const diagnosticANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const diagnosticPEM = /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g;
const diagnosticBearer = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const diagnosticSecret = /((?:["']?(?:[a-z0-9_-]*(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|password|passwd|client[_-]?secret)|authorization|cookie|set-cookie|token|secret)["']?)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi;
const diagnosticKey = /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+)\b/g;
const diagnosticURL = /https?:\/\/[^\s<>"']+/g;
const diagnosticPath = /(?:\/(?:Users|home|root|tmp|private|var|data|workspace|workspaces|opt|srv)\/|[A-Za-z]:\\)[^\s"'<>;,|]+/g;

/**
 * 助手单轮生成的诊断信息采集器。
 */
class assistantDiagnosticsCollector {
  /**
   * 构造诊断采集器实例。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.report = init.report || new AssistantDiagnostics();
    this.sequence = init.sequence || 0;
    this.timelineSequence = init.timelineSequence || 0;
    this.toolSequence = init.toolSequence || 0;
    this.persisted = init.persisted || "";
    this.persistedAt = init.persistedAt || null;
  }

  /**
   * 生成当前诊断报告的深拷贝快照，并执行统一诊断分析。
   * @param {object} g 当前生成记录（domain.AssistantGeneration）。
   * @returns {AssistantDiagnostics} 分析后的诊断快照。
   */
  snapshot(g) {
    this.report.Status = g.Status;
    this.report.UpdatedAt = new Date();
    if (g.Failure !== null || g.Status === "cancelled" || g.Status === "completed") {
      this.report.Failure = g.Failure;
    }
    const raw = JSON.stringify(this.report);
    const out = new AssistantDiagnostics(JSON.parse(raw));
    AnalyzeAssistantDiagnostics(out);
    return out;
  }

  /**
   * 返回用于运行中检查点的诊断报告，并指示是否需要落盘（证据变更或达到重写间隔）。
   * @param {object} g 当前生成记录（domain.AssistantGeneration）。
   * @returns {[AssistantDiagnostics, boolean]} [诊断快照, 是否需要写入]。
   */
  checkpointSnapshot(g) {
    const report = this.snapshot(g);
    const stable = { ...report, UpdatedAt: null, LastCheckpointAt: null };
    const sum = crypto.createHash("sha256").update(JSON.stringify(stable)).digest("hex");
    const now = new Date();
    if (
      g.Status === "running" &&
      sum === this.persisted &&
      this.persistedAt !== null &&
      now.getTime() - this.persistedAt.getTime() < assistantDiagnosticsRewriteInterval
    ) {
      return [report, false];
    }
    this.persisted = sum;
    this.persistedAt = now;
    return [report, true];
  }

  /**
   * 对生成错误进行结构化归类，必要时回退到最近一条 CLI 结构化错误事件，并写入诊断报告。
   * @param {AbortSignal|object} ctx 上下文或取消信号。
   * @param {Error|null} err 触发失败的错误对象。
   * @param {object} user 当前用户对象（用于脱敏）。
   * @returns {AssistantFailure} 归类后的失败信息。
   */
  fail(ctx, err, user) {
    const {
      classifyAssistantFailure,
      classifyAssistantFailureParts,
      assistantFailureGeneric,
    } = require("./assistant_failure.js"); // 尚未转写的同包文件，保留未来路径
    const { assistantEngineCodeBuddy, assistantEngineLabel } = require("./assistant_engines.js");
    let f = classifyAssistantFailure(ctx, err);
    if (f.Code === "CONVERSATION_STATE_ERROR") {
      f.Message = sanitizeAssistantDiagnostic(f.Message, user, 2048);
    }
    if (!this) {
      return f;
    }
    // 除非错误本身明确指出原因，否则优先采用转译前采集到的结构化供应商错误。
    let specific = false;
    const ctxAborted = Boolean(ctx && (ctx.aborted || (typeof ctx.Err === "function" && ctx.Err() !== null)));
    if (err !== null && !ctxAborted) {
      const [, isSpecific] = classifyAssistantFailureParts(new AssistantFailure({ Code: "GENERATION_FAILED" }), err);
      specific = isSpecific;
    }
    if (!specific && (assistantFailureGeneric(f.Code) || f.Phase === "provider" || f.Phase === "connection")) {
      const [candidate, ok] = this.structuredFailureLocked(ctx);
      if (ok) {
        f = candidate;
      }
    }
    if (f.Code === "AUTHENTICATION_FAILED" && this.report.Attempts.length > 0) {
      const engine = this.report.Attempts[this.report.Attempts.length - 1].Engine;
      if (engine !== assistantEngineCodeBuddy) {
        f.Message = `${assistantEngineLabel(engine)} 请求鉴权失败，请检查个人配置后重试`;
      }
    }
    this.report.Failure = f;
    if (err !== null) {
      this.report.Error = sanitizeAssistantDiagnostic(err.message || String(err), user, 4096);
    }
    this.appendTimelineLocked(
      new AssistantDiagnosticEvent({
        Kind: "generation.failed",
        Source: "platform",
        Code: f.Code,
        Phase: f.Phase,
        Message: this.report.Error,
      })
    );
    return f;
  }

  /**
   * 从倒序的 CLI 尝试与错误事件中识别最具体的结构化失败原因。
   * @param {AbortSignal|object} ctx 上下文或取消信号。
   * @returns {[AssistantFailure, boolean]} [失败对象, 是否识别成功]。
   */
  structuredFailureLocked(ctx) {
    const { classifyAssistantFailure, assistantFailureGeneric } = require("./assistant_failure.js"); // 尚未转写的同包文件，保留未来路径
    for (let i = this.report.Attempts.length - 1; i >= 0; i--) {
      const attempt = this.report.Attempts[i];
      let candidates = [...attempt.Events];
      if (attempt.FirstError !== null) {
        candidates = [attempt.FirstError, ...candidates];
      }
      for (let j = candidates.length - 1; j >= 0; j--) {
        const e = candidates[j];
        if (e.Kind === "provider.metadata" || !(e.StatusCode >= 400 || e.Kind.includes("error") || e.Kind.includes("fail"))) {
          continue;
        }
        let candidate = classifyAssistantFailure(ctx, new Error(`${e.Code} ${e.Message}`));
        if (assistantFailureGeneric(candidate.Code) && e.StatusCode >= 400) {
          candidate = classifyAssistantFailure(ctx, new Error(`http ${e.StatusCode}`));
          if (assistantFailureGeneric(candidate.Code) && e.StatusCode === 404) {
            candidate = classifyAssistantFailure(ctx, new Error("model_not_found"));
          }
        }
        if (!assistantFailureGeneric(candidate.Code)) {
          return [candidate, true];
        }
      }
    }
    return [new AssistantFailure(), false];
  }

  /**
   * 为指定错误消息构造或复用诊断失败对象副本。
   * @param {string} message 展示给用户的错误消息。
   * @returns {AssistantFailure|null} 失败对象副本；采集器为空时返回 null。
   */
  failureForMessage(message) {
    if (!this) {
      return null;
    }
    if (this.report.Failure === null || this.report.Failure.Message !== message) {
      this.report.Failure = new AssistantFailure({
        Code: "GENERATION_FAILED",
        Phase: "orchestration",
        Message: message,
        Suggestion: "下载诊断信息交给管理员排查；重试前请检查已执行的操作。",
      });
    }
    return new AssistantFailure({ ...this.report.Failure });
  }

  /**
   * 返回当前记录的终止原因副本。
   * @returns {AssistantDiagnosticTermination|null} 终止原因副本或 null。
   */
  termination() {
    if (!this || this.report.Termination === null) {
      return null;
    }
    return new AssistantDiagnosticTermination({ ...this.report.Termination });
  }

  /**
   * 返回当前运行中（或最近一次）CLI 尝试的 ID。
   * @returns {string} 尝试 ID；尚无尝试时返回空字符串。
   */
  currentAttemptID() {
    if (!this) {
      return "";
    }
    for (let i = this.report.Attempts.length - 1; i >= 0; i--) {
      if (this.report.Attempts[i].Status === "running") {
        return this.report.Attempts[i].ID;
      }
    }
    if (this.report.Attempts.length > 0) {
      return this.report.Attempts[this.report.Attempts.length - 1].ID;
    }
    return "";
  }

  /**
   * 开启一次新的 CLI 执行尝试，并返回对应的尝试诊断句柄。
   * @param {string} engine CLI 引擎名称。
   * @param {string} model 模型 ID。
   * @param {boolean} resume 是否为续聊恢复。
   * @param {object} user 当前用户对象。
   * @returns {assistantDiagnosticAttempt|null} 尝试诊断句柄。
   */
  begin(engine, model, resume, user) {
    if (!this) {
      return null;
    }
    this.sequence++;
    const id = `${this.report.GenerationID}/${this.sequence}`;
    if (this.report.Attempts.length >= 16) {
      this.report.Attempts = this.report.Attempts.slice(1);
      this.dropLocked("attempts", 1);
    }
    this.report.Attempts.push(
      new AssistantCLIAttempt({
        ID: id,
        Engine: engine,
        Model: sanitizeAssistantDiagnostic(model, user, 200),
        Resume: resume,
        StartedAt: new Date(),
        Phase: "setup",
        Status: "running",
      })
    );
    this.appendTimelineLocked(
      new AssistantDiagnosticEvent({
        Source: "platform",
        Kind: "cli.preparing",
        AttemptID: id,
        Phase: "setup",
      })
    );
    return new assistantDiagnosticAttempt({ d: this, id, user });
  }
}

/**
 * 单次 CLI 执行尝试的诊断更新句柄。
 */
class assistantDiagnosticAttempt {
  /**
   * 构造尝试句柄。
   * @param {object} [init={}] 初始字段（d、id、user）。
   */
  constructor(init = {}) {
    this.d = init.d || null;
    this.id = init.id || "";
    this.user = init.user || {};
  }

  /**
   * 定位本尝试条目并执行修改回调。
   * @param {Function} fn 接收 AssistantCLIAttempt 的回调函数。
   * @returns {void} 无返回值。
   */
  update(fn) {
    if (!this) {
      return;
    }
    for (let i = 0; i < this.d.report.Attempts.length; i++) {
      if (this.d.report.Attempts[i].ID === this.id) {
        fn(this.d.report.Attempts[i]);
        return;
      }
    }
  }

  /**
   * 更新当前尝试所处阶段名称。
   * @param {string} phase 阶段标识。
   * @returns {void} 无返回值。
   */
  phase(phase) {
    this.update((attempt) => {
      attempt.Phase = phase;
    });
  }

  /**
   * 标记当前尝试结束，记录状态、错误信息与时间线事件。
   * @param {Error|null} err 结束错误（成功时为 null）。
   * @returns {void} 无返回值。
   */
  finish(err) {
    this.update((attempt) => {
      const now = new Date();
      attempt.FinishedAt = now;
      attempt.Status = "completed";
      if (err !== null && err !== undefined) {
        attempt.Status = "failed";
        attempt.Error = sanitizeAssistantDiagnostic(err.message || String(err), this.user, 4096);
        if ([...attempt.Error].length > 4096) {
          this.d.report.Truncated = true;
        }
        if (err.name === "AbortError" || err.code === "ABORT_ERR") {
          attempt.Status = "cancelled";
        }
      }
      this.d.appendTimelineLocked(
        new AssistantDiagnosticEvent({
          At: now,
          Source: "platform",
          Kind: "cli." + attempt.Status,
          AttemptID: this.id,
          Phase: attempt.Phase,
          Message: attempt.Error,
        })
      );
    });
  }

  /**
   * 记录子进程退出码（进程 0 退出与生成结果成功是独立概念）。
   * @param {Error|null} err 进程等待错误（正常退出时为 null）。
   * @returns {void} 无返回值。
   */
  exited(err) {
    this.update((attempt) => {
      if (err === null || err === undefined) {
        attempt.ExitCode = 0;
        return;
      }
      if (typeof err.exitCode === "number") {
        attempt.ExitCode = err.exitCode;
      } else if (typeof err.status === "number") {
        attempt.ExitCode = err.status;
      }
    });
  }

  /**
   * 记录一条脱敏后的 stderr 输出行，并提取结构化 ERROR / sampling_error 日志为诊断事件。
   * @param {string} line 原始 stderr 文本行。
   * @returns {void} 无返回值。
   */
  stderr(line) {
    if (!this) {
      return;
    }
    const rawLine = line;
    line = sanitizeAssistantDiagnostic(line, this.user, 1024);
    if (line.trim() === "") {
      return;
    }
    this.update((attempt) => {
      const rawRunes = [...rawLine].length;
      if (rawRunes > 1024) {
        this.d.dropLocked("stderrCharacters", rawRunes - 1024);
      }
      if (attempt.FirstStderr.length < 8) {
        attempt.FirstStderr.push(line);
      }
      attempt.Stderr.push(line);
      if (attempt.Stderr.length > 20) {
        attempt.Stderr = attempt.Stderr.slice(1);
        this.d.dropLocked("stderrLines", 1);
      }
    });
    let entry = null;
    try {
      entry = JSON.parse(rawLine);
    } catch (_) {
      return;
    }
    if (!entry || typeof entry !== "object") {
      return;
    }
    const fields = entry.fields && typeof entry.fields === "object" ? entry.fields : {};
    const samplingError = typeof fields.sampling_error === "string" ? fields.sampling_error : "";
    const fieldMessage = typeof fields.message === "string" ? fields.message : "";
    if (entry.level === "ERROR" || samplingError !== "") {
      // 保留 Codex 良性乱序日志在原始 stderr 中，但不覆盖真实错误事件。
      if (samplingError === "" && entry.target === "codex_core::util" && fieldMessage.includes("without active item")) {
        return;
      }
      let kind = "cli.stderr.error";
      let message = fieldMessage;
      if (samplingError !== "") {
        kind = "cli.stderr.sampling_error";
        message = message !== "" ? message + ": " + samplingError : samplingError;
      }
      const e = new AssistantDiagnosticEvent({
        At: new Date(),
        Kind: kind,
        Message: sanitizeAssistantDiagnostic(message, this.user, 1024),
      });
      diagnosticTextMetadata(e);
      let record = true;
      this.update((attempt) => {
        if (attempt.Events.length > 0) {
          const last = attempt.Events[attempt.Events.length - 1];
          record = last.Message !== e.Message || last.RequestID !== e.RequestID;
        }
      });
      if (record) {
        this.recordEvent(e);
      }
    }
  }

  /**
   * 仅检查 CLI stdout JSON 中的协议元数据容器，不保留模型正文、工具入参/出参或原始 JSON。
   * @param {string} line CLI 标准输出中的单行 JSON 文本。
   * @returns {void} 无返回值。
   */
  protocol(line) {
    if (!this) {
      return;
    }
    if (Buffer.byteLength(line, "utf8") > (256 << 10)) {
      this.update(() => {
        this.d.report.Truncated = true;
      });
      return;
    }
    let raw;
    try {
      raw = JSON.parse(line);
    } catch (_) {
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return;
    }
    this.nativeMetadata(raw);
    const e = new AssistantDiagnosticEvent({ At: new Date() });
    const inspect = (v, depth) => {
      if (depth > 5 || !v || typeof v !== "object") {
        return;
      }
      for (const key of ["type", "method"]) {
        const s = typeof v[key] === "string" ? v[key] : "";
        if (s !== "" && (s.includes("error") || s.includes("failed") || s.includes("retry") || s.includes("warning"))) {
          e.Kind = sanitizeAssistantDiagnostic(s, this.user, 120);
        }
      }
      const fieldPairs = [
        ["requestId", "RequestID"],
        ["request_id", "RequestID"],
        ["traceId", "TraceID"],
        ["trace_id", "TraceID"],
        ["errorCode", "Code"],
        ["providerErrorCode", "Code"],
        ["errorPhase", "Phase"],
      ];
      for (const [key, prop] of fieldPairs) {
        const s = typeof v[key] === "string" ? v[key] : "";
        if (s !== "") {
          e[prop] = sanitizeAssistantDiagnostic(s, this.user, 160);
        }
      }
      if (typeof v.code === "string" && v.code !== "" && e.Code === "") {
        e.Code = sanitizeAssistantDiagnostic(v.code, this.user, 160);
      }
      for (const key of ["statusCode", "status_code", "httpStatusCode"]) {
        if (typeof v[key] === "number" && v[key] >= 100 && v[key] <= 599) {
          e.StatusCode = Math.trunc(v[key]);
        }
      }
      for (const key of ["retryable", "willRetry"]) {
        if (typeof v[key] === "boolean") {
          e.Retryable = v[key];
        }
      }
      for (const key of [
        "payload",
        "params",
        "data",
        "error",
        "attribution",
        "turn",
        "codexErrorInfo",
        "httpConnectionFailed",
        "responseStreamDisconnected",
        "responseStreamConnectionFailed",
      ]) {
        if (v[key] && typeof v[key] === "object" && !Array.isArray(v[key])) {
          if (key === "error") {
            e.Kind = "provider.error";
          }
          inspect(v[key], depth + 1);
        }
      }
      if (e.Kind !== "") {
        for (const key of ["message", "providerErrorMessage", "error"]) {
          const s = typeof v[key] === "string" ? v[key] : "";
          if (s !== "") {
            e.Message = sanitizeAssistantDiagnostic(s, this.user, 1024);
          }
        }
      }
    };
    inspect(raw, 0);
    diagnosticTextMetadata(e);
    if (e.Kind === "" && e.RequestID === "" && e.TraceID === "" && e.StatusCode === 0) {
      return;
    }
    if (e.Kind === "") {
      e.Kind = "provider.metadata";
    }
    this.recordEvent(e);
  }
}

// 挂载拆分布置在 assistant_diagnostic_environment.js 与 assistant_diagnostic_evidence.js 的方法。
attachAssistantDiagnosticEnvironmentMethods(assistantDiagnosticAttempt);
attachAssistantDiagnosticEvidenceMethods(assistantDiagnosticsCollector, assistantDiagnosticAttempt);

/**
 * 为一轮助手生成创建诊断采集器，并写入初始 generation.started 事件。
 * @param {object} g 生成记录（domain.AssistantGeneration）。
 * @returns {assistantDiagnosticsCollector} 诊断采集器实例。
 */
function newAssistantDiagnosticsCollector(g) {
  const environment = assistantDiagnosticEnvironment();
  const d = new assistantDiagnosticsCollector({
    report: new AssistantDiagnostics({
      Version: 2,
      GenerationID: g.ID,
      SessionID: g.SessionID,
      StartedAt: g.StartedAt,
      Status: g.Status,
      Environment: environment,
      Attempts: [],
    }),
  });
  d.appendTimelineLocked(
    new AssistantDiagnosticEvent({
      At: g.StartedAt,
      Source: "platform",
      Kind: "generation.started",
    })
  );
  return d;
}

/**
 * 从上下文对象中提取诊断采集器。
 * @param {object|null} ctx 上下文对象。
 * @returns {assistantDiagnosticsCollector|null} 诊断采集器或 null。
 */
function assistantDiagnosticsFrom(ctx) {
  if (!ctx) {
    return null;
  }
  const value = typeof ctx.Value === "function" ? ctx.Value(assistantDiagnosticsKey) : ctx[assistantDiagnosticsKey];
  return value instanceof assistantDiagnosticsCollector ? value : null;
}

/**
 * 对诊断文本进行全面脱敏：替换用户密钥、Git 凭据、ANSI 转义、私钥块、Bearer/Key、URL 查询参数与本机路径，并按字符数截断。
 * @param {string} text 原始诊断文本。
 * @param {object} user 当前用户对象。
 * @param {number} limit 最大保留字符（rune）数。
 * @returns {string} 脱敏并截断后的文本。
 */
function sanitizeAssistantDiagnostic(text, user, limit) {
  const { truncateRunes } = require("./assistant.js"); // 尚未转写的同包文件，保留未来路径
  const { gitSecretRedactions } = require("./git_secret_redaction.js"); // 尚未转写的同包文件，保留未来路径
  let out = String(text || "");
  const secrets = [
    user && user.CodeBuddyAPIKey,
    user && user.CodexAPIKey,
    user && user.ClaudeCodeAPIKey,
    user && user.GitToken,
    user && user.GongfengRefreshToken,
  ].filter(Boolean);
  if (user && user.AgentCLICredentials) {
    for (const credential of Object.values(user.AgentCLICredentials)) {
      if (credential && credential.APIKey) {
        secrets.push(credential.APIKey);
      }
    }
  }
  secrets.sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    if (secret !== "") {
      out = out.split(secret).join("<redacted>");
    }
  }
  if (gitSecretRedactions && typeof gitSecretRedactions.redact === "function") {
    out = gitSecretRedactions.redact(out, "<redacted>");
  }
  out = out.replace(diagnosticANSI, "");
  out = out.replace(diagnosticPEM, "<redacted private key>");
  out = out.replace(diagnosticBearer, "$1 <redacted>");
  out = out.replace(diagnosticSecret, "$1<redacted>");
  out = out.replace(diagnosticKey, "<redacted>");
  out = out.replace(diagnosticURL, (raw) => {
    try {
      const u = new URL(raw);
      u.username = "";
      u.password = "";
      u.search = "";
      u.hash = "";
      // 会话 MCP 路径可能携带鉴权令牌。
      if (u.pathname.includes("/mcp/")) {
        u.pathname = "/mcp/<redacted>";
      }
      return u.toString();
    } catch (_) {
      return "<redacted URL>";
    }
  });
  out = out.replace(diagnosticPath, "<path>");
  return truncateRunes(out, limit);
}

/**
 * 查询或下载指定生成轮次的诊断报告（需登录且具备会话访问权限）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function generationDiagnostics(c) {
  const { assistantLiveGenerations } = require("./assistant_generations.js"); // 尚未转写的同包文件，保留未来路径
  const [user, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  // 与转录外的附件一致，诊断详情需要项目成员权限。
  let ownerID;
  try {
    [ownerID] = this.conversationScope(c, c.Param("id"), "", "", user.ID);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  const id = c.Param("generationId");
  let [report, found] = this.repo.AssistantDiagnostics(ownerID, c.Param("id"), id);
  if (!found) {
    c.JSON(404, { error: "该轮次没有可用的诊断记录" });
    return;
  }
  if (assistantLiveGenerations && assistantLiveGenerations.has(id)) {
    const l = assistantLiveGenerations.get(id);
    if (l && typeof l.diagnostics === "function") {
      report = l.diagnostics();
    }
  }
  c.Header("Cache-Control", "no-store");
  if (c.Query("download") === "1") {
    const data = Buffer.from(JSON.stringify(report, null, 2), "utf8");
    c.Header("Content-Disposition", `attachment; filename="loopforge-diagnostics-${encodeURIComponent(report.GenerationID)}"`);
    c.Header("X-Content-Type-Options", "nosniff");
    c.Data(200, "application/json; charset=utf-8", data);
    return;
  }
  c.JSON(200, report);
}

/**
 * 将本文件的诊断查询端点方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantDiagnosticsHandlers(HandlersClass) {
  HandlersClass.prototype.generationDiagnostics = generationDiagnostics;
}

module.exports = {
  assistantDiagnosticsKey,
  assistantDiagnosticsRewriteInterval,
  assistantDiagnosticsCollector,
  assistantDiagnosticAttempt,
  newAssistantDiagnosticsCollector,
  assistantDiagnosticsFrom,
  sanitizeAssistantDiagnostic,
  attachAssistantDiagnosticsHandlers,
};
