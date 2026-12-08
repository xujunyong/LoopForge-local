"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_resume_recovery.go
 * 职责边界：处理原生会话续聊失败后的重建恢复判定，包括重建全量提示词、检测阶段是否已有实质进展、
 * 识别供应商拒绝旧日志的错误特征，以及在模式交接成功后忽略旧阶段退出错误。
 */

const { ErrConversationNotStarted } = require("../runtime/conversation_process.js");
const { ErrMaxTurns } = require("../runtime/runner.js");
const { assistantCredentialError, errAssistantCLIMissing } = require("./assistant_engine_cli.js");
const {
  errAssistantExecutionUnavailable,
  classifyAssistantFailure,
  assistantFailureGeneric,
} = require("./assistant_failure.js");
const { errAssistantSessionMissing } = require("./assistant_native_session.js");

/**
 * 匹配供应商拒绝重放原生会话日志的常见错误文本（400/422、must end with a user message 等）。
 */
const assistantResumeRejectedRe =
  /(must end with a user message|request parameters were rejected|invalid_request_error|invalid request|(?:status|status code|http)[ =:]*(?:400|422)\b|\b(?:400|422) bad request)/i;

/**
 * 为新建原生会话重建本轮全量提示词；若本轮已发生模式切换，则追加防重复执行与当前模式说明。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} req 助手对话请求对象（assistantRequest）。
 * @param {string} sourceRoot 会话源目录路径。
 * @param {number} switches 本轮内已发生的模式切换次数。
 * @returns {string} 重建后的提示词文本。
 */
function freshPhasePrompt(req, sourceRoot, switches) {
  let prompt = this.turnPrompt(req, sourceRoot, false);
  if (switches > 0) {
    prompt += "\n本轮之前的阶段已执行过操作。先核对工作区实际文件与状态，避免重复执行。";
    if (req.workspaceMode) {
      prompt +=
        "本轮已经进入工作区模式，你现在就在工作区里：直接用原生文件与命令工具继续，不要再调用 workbench_workspace_open 或 workbench_platform_mode，除非任务确实需要换运行环境或回到平台管理。";
    } else {
      prompt += "本轮已经切回平台模式：直接用平台工具继续，不要为重做上一阶段的操作再切换模式。";
    }
  }
  return prompt;
}

/**
 * 判断流式事件是否表明本阶段已越过日志重放并产生了实质模型输出或工具调用。
 * @param {object} ev 流式事件对象（assistantStreamEvent）。
 * @returns {boolean} 是否已有进展。
 */
function assistantPhaseProgress(ev) {
  switch (ev && (ev.Kind || ev.kind)) {
    case "tool":
    case "toolDone":
    case "toolEnd":
    case "text":
    case "answer":
    case "agentText":
    case "agentModel":
    case "draftStart":
    case "draftDelta":
    case "thinking":
    case "thinkingStart":
      return true;
    default:
      return false;
  }
}

/**
 * 判断原生会话续聊失败是否因旧日志不可用而允许自动重建全新原生会话恢复（排除取消、凭据、限流、缺 CLI 等问题）。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {Error|null} err 原始错误对象。
 * @returns {boolean} 是否可安全重建恢复。
 */
function assistantResumeRecoverable(ctx, err) {
  const { errAssistantCredentialRejected } = require("./assistant_cli.js"); // 尚未转写的同包文件，保留未来路径
  const ctxAborted = Boolean(ctx && (ctx.aborted || (typeof ctx.Err === "function" && ctx.Err() !== null)));
  if (!err || ctxAborted) {
    return false;
  }
  if (err === errAssistantSessionMissing) {
    return true;
  }
  const matches = (target) => err === target || (err.cause && err.cause === target) || (typeof err.Is === "function" && err.Is(target));
  if (
    err.name === "AbortError" ||
    err.name === "TimeoutError" ||
    matches(ErrConversationNotStarted) ||
    matches(errAssistantExecutionUnavailable) ||
    matches(errAssistantCredentialRejected) ||
    matches(errAssistantCLIMissing) ||
    matches(ErrMaxTurns) ||
    err instanceof assistantCredentialError
  ) {
    return false;
  }
  const failure = classifyAssistantFailure(ctx, err);
  if (assistantResumeRejectedRe.test(err.message || "")) {
    return assistantFailureGeneric(failure.Code);
  }
  return failure.Code === "MISSING_RESULT" || failure.Code === "CLI_EXIT_NONZERO";
}

/**
 * 判断某阶段错误是否可因模式交接已成功而被忽略，避免旧阶段无 result 退出覆盖新模式。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object|null} s 工具会话（AgentToolSession）。
 * @param {Error|null} err 阶段错误。
 * @returns {boolean} 是否应忽略该错误并继续交接。
 */
function assistantHandoffOutlivesPhaseError(ctx, s, err) {
  const ctxAborted = Boolean(ctx && (ctx.aborted || (typeof ctx.Err === "function" && ctx.Err() !== null)));
  const notStarted = Boolean(err && (err === ErrConversationNotStarted || err.cause === ErrConversationNotStarted));
  return Boolean(err && s && s.requestedMode() !== "" && !ctxAborted && !notStarted);
}

/**
 * 将重建提示词方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantResumeRecoveryMethods(HandlersClass) {
  HandlersClass.prototype.freshPhasePrompt = freshPhasePrompt;
}

module.exports = {
  assistantResumeRejectedRe,
  assistantPhaseProgress,
  assistantResumeRecoverable,
  assistantHandoffOutlivesPhaseError,
  attachAssistantResumeRecoveryMethods,
};
