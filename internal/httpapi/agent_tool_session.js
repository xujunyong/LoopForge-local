// agent_tool_session.js —— 对应 Go 文件：internal/httpapi/agent_tool_session.go
//
// 文件作用与职责边界：
// 定义单轮模型调用的进程内 MCP 网关会话（`AgentToolSession`）与全局会话注册表（`agentToolSessions`）：
// 管理 CSPRNG 随机令牌签发、TTL 过期清理与上下文联动注销、终态结果一次性提交（`commitFinal`/`takeFinal`）、
// 回复截图与附件收集、子代理派发跟踪、以及受控的原生外部写入异步审查缓存（`nativeReview`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Mutex`/`sync.RWMutex`/`atomic.Bool`/`sync.Once` 在单线程 JS 中直接以普通布尔值与单次标志替代；
// - Go 的 `Final chan AgentTerminalResult` 译为单槽结果字段 `_finalResult`/`_hasFinal`；
// - 同包跨文件方法（`agent_tool_call_cancel.js`）在此统一装配到 `AgentToolSession.prototype`。

"use strict";

const crypto = require("node:crypto");

const { attachAgentToolCallCancelMethods } = require("./agent_tool_call_cancel.js");

const AgentToolClarify = "clarify";
const AgentToolAssistant = "assistant";
const AgentToolScheduled = "scheduled";
const AgentToolReport = "report";

const agentToolSessionTokenBytes = 32;
const agentToolSessionDefaultTTL = 5 * 60 * 1000;
const agentToolJanitorInterval = 30 * 1000;

const AgentTerminalClarification = "clarification";
const AgentTerminalAssistant = "assistant";
const AgentTerminalReport = "report";

const agentReplyScreenshotLimit = 4;
const agentReplyFileLimit = 4;

/**
 * 终态提交结果容器（对应 Go `AgentTerminalResult` 结构体）。
 */
class AgentTerminalResult {
  /**
   * 创建终态结果对象，按 Go 零值初始化字段。
   *
   * @param {Partial<AgentTerminalResult>} [init={}] 可选初始字段值。
   * @returns {AgentTerminalResult} 新的 `AgentTerminalResult` 实例。
   */
  constructor(init = {}) {
    this.Kind = init.Kind ?? "";
    this.Clarification = init.Clarification ?? null;
    this.Assistant = init.Assistant ?? null;
    this.Report = init.Report ?? null;
  }
}

/**
 * 本轮模型产出的回复附件或浏览器截图（对应 Go `agentReplyFile` 结构体）。
 */
class agentReplyFile {
  /**
   * 创建回复附件对象，按 Go 零值初始化字段。
   *
   * @param {Partial<agentReplyFile>} [init={}] 可选初始字段值。
   * @returns {agentReplyFile} 新的 `agentReplyFile` 实例。
   */
  constructor(init = {}) {
    this.Name = init.Name ?? "";
    this.MimeType = init.MimeType ?? "";
    this.Data = init.Data ?? Buffer.alloc(0);
    this.Screenshot = init.Screenshot ?? false;
  }
}

/**
 * 单个原生外部写入审批审查的异步结果缓存（对应 Go `agentNativeReview` 结构体）。
 */
class agentNativeReview {
  /**
   * 创建原生审批审查缓存项，按 Go 零值初始化字段。
   *
   * @param {Partial<agentNativeReview>} [init={}] 可选初始字段值。
   * @returns {agentNativeReview} 新的 `agentNativeReview` 实例。
   */
  constructor(init = {}) {
    this.digest = init.digest ?? "";
    this.done = init.done ?? false;
    this.result = init.result ?? null;
  }
}

/**
 * 单轮模型调用的进程内 MCP 网关会话（对应 Go `AgentToolSession` 结构体）。
 */
class AgentToolSession {
  /**
   * 创建工具会话对象，按 Go 零值初始化字段。
   *
   * @param {Partial<AgentToolSession>} [init={}] 可选初始字段值。
   * @returns {AgentToolSession} 新的 `AgentToolSession` 实例。
   */
  constructor(init = {}) {
    this.pendingMode = init.pendingMode ?? "";
    this.modeAction = init.modeAction ?? null;
    this.SelectedMCPIDs = init.SelectedMCPIDs ?? {};
    this.ExecutionRunnerID = init.ExecutionRunnerID ?? "";
    this.runnerLogin = init.runnerLogin ?? false;
    this.transient = init.transient ?? false;
    this.RuntimeMode = init.RuntimeMode ?? "";
    this.Notify = init.Notify ?? null;
    this.Token = init.Token ?? "";
    this.UserID = init.UserID ?? 0;
    this.ProjectID = init.ProjectID ?? "";
    this.Mode = init.Mode ?? "";
    this.IssueID = init.IssueID ?? "";
    this.WorkspaceToken = init.WorkspaceToken ?? "";
    this.RunID = init.RunID ?? "";
    this.ChatSessionID = init.ChatSessionID ?? "";
    this.ChatOwnerID = init.ChatOwnerID ?? 0;
    this.turnMessages = init.turnMessages ?? [];
    this.SandboxProfileID = init.SandboxProfileID ?? "";
    this.workspaceRunID = init.workspaceRunID ?? "";
    this.workspaceTurn = init.workspaceTurn ?? null;
    this.SpaceID = init.SpaceID ?? "";
    this.Surface = init.Surface ?? "";
    this.DesignerCanvas = init.DesignerCanvas ?? null;
    this.ControlScope = init.ControlScope ?? null;
    this.ExpiresAt = init.ExpiresAt ?? null;
    this.MCPServers = init.MCPServers ?? [];
    this.User = init.User ?? null;
    this.AttachmentIDs = init.AttachmentIDs ?? {};
    this.AttachmentOwners = init.AttachmentOwners ?? {};
    this.ExecMode = init.ExecMode ?? null;
    this.approvalReviewer = init.approvalReviewer ?? null;

    this.clarifyRepos = init.clarifyRepos ?? {};
    this.catalog = init.catalog ?? [];
    this.terminalOnly = init.terminalOnly ?? false;
    this.runIDs = init.runIDs ?? [];
    this.assets = init.assets ?? [];
    this.replyFiles = init.replyFiles ?? [];
    this.screenshotSeq = init.screenshotSeq ?? 0;
    this.dispatches = init.dispatches ?? {};
    this.nativeReviews = init.nativeReviews ?? {};
    this.toolCalls = init.toolCalls ?? {};
    this.gitHosts = init.gitHosts ?? {};
    this.gitScrubbed = init.gitScrubbed ?? [];
    this.nativePhaseClosed = init.nativePhaseClosed ?? false;
    this.closed = init.closed ?? false;
    this.committed = init.committed ?? false;
    this.ctx = init.ctx ?? null;
    this.stopContext = init.stopContext ?? null;
    this.CancelModel = init.CancelModel ?? null;

    this._finalResult = null;
    this._hasFinal = false;
  }

  /**
   * 首次轮询时异步启动针对某次原生外部写入的 AI 审查，后续轮询复用同一审查条目；
   * 返回 `[result, done, ok]`，其中 `ok=false` 表示同一审批 ID 被复用于不同入参摘要。
   *
   * @param {AbortSignal | null} _ctx 轮询请求信号。
   * @param {number} _wait 单次等待毫秒数。
   * @param {string} id 审批 ID。
   * @param {string} digest 请求入参摘要。
   * @param {function(AbortSignal): Object} review 实际执行审查的回调函数。
   * @returns {[Object, boolean, boolean]} `[result, done, ok]` 元组。
   */
  nativeReview(_ctx, _wait, id, digest, review) {
    const { assistantApprovalReview } = require("./assistant_approval_review.js");
    let item = this.nativeReviews[id];
    const found = item != null;
    if (!found) {
      if (this.nativeReviews == null) {
        this.nativeReviews = {};
      }
      item = new agentNativeReview({ digest, done: false });
      this.nativeReviews[id] = item;
    }
    if (item.digest !== digest) {
      return [new assistantApprovalReview(), false, false];
    }
    if (!found) {
      Promise.resolve().then(() => {
        item.result = review(this.ctx);
        item.done = true;
      });
    }
    if (item.done) {
      return [item.result, true, true];
    }
    return [new assistantApprovalReview(), false, true];
  }

  /**
   * 保留本轮最新最多 4 张浏览器截图，内容与已有截图完全相同时跳过。
   *
   * @param {string} mimeType 图片 MIME 类型。
   * @param {Buffer} data 图片二进制数据。
   * @returns {void} 无返回值。
   */
  addReplyScreenshot(mimeType, data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? "");
    let count = 0;
    for (const f of this.replyFiles) {
      if (!f.Screenshot) {
        continue;
      }
      if (Buffer.isBuffer(f.Data) && f.Data.equals(buf)) {
        return;
      }
      count++;
    }
    if (count >= agentReplyScreenshotLimit) {
      const idx = this.replyFiles.findIndex((f) => f.Screenshot);
      if (idx >= 0) {
        this.replyFiles.splice(idx, 1);
      }
    }
    this.screenshotSeq++;
    const ext = { "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp" }[mimeType] ?? ".jpg";
    this.replyFiles.push(
      new agentReplyFile({
        Name: `browser-screenshot-${this.screenshotSeq}${ext}`,
        MimeType: mimeType,
        Data: buf,
        Screenshot: true,
      })
    );
  }

  /**
   * 附加一个文件到本轮回复（受每轮 4 个文件上限约束，同名文件覆盖更新）。
   *
   * @param {string} name 文件名。
   * @param {string} mimeType MIME 类型。
   * @param {Buffer} data 文件字节数据。
   * @returns {void} 无返回值；超出数量上限时抛出错误。
   */
  attachReplyFile(name, mimeType, data) {
    this.addReplyFile(name, mimeType, data, true);
  }

  /**
   * 向回复文件列表写入单个文件；`limited` 为真时执行每轮最多 4 个文件限制。
   *
   * @param {string} name 文件名。
   * @param {string} mimeType MIME 类型。
   * @param {Buffer} data 文件字节数据。
   * @param {boolean} limited 是否应用每轮数量上限。
   * @returns {void} 无返回值；超出限制时抛出错误。
   */
  addReplyFile(name, mimeType, data, limited) {
    let files = 0;
    for (let i = 0; i < this.replyFiles.length; i++) {
      const f = this.replyFiles[i];
      if (f.Screenshot) {
        continue;
      }
      if (f.Name === name) {
        this.replyFiles[i] = new agentReplyFile({ Name: name, MimeType: mimeType, Data: data });
        return;
      }
      files++;
    }
    if (limited && files >= agentReplyFileLimit) {
      throw new Error(`每轮最多附 ${agentReplyFileLimit} 个文件`);
    }
    this.replyFiles.push(new agentReplyFile({ Name: name, MimeType: mimeType, Data: data }));
  }

  /**
   * 取出并清空本轮收集的全部回复截图与附件。
   *
   * @returns {agentReplyFile[]} 附件数组。
   */
  takeReplyFiles() {
    const out = this.replyFiles;
    this.replyFiles = [];
    return out;
  }

  /**
   * 切换会话为仅暴露终态提交工具（清空查询目录与外部 MCP 列表），供补交重试轮使用。
   *
   * @returns {void} 无返回值。
   */
  SetTerminalOnly() {
    this.terminalOnly = true;
    this.catalog = [];
    this.MCPServers = [];
  }

  /**
   * 判断会话是否已因上下文取消或超过 `ExpiresAt` 而过期。
   *
   * @param {Date} now 当前时间。
   * @returns {boolean} 是否已过期。
   */
  expired(now) {
    if (this.ctx != null && this.ctx.aborted) {
      return true;
    }
    if (this.ExpiresAt != null) {
      const exp = new Date(this.ExpiresAt);
      if (!Number.isNaN(exp.getTime()) && exp.getTime() > 0 && exp.getTime() <= now.getTime()) {
        return true;
      }
    }
    return false;
  }

  /**
   * 标记会话关闭、解绑上下文监听并触发 `CancelModel` 停止底层模型进程。
   *
   * @returns {void} 无返回值。
   */
  shutdown() {
    const closing = !this.closed;
    this.closed = true;
    if (typeof this.stopContext === "function") {
      this.stopContext();
      this.stopContext = null;
    }
    if (closing && typeof this.CancelModel === "function") {
      this.CancelModel();
    }
  }

  /**
   * 从全局会话注册表注销当前会话并关闭模型进程。
   *
   * @returns {void} 无返回值。
   */
  Close() {
    agentToolSessions.delete(this.Token);
  }

  /**
   * 判断本轮是否已成功提交终态结果。
   *
   * @returns {boolean} 是否已提交终态。
   */
  finished() {
    return Boolean(this.committed);
  }

  /**
   * 一次性提交本轮终态结果并取消模型进程；会话过期或已提交时抛出错误。
   *
   * @param {AgentTerminalResult} result 终态结果对象。
   * @returns {void} 无返回值。
   */
  commitFinal(result) {
    const { errAgentToolInvalidSession, errAgentToolTerminalCommitted } = require("./agent_tool_catalog.js");
    if (this.expired(new Date())) {
      throw errAgentToolInvalidSession;
    }
    if (this.closed) {
      throw errAgentToolTerminalCommitted;
    }
    this.closed = true;
    if (!this._hasFinal) {
      this._finalResult = result;
      this._hasFinal = true;
    }
    this.committed = true;
    if (typeof this.CancelModel === "function") {
      this.CancelModel();
    }
    logAgentToolEvent("terminal", "mode=" + this.Mode, "kind=" + result.Kind, "ok=1");
  }

  /**
   * 取出已提交的终态结果（若尚未提交则返回 `false`）。
   *
   * @returns {[AgentTerminalResult, boolean]} `[result, ok]` 元组。
   */
  takeFinal() {
    if (!this._hasFinal) {
      return [new AgentTerminalResult(), false];
    }
    const result = this._finalResult;
    this._finalResult = null;
    this._hasFinal = false;
    return [result, true];
  }

  /**
   * 返回当前是否处于仅终态工具模式。
   *
   * @returns {boolean} 是否仅允许终态工具。
   */
  terminalToolsOnly() {
    return Boolean(this.terminalOnly);
  }

  /**
   * 跟踪主机器人发起的 `Agent`/`Task` 子代理调用生命周期；子代理成功结束时返回其 `Subagent` 类型名。
   *
   * @param {Object} event 流式活动事件（`assistantStreamEvent`）。
   * @returns {string} 刚成功完成的子代理类型名或空字符串。
   */
  trackDispatch(event) {
    if (!event || !event.ID || event.Parent !== "") {
      return "";
    }
    if (event.Kind === "tool" && (event.Tool === "Agent" || event.Tool === "Task")) {
      if (this.dispatches == null) {
        this.dispatches = {};
      }
      if (event.Subagent !== "" || !this.dispatches[event.ID]) {
        this.dispatches[event.ID] = event.Subagent ?? "";
      }
    } else if (event.Kind === "toolDone") {
      const has = Object.prototype.hasOwnProperty.call(this.dispatches, event.ID);
      const subagent = this.dispatches[event.ID] ?? "";
      delete this.dispatches[event.ID];
      if (has && !event.Failed) {
        return subagent;
      }
    }
    return "";
  }

  /**
   * 判断本轮是否仍有子代理正在运行。
   *
   * @returns {boolean} 是否有进行中的子代理派发。
   */
  dispatchRunning() {
    return Object.keys(this.dispatches ?? {}).length > 0;
  }

  /**
   * 从会话上下文提取诊断收集器。
   *
   * @returns {Object | null} `assistantDiagnosticsCollector` 实例或 `null`。
   */
  diagnostics() {
    if (this.ctx == null) {
      return null;
    }
    const { assistantDiagnosticsFrom } = require("./assistant_diagnostics.js"); // 尚未转写
    return assistantDiagnosticsFrom(this.ctx);
  }

  /**
   * 判断当前轮次是否为 SOP 设计器画布编辑模式。
   *
   * @returns {boolean} 是否为 SOP 设计器模式。
   */
  sopDesigner() {
    const { assistantSurfaceSOPDesigner } = require("./assistant_sop_designer.js"); // 尚未转写
    return this.Surface === assistantSurfaceSOPDesigner;
  }
}

attachAgentToolCallCancelMethods(AgentToolSession);

/**
 * 进程内工具会话注册表（对应 Go `agentToolSessionRegistry` 结构体）。
 */
class agentToolSessionRegistry {
  /**
   * 创建空的会话注册表。
   *
   * @returns {agentToolSessionRegistry} 新的 `agentToolSessionRegistry` 实例。
   */
  constructor() {
    this.sessions = {};
  }

  /**
   * 登记一个新会话：自动生成 32 字节随机十六进制令牌、绑定上下文取消清理并启动后台过期巡检。
   *
   * @param {AgentToolSession | null} session 待注册的会话对象。
   * @returns {void} 无返回值；参数无效或上下文已取消时抛出错误。
   */
  create(session) {
    const { errAgentToolInvalidSession } = require("./agent_tool_catalog.js");
    if (session == null) {
      throw errAgentToolInvalidSession;
    }
    let token = (session.Token ?? "").trim();
    if (token === "") {
      token = newAgentToolSessionToken();
      session.Token = token;
    }
    if (session.ctx != null) {
      if (session.ctx.aborted) {
        throw session.ctx.reason ?? new Error("context canceled");
      }
    } else if (session.ExpiresAt == null) {
      session.ExpiresAt = new Date(Date.now() + agentToolSessionDefaultTTL);
    }
    if (this.sessions == null) {
      this.sessions = {};
    }
    this.sessions[token] = session;
    if (session.ctx != null && typeof session.ctx.addEventListener === "function" && !session.closed) {
      const onAbort = () => this.delete(token);
      session.ctx.addEventListener("abort", onAbort, { once: true });
      session.stopContext = () => {
        if (typeof session.ctx.removeEventListener === "function") {
          session.ctx.removeEventListener("abort", onAbort);
        }
        return true;
      };
    }
    ensureAgentToolJanitor();
  }

  /**
   * 按令牌查找活动会话；已过期时顺带删除并返回 `[null, false]`。
   *
   * @param {string} token 会话令牌。
   * @returns {[AgentToolSession | null, boolean]} `[session, ok]` 元组。
   */
  get(token) {
    token = (token ?? "").trim();
    if (token === "") {
      return [null, false];
    }
    const session = this.sessions[token];
    if (session == null) {
      return [null, false];
    }
    if (session.expired(new Date())) {
      this.delete(token);
      return [null, false];
    }
    return [session, true];
  }

  /**
   * 按令牌注销并关闭会话。
   *
   * @param {string} token 会话令牌。
   * @returns {void} 无返回值。
   */
  delete(token) {
    token = (token ?? "").trim();
    if (token === "") {
      return;
    }
    const session = this.sessions[token];
    if (session != null) {
      delete this.sessions[token];
      session.shutdown();
    }
  }

  /**
   * 启动 30 秒周期的过期会话清理定时器。
   *
   * @returns {void} 无返回值。
   */
  janitor() {
    const timer = setInterval(() => this.purgeExpired(new Date()), agentToolJanitorInterval);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }

  /**
   * 扫描并清理全部已过期的会话条目。
   *
   * @param {Date} now 当前时间。
   * @returns {void} 无返回值。
   */
  purgeExpired(now) {
    const stale = [];
    for (const [token, session] of Object.entries(this.sessions)) {
      if (session == null || session.expired(now)) {
        delete this.sessions[token];
        if (session != null) {
          stale.push(session);
        }
      }
    }
    for (const session of stale) {
      session.shutdown();
    }
  }
}

let agentToolSessions = new agentToolSessionRegistry();
let agentToolJanitorStarted = false;

/**
 * 创建新的会话注册表实例。
 *
 * @returns {agentToolSessionRegistry} 新的注册表对象。
 */
function newAgentToolSessionRegistry() {
  return new agentToolSessionRegistry();
}

/**
 * 重置全局会话注册表（供测试使用）。
 *
 * @returns {void} 无返回值。
 */
function resetAgentToolSessionsForTest() {
  agentToolSessions = newAgentToolSessionRegistry();
}

/**
 * 幂等启动全局会话过期清理后台任务。
 *
 * @returns {void} 无返回值。
 */
function ensureAgentToolJanitor() {
  if (agentToolJanitorStarted) {
    return;
  }
  agentToolJanitorStarted = true;
  agentToolSessions.janitor();
}

/**
 * 生成 32 字节密码学安全的随机十六进制会话令牌。
 *
 * @returns {string} 64 位十六进制令牌。
 */
function newAgentToolSessionToken() {
  return crypto.randomBytes(agentToolSessionTokenBytes).toString("hex");
}

/**
 * 输出脱敏后的代理工具事件日志（自动跳过含 `authorization`/`token=`/`bearer ` 的字段）。
 *
 * @param {string} event 事件名。
 * @param {...string} fields 附加键值对字段。
 * @returns {void} 无返回值。
 */
function logAgentToolEvent(event, ...fields) {
  const parts = [event];
  for (const field of fields) {
    if ((field ?? "").trim() === "") {
      continue;
    }
    const lower = field.toLowerCase();
    if (lower.includes("authorization") || lower.includes("token=") || lower.includes("bearer ")) {
      continue;
    }
    parts.push(field);
  }
  console.log(`agent-tool ${parts.join(" ")}`);
}

/**
 * 记录模型协议异常（如缺失终态工具调用）的结构化日志。
 *
 * @param {string} mode 会话工具模式。
 * @param {string} modelID 模型 ID。
 * @param {string} cls 异常类别标识。
 * @param {Error | null} err 可选错误对象。
 * @returns {void} 无返回值。
 */
function logAgentProtocolFailure(mode, modelID, cls, err) {
  const { truncateRunes } = require("./assistant.js");
  let reason = cls;
  if (err != null) {
    const msg = (err.message ?? "").trim();
    if (msg !== "") {
      reason = cls + ":" + truncateRunes(msg, 160);
    }
  }
  logAgentToolEvent("protocol-failure", "mode=" + mode, "model=" + (modelID ?? "").trim(), "class=" + reason);
}

module.exports = {
  AgentToolClarify,
  AgentToolAssistant,
  AgentToolScheduled,
  AgentToolReport,
  AgentTerminalClarification,
  AgentTerminalAssistant,
  AgentTerminalReport,
  AgentTerminalResult,
  agentReplyFile,
  agentNativeReview,
  AgentToolSession,
  agentToolSessionRegistry,
  agentToolSessions,
  newAgentToolSessionRegistry,
  resetAgentToolSessionsForTest,
  ensureAgentToolJanitor,
  newAgentToolSessionToken,
  logAgentToolEvent,
  logAgentProtocolFailure,
};
