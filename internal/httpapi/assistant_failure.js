"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_failure.go
 * 职责边界：识别助手 CLI 流式输出中的失败原因，将各类底层错误（超时、取消、轮数超限、
 * 凭据拒绝、额度/限流/上下文超限、工作区绑定冲突等）归类为结构化 AssistantFailure 与 HTTP 状态码。
 */

const { AssistantFailure } = require("../domain/assistant_diagnostics.js");
const {
  ErrConversationWorkspaceBound,
  ErrConversationWorkspaceLost,
} = require("../engine/conversation_workspace.js");
const { ErrMaxTurns } = require("../runtime/runner.js");
const { ConversationStateError } = require("../runtime/conversation_assets.js");
const { OnDemandInstallable } = require("../runtime/cli_ondemand.js");
const {
  assistantCLIMissingError,
  assistantCredentialError,
} = require("./assistant_engine_cli.js");

const errAssistantMissingResult = new Error("CLI did not return a non-empty answer in type=result");
const errAssistantExecutionUnavailable = new Error("conversation execution machine unavailable");
const assistantGenerationFailedMessage = "AI 助手生成失败，请稍后重试";

const assistantModelMissingRe = /\bmodel\s+[`'"]?[^\s`'"]*[`'"]?\s*(?:does not exist|not found|is not available)/i;

/**
 * 判断文本是否为 CLI 触发最大执行轮数上限的错误文案。
 * @param {string} text 待检查文本。
 * @returns {boolean} 是否为轮数超限提示。
 */
function assistantCLIMaxTurns(text) {
  const normalized = (text || "").trim().toLowerCase();
  return normalized.startsWith("max turns (") && normalized.endsWith(") exceeded");
}

/**
 * 从 CLI 单行流式输出中识别失败信号（部分失败以 assistant 文本或 error 事件输出）。
 * @param {string} line CLI 标准输出单行 JSON 文本。
 * @returns {Error|null} 识别出的错误对象；非失败行返回 null。
 */
function assistantCLIStreamFailure(line) {
  let event;
  try {
    event = JSON.parse(line);
  } catch (_) {
    return null;
  }
  if (!event || typeof event !== "object") {
    return null;
  }
  if (event.type === "assistant" && event.message && Array.isArray(event.message.content)) {
    for (const block of event.message.content) {
      if (block && assistantCLIMaxTurns(block.text || "")) {
        return ErrMaxTurns;
      }
    }
  }
  if (event.type === "error") {
    let message = "";
    if (typeof event.error === "string") {
      message = event.error;
    } else if (event.error && typeof event.error === "object" && typeof event.error.message === "string") {
      message = event.error.message;
    }
    if (assistantCLIMaxTurns(message)) {
      return ErrMaxTurns;
    }
    if (message.trim() !== "") {
      return new Error(message);
    }
  }
  return null;
}

/**
 * 将助手生成失败归类并映射为对外 HTTP 状态码与固定中文摘要文案。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {Error|null} err 原始错误对象。
 * @returns {[number, string]} [HTTP 状态码, 错误摘要文案]。
 */
function assistantGenerationFailure(ctx, err) {
  const failure = classifyAssistantFailure(ctx, err);
  let status = 502;
  switch (failure.Code) {
    case "SHARED_SESSION_BUSY":
      status = 409;
      break;
    case "CONVERSATION_STATE_ERROR":
      status = 500;
      break;
    case "EXECUTION_MACHINE_UNAVAILABLE":
    case "WORKSPACE_BOUND_ELSEWHERE":
    case "WORKSPACE_REBOUND":
      status = 503;
      break;
    case "EXECUTION_CANCELLED":
    case "EXECUTION_TIMEOUT":
      status = 504;
      break;
  }
  return [status, failure.Message];
}

/**
 * 将底层错误与上下文状态归类为结构化 AssistantFailure（含错误码、阶段、用户提示与排查建议）。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {Error|null} err 原始错误对象。
 * @returns {AssistantFailure} 结构化失败对象。
 */
function classifyAssistantFailure(ctx, err) {
  const { errAssistantNativeBusy } = require("./assistant_native_session.js");
  const f = new AssistantFailure({
    Code: "GENERATION_FAILED",
    Phase: "execution",
    Message: "AI 助手生成失败，具体原因见诊断信息",
    Suggestion: "下载诊断信息交给管理员排查；重试前请检查已执行的操作。",
  });
  if (!err) {
    return f;
  }
  const ctxErr = ctx && (typeof ctx.Err === "function" ? ctx.Err() : (ctx.aborted ? (ctx.reason || new Error("context canceled")) : null));
  const isTimeout = (e) => Boolean(e && (e.name === "TimeoutError" || e.code === "DEADLINE_EXCEEDED" || /deadline exceeded/i.test(e.message || "")));
  const isCanceled = (e) => Boolean(e && (e.name === "AbortError" || e.code === "ABORT_ERR" || /context canceled/i.test(e.message || "")));

  if (isTimeout(ctxErr) || isTimeout(err)) {
    f.Code = "EXECUTION_TIMEOUT";
    f.Message = "生成已取消或超时，请重试";
    return f;
  }
  if (ctxErr !== null || isCanceled(err)) {
    f.Code = "EXECUTION_CANCELLED";
    f.Message = "生成已取消或超时，请重试";
    return f;
  }
  if (err === ErrMaxTurns || assistantCLIMaxTurns(err.message || "")) {
    f.Code = "EXECUTION_LIMIT";
    f.Message = "AI 助手已达到执行轮数上限，未能完成回答，请重试";
    return f;
  }
  if (err === errAssistantNativeBusy) {
    f.Code = "SHARED_SESSION_BUSY";
    f.Phase = "setup";
    f.Message = errAssistantNativeBusy.message;
    f.Suggestion = "等待正在执行的请求结束后再发送消息。";
    return f;
  }
  if (err instanceof ConversationStateError) {
    f.Code = "CONVERSATION_STATE_ERROR";
    f.Phase = "setup";
    f.Message = err.message;
    f.Suggestion = "请联系管理员检查提示中的会话路径。";
    return f;
  }
  if (err === errAssistantExecutionUnavailable) {
    f.Code = "EXECUTION_MACHINE_UNAVAILABLE";
    f.Phase = "setup";
    f.Message = "会话绑定的执行机器暂不可用，请等待原机器恢复后重试";
    f.Suggestion = "会话已固定在原执行机器上，请确认该 Runner 在线后再重试。";
    return f;
  }
  if (err === ErrConversationWorkspaceBound) {
    f.Code = "WORKSPACE_BOUND_ELSEWHERE";
    f.Phase = "setup";
    f.Message = "工作区仍绑定在其他 LoopForge 实例，请等待该实例恢复后重试";
    f.Suggestion = "请确认持有该工作区的实例仍在线；实例已下线时重试会由当前实例接管。";
    return f;
  }
  if (err === ErrConversationWorkspaceLost) {
    f.Code = "WORKSPACE_REBOUND";
    f.Phase = "setup";
    f.Message = ErrConversationWorkspaceLost.message;
    f.Suggestion = "请重新发送上一条消息。";
    return f;
  }
  if (err instanceof assistantCLIMissingError) {
    f.Code = "CLI_NOT_INSTALLED";
    f.Phase = "setup";
    f.Message = err.message;
    if (OnDemandInstallable(err.engine)) {
      f.Suggestion = "可在对话中安装此执行器，安装后重新发送。";
    }
    return f;
  }
  // 优先对错误主干文本分类，避免 stderr 尾部中的历史警告掩盖真实根因。
  const [classified] = classifyAssistantFailureParts(f, err);
  return classified;
}

/**
 * 判断错误码是否属于泛化失败码（可继续从 stderr 或结构化事件中细化归因）。
 * @param {string} code 失败错误码。
 * @returns {boolean} 是否为泛化失败码。
 */
function assistantFailureGeneric(code) {
  return code === "GENERATION_FAILED" || code === "CLI_EXIT_NONZERO" || code === "MISSING_RESULT";
}

/**
 * 将错误文本按 `; stderr=` 拆分为主干与 stderr 尾部，优先按主干分类，泛化时再回退尾部。
 * @param {AssistantFailure} f 基础失败对象。
 * @param {Error} err 原始错误对象。
 * @returns {[AssistantFailure, boolean]} [归类后的失败对象, 主干文本是否已给出具体归因]。
 */
function classifyAssistantFailureParts(f, err) {
  const raw = (err && err.message) || String(err || "");
  const sep = "; stderr=";
  const idx = raw.indexOf(sep);
  const head = idx >= 0 ? raw.slice(0, idx) : raw;
  const tail = idx >= 0 ? raw.slice(idx + sep.length) : "";
  const c = classifyAssistantFailureText(new AssistantFailure({ ...f }), err, head);
  if (!assistantFailureGeneric(c.Code) || tail === "") {
    return [c, !assistantFailureGeneric(c.Code)];
  }
  const t = classifyAssistantFailureText(new AssistantFailure({ ...f }), err, tail);
  if (!assistantFailureGeneric(t.Code)) {
    return [t, false];
  }
  return [c, false];
}

/**
 * 根据错误文本关键字与错误类型匹配具体失败类别（登录态、额度、限流、鉴权、权限、上下文、网络、进程退出等）。
 * @param {AssistantFailure} f 初始失败对象。
 * @param {Error} err 原始错误对象。
 * @param {string} text 待匹配的错误文本片段。
 * @returns {AssistantFailure} 归类后的失败对象。
 */
function classifyAssistantFailureText(f, err, text) {
  const { errAssistantCredentialRejected } = require("./assistant_cli.js"); // 尚未转写的同包文件，保留未来路径
  const message = (text || "").toLowerCase();
  const has = (...parts) => parts.some((p) => message.includes(p));

  if (has("本机登录态")) {
    f.Code = "RUNNER_LOGIN_REQUIRED";
    f.Phase = "setup";
    f.Message = "执行机器上的 CLI 本机登录态不可用，请检查执行机器上的 CLI 登录";
    f.Suggestion = "请在运行 Runner 的系统账户下检查 CLI 登录，或切换到个人凭证。";
  } else if (has("执行机器需升级至")) {
    f.Code = "EXECUTION_MACHINE_UPDATE_REQUIRED";
    f.Phase = "setup";
    f.Message = "执行机器版本过低，请升级 Runner 后重试";
    f.Suggestion = "请升级执行机器上的 Runner 后重试。";
  } else if (has("insufficient_quota", "quota exceeded", "credit balance", "billing", "额度不足", "余额不足")) {
    f.Code = "QUOTA_EXCEEDED";
    f.Phase = "provider";
    f.Message = "模型服务额度不足，无法继续生成";
    f.Suggestion = "请检查模型服务的余额或额度。";
  } else if (has("rate limit", "rate_limit", "too many requests", "http 429", "status 429", "status code 429", "status=429")) {
    f.Code = "RATE_LIMITED";
    f.Phase = "provider";
    f.Message = "模型服务请求过于频繁（429）";
    f.Suggestion = "请稍后再试，或检查模型服务的限流配置。";
  } else if (
    err === errAssistantCredentialRejected ||
    (err && typeof err.Is === "function" && err.Is(errAssistantCredentialRejected)) ||
    has(
      "unauthorized",
      "invalid api key",
      "invalid_api_key",
      "invalid token",
      "api key expired",
      "invalid credential",
      "http 401",
      "status 401",
      "status code 401",
      "status=401",
      "authentication_error"
    )
  ) {
    f.Code = "AUTHENTICATION_FAILED";
    f.Phase = "provider";
    f.Message = "模型服务凭据无效或已过期，请检查个人配置后重试";
    f.Suggestion = "请检查所用 CLI 的 API Key 和 Base URL。";
    if (err instanceof assistantCredentialError) {
      f.Message = err.message;
    }
    if (err === errAssistantCredentialRejected) {
      f.Message = err.message;
    }
  } else if (has("forbidden", "http 403", "status 403", "status code 403", "status=403")) {
    f.Code = "PERMISSION_DENIED";
    f.Phase = "provider";
    f.Message = "模型服务拒绝访问（403）";
    f.Suggestion = "请检查 API Key 的权限及模型访问范围。";
  } else if (has("context_length", "context window", "maximum context", "prompt is too long", "too many tokens")) {
    f.Code = "CONTEXT_LIMIT_EXCEEDED";
    f.Phase = "provider";
    f.Message = "对话内容超过模型的上下文上限";
    f.Suggestion = "请缩短输入、开启新对话，或使用上下文更大的模型。";
  } else if (
    has("model_not_found", "model not found", "unknown model", "model does not exist") ||
    assistantModelMissingRe.test(text || "")
  ) {
    f.Code = "MODEL_UNAVAILABLE";
    f.Phase = "provider";
    f.Message = "所选模型不存在或当前账号无权使用";
    f.Suggestion = "请检查模型名称和访问权限，或切换模型。";
  } else if (
    has(
      "upstream unavailable",
      "service unavailable",
      "bad gateway",
      "gateway timeout",
      "http 502",
      "http 503",
      "http 504",
      "status 502",
      "status 503",
      "status 504",
      "status code 502",
      "status code 503",
      "status code 504",
      "overloaded",
      "servers are currently busy"
    )
  ) {
    f.Code = "UPSTREAM_UNAVAILABLE";
    f.Phase = "provider";
    f.Message = "模型服务暂时不可用";
    f.Suggestion = "请稍后再试，或切换模型服务。";
  } else if (
    has(
      "connection refused",
      "connection reset",
      "connection closed",
      "network interrupted",
      "network error",
      "network_error",
      "no such host",
      "dial tcp",
      "tls handshake",
      "tls: ",
      "i/o timeout",
      "broken pipe",
      "stream disconnected",
      "econnreset",
      "econnrefused",
      "unexpected eof"
    )
  ) {
    f.Code = "NETWORK_ERROR";
    f.Phase = "connection";
    f.Message = "CLI 与模型服务连接失败或连接中断";
    f.Suggestion = "请检查模型服务地址、网络与代理配置。";
  } else if (err && (err.code === "ENOENT" || err.code === "EACCES" || err.path)) {
    f.Code = "CLI_START_FAILED";
    f.Phase = "setup";
    f.Message = "CLI 启动或初始化失败";
    f.Suggestion = "请管理员检查 CLI 的安装、目录与文件权限。";
  } else if (err === errAssistantMissingResult) {
    f.Code = "MISSING_RESULT";
    f.Phase = "protocol";
    f.Message = "AI 助手生成中断，未返回完整回答，请重试";
  } else if ((err && (typeof err.exitCode === "number" || typeof err.status === "number")) || has("exit status")) {
    f.Code = "CLI_EXIT_NONZERO";
    f.Message = "CLI 异常退出，未完成本轮回复";
  }
  return f;
}

module.exports = {
  errAssistantMissingResult,
  errAssistantExecutionUnavailable,
  assistantGenerationFailedMessage,
  assistantCLIMaxTurns,
  assistantCLIStreamFailure,
  assistantGenerationFailure,
  classifyAssistantFailure,
  assistantFailureGeneric,
  classifyAssistantFailureParts,
  assistantModelMissingRe,
  classifyAssistantFailureText,
};
