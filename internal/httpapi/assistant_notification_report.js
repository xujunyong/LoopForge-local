"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_notification_report.go
 * 职责边界：通过终端专用的 Agent 工具会话调用 CLI 生成 SOP 整体交付通知报告，
 * 并在提交后对报告标题、摘要与正文执行密钥脱敏。
 */

const path = require("path");
const {
  ErrReportCredentials,
  ErrReportModel,
  ErrReportCLI,
  ErrReportFormat,
} = require("../notification/report.js");
const { AgentToolReport } = require("./agent_tool_session.js");
const { startAgentToolSession } = require("./agent_tool_native.js");
const { redactAssistantSecrets } = require("./assistant_mcp.js");

/**
 * 使用默认整体交付报告系统提示词生成 SOP 通知报告。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} run 运行记录（domain.Run）。
 * @param {string} model 指定模型 ID（可为空）。
 * @param {string} prompt 报告输入提示词。
 * @returns {object} domain.AINotificationContent 对象；失败时抛出对应通知错误。
 */
function generateSOPReport(ctx, run, model, prompt) {
  return this.generateReport(
    ctx,
    run,
    model,
    prompt,
    "你是整体交付报告编写者。只能根据提供的资料总结结果。仅允许调用 submit_notification_report，必须通过该工具提交报告，不能用普通文本代替。"
  );
}

/**
 * 启动仅允许调用终态提交工具的 MCP 会话，驱动 CLI 生成结构化通知报告并做重试与密钥脱敏。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} run 运行记录（domain.Run）。
 * @param {string} model 指定模型 ID。
 * @param {string} prompt 输入提示词。
 * @param {string} system 系统提示词。
 * @returns {object} 脱敏后的 domain.AINotificationContent 对象；失败时抛出对应错误。
 */
function generateReport(ctx, run, model, prompt, system) {
  const { resolveFeatureModel, errFeatureModel } = require("./feature_model.js"); // 尚未转写的同包文件，保留未来路径
  const { ensureAssistantSessionDirs, assistantSessionRoot } = require("./assistant_session.js"); // 尚未转写的同包文件，保留未来路径
  const { assistantExecMode } = require("./assistant_write.js"); // 尚未转写的同包文件，保留未来路径
  const {
    runAssistantCLI,
    assistantCLIRequest,
    nativeTerminalMaxRetries,
    nativeShouldRetryTerminal,
  } = require("./assistant_cli.js"); // 尚未转写的同包文件，保留未来路径

  const [user, ok] = this.repo.User(run.ExecutionContext.ResponsibleUserID);
  if (!ok) {
    throw ErrReportCredentials;
  }
  let resolvedModel;
  try {
    resolvedModel = resolveFeatureModel(user, model);
  } catch (err) {
    if (err === errFeatureModel || (err && typeof err.Is === "function" && err.Is(errFeatureModel))) {
      throw ErrReportModel;
    }
    throw ErrReportCredentials;
  }

  const ac = new AbortController();
  const cancel = () => ac.abort();
  const modelCtx = ac.signal;
  try {
    try {
      ensureAssistantSessionDirs(user.ID);
    } catch (_) {
      throw ErrReportCLI;
    }
    let session;
    let files;
    try {
      [session, files] = startAgentToolSession(
        ctx,
        user,
        run.ExecutionContext.ProjectID,
        AgentToolReport,
        new assistantExecMode(),
        "",
        null,
        cancel,
        path.join(assistantSessionRoot(user.ID), "mcp-reports")
      );
    } catch (_) {
      throw ErrReportCLI;
    }
    try {
      session.RunID = run.ID;
      session.SetTerminalOnly();
      let generate = this.generate;
      if (!generate) {
        generate = (callCtx, input, u) => {
          const [raw] = runAssistantCLI(
            callCtx,
            new assistantCLIRequest({
              Prompt: input,
              Model: resolvedModel,
              UserID: u.ID,
              ReportOnly: true,
              Native: true,
              MCPConfig: files.MCPConfig,
              Settings: files.Settings,
              SystemPrompt: system,
            }),
            u,
            null
          );
          return raw;
        };
      }
      for (let attempt = 0; attempt <= nativeTerminalMaxRetries; attempt++) {
        let input = prompt;
        if (attempt > 0) {
          input = "上一轮没有有效提交报告。请修正参数并调用 submit_notification_report；普通文本不会被接收。\n" + prompt;
        }
        let cliErr = null;
        try {
          generate(modelCtx, input, user);
        } catch (err) {
          cliErr = err;
        }
        const [result, hasFinal] = session.takeFinal();
        if (hasFinal && result && result.Report) {
          const report = { ...result.Report };
          report.Title = redactAssistantSecrets(report.Title, user);
          report.Summary = redactAssistantSecrets(report.Summary, user);
          report.Body = redactAssistantSecrets(report.Body, user);
          return report;
        }
        const ctxErr = ctx && (typeof ctx.Err === "function" ? ctx.Err() : (ctx.aborted ? new Error("context canceled") : null));
        if (ctxErr !== null) {
          throw ctxErr;
        }
        if (cliErr !== null && !nativeShouldRetryTerminal(ctx, cliErr)) {
          throw ErrReportCLI;
        }
      }
      throw ErrReportFormat;
    } finally {
      files.Cleanup();
      session.Close();
    }
  } finally {
    cancel();
  }
}

/**
 * 将通知报告生成方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantNotificationReportMethods(HandlersClass) {
  HandlersClass.prototype.generateSOPReport = generateSOPReport;
  HandlersClass.prototype.generateReport = generateReport;
}

module.exports = {
  attachAssistantNotificationReportMethods,
};
