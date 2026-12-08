// agent_tool_git_credential.js —— 对应 Go 文件：internal/httpapi/agent_tool_git_credential.go
//
// 文件作用与职责边界：
// 实现工作区模式下的私有 JSON-RPC 凭据分发方法（`agentflow/gitCredential`）与全进程 Git 令牌脱敏注册表（`gitSecretRedactions`）：
// 仅在活动工作区轮次中按需向当前发言人下发单个 HTTPS 主机的 Git 凭据，记录访问过的主机平台，
// 并在输出日志与回复中自动脱敏原始/URL 编码/Basic Auth 编码形态的令牌，以及生成被清理凭据的提示。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Mutex` 在单线程 JS 中直接略去；
// - Go 的 `time.Duration` 译为毫秒数（`gitSecretRetention = 24 * 60 * 60 * 1000`）；
// - 跨文件方法通过 `attachAgentToolGitCredentialMethods` 挂载到 `agentToolGateway.prototype` 与 `AgentToolSession.prototype`。

"use strict";

const { GitTokenHTTPUser } = require("../domain/user.js");
const { AssistantModeWorkspace } = require("../domain/assistant.js");
const { HTTPSHostScope } = require("../gitwork/https_host.js");

const agentGitCredentialMethod = "agentflow/gitCredential";

/**
 * Git 凭据助手返回结构（对应 Go `gitCredentialResult` 结构体）。
 * 空对象表示当前平台无可用凭据，Git 将继续尝试下一个助手或失败。
 */
class gitCredentialResult {
  /**
   * 创建凭据响应对象，按 Go 零值初始化字段。
   *
   * @param {Partial<gitCredentialResult>} [init={}] 可选初始字段值。
   * @returns {gitCredentialResult} 新的 `gitCredentialResult` 实例。
   */
  constructor(init = {}) {
    this.Username = init.Username ?? "";
    this.Password = init.Password ?? "";
    this.PasswordExpiryUTC = init.PasswordExpiryUTC ?? 0;
    this.Platform = init.Platform ?? "";
  }
}

/**
 * 向处于活动状态的工作区轮次按需分发当前发言人对单个 HTTPS 主机的 Git 令牌；拒绝或未配置时返回空对象。
 *
 * @param {AbortSignal} ctx 请求上下文信号。
 * @param {Object} s 当前会话对象（`AgentToolSession`）。
 * @param {Buffer | string | Object | null} raw JSON-RPC 请求载荷。
 * @returns {gitCredentialResult} 凭据响应对象。
 */
function gitCredential(ctx, s, raw) {
  let req;
  try {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(typeof raw === "string" ? raw : JSON.stringify(raw ?? {}));
    if (buf.length > 4 << 10) {
      return new gitCredentialResult();
    }
    req = JSON.parse(buf.toString("utf8"));
  } catch (_err) {
    return new gitCredentialResult();
  }
  let caller = (req.caller ?? "").trim().toLowerCase();
  if (caller !== "git" && caller !== "gh" && caller !== "glab") {
    caller = "manual";
  }
  let outcome = "granted";
  let host = "";
  let hostErr = null;
  try {
    host = HTTPSHostScope(req.host ?? "");
  } catch (err) {
    hostErr = err;
  }
  try {
    if (s.RuntimeMode !== AssistantModeWorkspace || this.repo == null) {
      outcome = "refused (not a workspace turn)";
      return new gitCredentialResult();
    }
    if (!this.nativeToolTurnActive(ctx, s)) {
      outcome = "refused (turn not active)";
      return new gitCredentialResult();
    }
    if ((req.protocol ?? "").trim().toLowerCase() !== "https" || hostErr != null) {
      outcome = "refused (not an https host)";
      return new gitCredentialResult();
    }
    const [cred, ok] = this.repo.GitHTTPCredentialForHost(ctx, s.UserID, host);
    if (!ok || !cred.Token) {
      outcome = "not configured";
      return new gitCredentialResult();
    }
    const result = new gitCredentialResult({
      Username: cred.GitUsername(),
      Password: cred.Token,
      Platform: cred.Platform,
    });
    s.rememberGitCredential(host, cred.Platform, result.Username, cred.Token);
    if (cred.ExpiresAt) {
      const exp = new Date(cred.ExpiresAt);
      if (!Number.isNaN(exp.getTime()) && exp.getTime() > 0) {
        result.PasswordExpiryUTC = Math.floor(exp.getTime() / 1000);
      }
    }
    return result;
  } finally {
    console.log(
      `git credential ${outcome}: session=${s.ChatSessionID} speaker=${s.UserID} host=${JSON.stringify(req.host ?? "")} caller=${caller}`
    );
  }
}

/**
 * 登记本轮分发过的 Git 凭据用于全局输出脱敏，并记录已访问的主机与平台映射。
 *
 * @param {string} host HTTPS 主机名。
 * @param {string} platform Git 平台类型。
 * @param {string} username 用户名。
 * @param {string} token 访问令牌。
 * @returns {void} 无返回值。
 */
function rememberGitCredential(host, platform, username, token) {
  gitSecretRedactions.add(username, token);
  if (this.gitHosts == null) {
    this.gitHosts = {};
  }
  this.gitHosts[host] = platform;
}

const gitSecretRetention = 24 * 60 * 60 * 1000;
const gitSecretLimit = 4096;

/**
 * 全局 Git 令牌脱敏注册表（对应 Go `gitSecretRegistry` 结构体），保留 24 小时内最多 4096 个变体并按长度降序替换。
 */
class gitSecretRegistry {
  /**
   * 创建令牌脱敏注册表，按 Go 零值初始化字段。
   *
   * @param {Partial<gitSecretRegistry>} [init={}] 可选初始字段值。
   * @returns {gitSecretRegistry} 新的 `gitSecretRegistry` 实例。
   */
  constructor(init = {}) {
    this.values = init.values ?? {};
    this.sorted = init.sorted ?? [];
    this.pruned = init.pruned ?? 0;
  }

  /**
   * 登记一组用户名与令牌的全部编码形态并刷新排序表。
   *
   * @param {string} username Git 用户名。
   * @param {string} token Git 令牌。
   * @returns {void} 无返回值。
   */
  add(username, token) {
    const now = Date.now();
    for (const form of gitSecretForms(username, token)) {
      this.values[form] = now;
    }
    this.refreshLocked(now, true);
  }

  /**
   * 将文本中出现的所有已登记令牌形态按长度从长到短替换为掩码字符串。
   *
   * @param {string} text 待脱敏文本。
   * @param {string} mask 替换掩码。
   * @returns {string} 脱敏后的文本。
   */
  redact(text, mask) {
    if (!text) {
      return text;
    }
    this.refreshLocked(Date.now(), false);
    for (const secret of this.sorted) {
      if (text.includes(secret)) {
        text = text.replaceAll(secret, mask);
      }
    }
    return text;
  }

  /**
   * 清理过期条目、裁剪超限容量并按长度降序重建替换列表。
   *
   * @param {number} now 当前毫秒时间戳。
   * @param {boolean} changed 是否有新增条目。
   * @returns {void} 无返回值。
   */
  refreshLocked(now, changed) {
    if (!changed && now - this.pruned < 60 * 1000) {
      return;
    }
    this.pruned = now;
    let forms = [];
    for (const [form, issued] of Object.entries(this.values)) {
      if (now - issued > gitSecretRetention) {
        delete this.values[form];
        continue;
      }
      forms.push(form);
    }
    if (forms.length > gitSecretLimit) {
      forms.sort((a, b) => this.values[b] - this.values[a]);
      for (const form of forms.slice(gitSecretLimit)) {
        delete this.values[form];
      }
      forms = forms.slice(0, gitSecretLimit);
    }
    forms.sort((a, b) => b.length - a.length);
    this.sorted = forms;
  }
}

const gitSecretRedactions = new gitSecretRegistry({ values: {} });

/**
 * 枚举令牌在命令输出中可能出现的全部形态：原文、Query/Path URL 转义及去除填充的 Basic Auth Base64 编码。
 *
 * @param {string} username Git 用户名。
 * @param {string} token Git 令牌。
 * @returns {string[]} 长度 >= 8 的去重变体列表。
 */
function gitSecretForms(username, token) {
  token = (token ?? "").trim();
  if (token.length < 8) {
    return [];
  }
  const seen = {};
  const out = [];
  const add = (form) => {
    if (form.length >= 8 && !seen[form]) {
      seen[form] = true;
      out.push(form);
    }
  };
  add(token);
  add(encodeURIComponent(token).replaceAll("%20", "+"));
  add(encodeURIComponent(token));
  for (const user of [username, GitTokenHTTPUser, "oauth2"]) {
    if (user) {
      add(Buffer.from(`${user}:${token}`, "utf8").toString("base64").replace(/=+$/, ""));
    }
  }
  return out;
}

/**
 * 记录执行宿主在 CLI 结束后清理掉的手写工作区凭据项，供本轮回复末尾提示一次。
 *
 * @param {string[]} items 被清理的凭据位置描述列表。
 * @returns {void} 无返回值。
 */
function noteGitScrubbed(items) {
  if (!items || items.length === 0) {
    return;
  }
  console.log(`git credentials scrubbed: session=${this.ChatSessionID} speaker=${this.UserID} items=${items.join(", ")}`);
  if (!Array.isArray(this.gitScrubbed)) {
    this.gitScrubbed = [];
  }
  for (const item of items) {
    if (!this.gitScrubbed.includes(item)) {
      this.gitScrubbed.push(item);
    }
  }
}

/**
 * 生成本轮被清理工作区 Git 凭据的中文提示文案（超过 5 处时折叠统计）。
 *
 * @returns {string} 提示文案；无清理记录时返回空字符串。
 */
function gitScrubNote() {
  if (!this.gitScrubbed || this.gitScrubbed.length === 0) {
    return "";
  }
  let items = this.gitScrubbed;
  if (items.length > 5) {
    items = items.slice(0, 5).concat([`等 ${this.gitScrubbed.length} 处`]);
  }
  return `已清理 Agent 写入工作区的 Git 凭据（${items.join("、")}）。令牌由平台按需提供，不要写入文件或 remote URL。`;
}

/**
 * 返回本轮已分发过 HTTPS 令牌的主机到平台类型的浅拷贝映射，供轮次结束后的 PR 扫描使用。
 *
 * @returns {Record<string, string>} 主机到平台的映射对象。
 */
function requestedGitHosts() {
  const out = {};
  for (const [host, platform] of Object.entries(this.gitHosts ?? {})) {
    out[host] = platform;
  }
  return out;
}

/**
 * 将本文件的跨文件方法挂载到 `agentToolGateway.prototype` 与 `AgentToolSession.prototype`。
 *
 * @param {Function} GatewayClass `agentToolGateway` 构造函数。
 * @param {Function} SessionClass `AgentToolSession` 构造函数。
 * @returns {void} 无返回值。
 */
function attachAgentToolGitCredentialMethods(GatewayClass, SessionClass) {
  GatewayClass.prototype.gitCredential = gitCredential;
  SessionClass.prototype.rememberGitCredential = rememberGitCredential;
  SessionClass.prototype.noteGitScrubbed = noteGitScrubbed;
  SessionClass.prototype.gitScrubNote = gitScrubNote;
  SessionClass.prototype.requestedGitHosts = requestedGitHosts;
}

module.exports = {
  agentGitCredentialMethod,
  gitCredentialResult,
  gitSecretRedactions,
  gitSecretForms,
  attachAgentToolGitCredentialMethods,
};
