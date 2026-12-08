// assistant_cli_install.js —— 对应 Go 文件：internal/httpapi/assistant_cli_install.go
//
// 文件作用与职责边界：
// 提供对话中按需安装白名单执行器 CLI 的 HTTP 接口与后台任务管理：
// 支持前端触发安装（`installCLI`）与刷新页面后查询安装进度（`cliInstallStatus`），
// 安装任务脱离浏览器请求生命周期在服务端后台继续执行，安装完成后自动替换历史会话中的缺失报错文案。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Mutex`（`cliInstallJobsMu`）在单线程 JS 中直接略去；
// - Go 的 `cliInstallJob.done chan struct{}` 译为 `done` 布尔状态与 `promise` 异步任务；
// - Go 的 `(h *assistantHandlers)` 跨文件方法通过 `attachCLIInstallMethods` 挂载到 `assistantHandlers.prototype`。

"use strict";

const { AgentCLIZCode } = require("../runtime/agent_cli.js");
const { OnDemandInstallable, InstallOnDemandCLI } = require("../runtime/cli_ondemand.js");

const cliInstallTimeout = 10 * 60 * 1000;

/**
 * 单个引擎的按需 CLI 安装后台任务状态（对应 Go `cliInstallJob` 结构体）。
 */
class cliInstallJob {
  /**
   * 创建安装任务对象，按 Go 零值初始化字段。
   *
   * @param {Partial<cliInstallJob>} [init={}] 可选初始字段值。
   * @returns {cliInstallJob} 新的 `cliInstallJob` 实例。
   */
  constructor(init = {}) {
    this.done = init.done ?? false;
    this.err = init.err ?? null;
    this.promise = init.promise ?? null;
  }
}

const cliInstallJobs = {};

/**
 * 处理前端触发按需安装白名单 CLI 的 POST 请求。
 *
 * @param {Object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function installCLI(c) {
  const { decode } = require("./gin_helpers.js"); // 尚未转写
  const [, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录后再安装 CLI" });
    return;
  }
  const body = {};
  if (!decode(c, body)) {
    return;
  }
  this.answerCLIInstall(c, body.engine ?? "", true);
}

/**
 * 查询指定引擎的按需 CLI 安装状态（供页面刷新后恢复按钮状态）。
 *
 * @param {Object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function cliInstallStatus(c) {
  const [, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录后再安装 CLI" });
    return;
  }
  this.answerCLIInstall(c, c.Query("engine"), false);
}

/**
 * 统一处理 CLI 安装启动与状态查询响应。
 *
 * @param {Object} c Gin 请求上下文。
 * @param {string} raw 请求中的引擎 ID。
 * @param {boolean} start 为 `true` 时启动并等待安装完成，为 `false` 时仅查询状态。
 * @returns {void} 无返回值。
 */
function answerCLIInstall(c, raw, start) {
  const engine = assistantInstallEngine(raw);
  if (!OnDemandInstallable(engine) && (start || engine !== AgentCLIZCode)) {
    c.JSON(400, { error: "这个 CLI 不能从对话里安装" });
    return;
  }
  if (!start) {
    const [status, errText] = this.cliInstallState(engine);
    const body = { engine, status };
    if (errText !== "") {
      body.error = errText;
    }
    c.JSON(200, body);
    return;
  }
  const job = this.startCLIInstall(engine);
  if (job.done) {
    if (job.err != null) {
      c.JSON(502, { error: job.err.message });
      return;
    }
    c.JSON(200, { engine, installed: true });
    return;
  }
  if (job.promise) {
    job.promise.then(() => {
      if (c.Request && c.Request.Context && c.Request.Context().aborted) {
        return;
      }
      if (job.err != null) {
        c.JSON(502, { error: job.err.message });
        return;
      }
      c.JSON(200, { engine, installed: true });
    });
  }
}

/**
 * 返回页面重载后应展示的引擎 CLI 安装状态（`installed`/`installing`/`failed`/`missing`）及错误详情。
 *
 * @param {string} engine 规范化引擎 ID。
 * @returns {[string, string]} `[status, errText]` 元组。
 */
function cliInstallState(engine) {
  const { resolveAssistantEngineBin } = require("./assistant_engines.js"); // 尚未转写
  try {
    resolveAssistantEngineBin(engine);
    return ["installed", ""];
  } catch (_err) {
    // 未找到可执行文件，继续检查安装任务表
  }
  const job = cliInstallJobs[engine];
  if (job == null) {
    return ["missing", ""];
  }
  if (job.done) {
    if (job.err != null) {
      return ["failed", job.err.message];
    }
    return ["missing", ""];
  }
  return ["installing", ""];
}

/**
 * 复用进行中的安装任务，或为指定引擎启动新的后台按需安装任务（脱离 HTTP 请求上下文）。
 *
 * @param {string} engine 规范化引擎 ID。
 * @returns {cliInstallJob} 安装任务句柄。
 */
function startCLIInstall(engine) {
  const existing = cliInstallJobs[engine];
  if (existing != null && !existing.done) {
    return existing;
  }
  const job = new cliInstallJob({ done: false });
  cliInstallJobs[engine] = job;
  job.promise = Promise.resolve().then(() => this.runCLIInstall(engine, job));
  return job;
}

/**
 * 在 10 分钟独立超时预算内执行 `InstallOnDemandCLI`，成功后刷新会话失败提示。
 *
 * @param {string} engine 规范化引擎 ID。
 * @param {cliInstallJob} job 安装任务句柄。
 * @returns {void} 无返回值。
 */
function runCLIInstall(engine, job) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("cli install timeout")), cliInstallTimeout);
  try {
    InstallOnDemandCLI(controller.signal, engine);
    this.noteCLIInstalled(engine);
    job.err = null;
  } catch (err) {
    console.log(`assistant CLI install ${engine}: ${err}`);
    job.err = err;
  } finally {
    clearTimeout(timer);
    job.done = true;
  }
}

/**
 * 安装完成后，将数据库中因缺少该 CLI 而记录的历史失败提示替换为“已安装，请重新发送。”。
 *
 * @param {string} engine 规范化引擎 ID。
 * @returns {void} 无返回值。
 */
function noteCLIInstalled(engine) {
  const { assistantCLIMissingError } = require("./assistant_engines.js"); // 尚未转写
  const { assistantGenerationFailedMessage } = require("./assistant_generation.js"); // 尚未转写
  if (this == null || this.repo == null) {
    return;
  }
  const missing = new assistantCLIMissingError({ engine }).Error();
  const notice = assistantCLIInstalledNotice(engine);
  try {
    this.repo.ReplaceInstalledCLIFailure(engine, missing, assistantGenerationFailedMessage, notice);
  } catch (err) {
    console.log(`assistant CLI install notice ${engine}: ${err}`);
  }
}

/**
 * 生成指定引擎安装完成后的中文提示文案。
 *
 * @param {string} engine 引擎 ID。
 * @returns {string} 提示文案。
 */
function assistantCLIInstalledNotice(engine) {
  const { assistantEngineLabel } = require("./assistant_engines.js"); // 尚未转写
  return assistantEngineLabel(engine) + " 已安装，请重新发送。";
}

/**
 * 规范化安装请求中的引擎标识（将 `"claude"` 归并为 `assistantEngineClaude`）。
 *
 * @param {string} id 原始引擎 ID。
 * @returns {string} 规范化引擎 ID。
 */
function assistantInstallEngine(id) {
  const { assistantEngineClaude } = require("./assistant_engines.js"); // 尚未转写
  const trimmed = (id ?? "").trim();
  if (trimmed === "claude" || trimmed === assistantEngineClaude) {
    return assistantEngineClaude;
  }
  return trimmed;
}

/**
 * 将本文件的跨文件方法挂载到 `assistantHandlers.prototype`。
 *
 * @param {Function} HandlersClass `assistantHandlers` 构造函数。
 * @returns {void} 无返回值。
 */
function attachCLIInstallMethods(HandlersClass) {
  HandlersClass.prototype.installCLI = installCLI;
  HandlersClass.prototype.cliInstallStatus = cliInstallStatus;
  HandlersClass.prototype.answerCLIInstall = answerCLIInstall;
  HandlersClass.prototype.cliInstallState = cliInstallState;
  HandlersClass.prototype.startCLIInstall = startCLIInstall;
  HandlersClass.prototype.runCLIInstall = runCLIInstall;
  HandlersClass.prototype.noteCLIInstalled = noteCLIInstalled;
}

module.exports = {
  cliInstallTimeout,
  cliInstallJob,
  cliInstallJobs,
  assistantCLIInstalledNotice,
  assistantInstallEngine,
  attachCLIInstallMethods,
};
