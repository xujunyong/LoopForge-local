// http_credentials.js —— 对应 Go 文件：internal/gitwork/http_credentials.go
//
// 文件作用与职责边界：
// 负责按 HTTPS 主机作用域绑定和匹配 Git HTTP 凭据（`HTTPCredential`）、
// 生成仅响应匹配主机的受限 `credential.helper` Shell 脚本、为非 SSH 命令创建隔离临时 `HOME` 目录，
// 以及按上下文绑定凭据集合对 Git 输出进行二次脱敏。
//
// Go 与 JS 语法差异说明：
// - Go 的 `HTTPCredential` 结构体译为带 `constructor(init = {})` 的类，零值为空串；
// - Go 的 `context.WithValue` / `ctx.Value` 在 JS 中以 `WeakMap` 绑定在上下文对象上表达；
// - Go 的 `(string, func(), error)`（`privateHTTPHome`）译为成功返回 `[home, cleanup]`、失败 `throw Error`。

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { Redact, gitHTTPUserEnv, gitHTTPPassEnv } = require("./auth.js");
const { HTTPSHostScope } = require("./https_host.js");
const { IsSSHReference } = require("./ssh_remote.js");

const gitHTTPHostEnv = "AGENTFLOW_GIT_HTTP_HOST";
const gitHTTPURLHostEnv = "AGENTFLOW_GIT_HTTP_URL_HOST";

const httpCredentialsValues = new WeakMap();
const httpRemoteValues = new WeakMap();

/**
 * 单个 HTTPS 主机作用域对应的认证凭据（对应 Go `HTTPCredential` 结构体）。
 * 仅驻留在实时执行内存中，绝不写入检出目录或 Git 配置文件。
 */
class HTTPCredential {
  /**
   * 创建 HTTPS 凭据对象，按 Go 零值初始化字段。
   *
   * @param {Partial<HTTPCredential>} [init={}] 可选初始字段值。
   * @returns {HTTPCredential} 新的 `HTTPCredential` 实例。
   */
  constructor(init = {}) {
    this.Username = init.Username ?? "";
    this.Token = init.Token ?? "";
  }
}

/**
 * 将本次执行允许使用的 HTTPS 主机凭据映射绑定到上下文；空映射或 `null` 表示不提供任何凭据。
 * 使用场景：控制面或 Runner 在执行克隆/推送前注入主机作用域 HTTPS 凭据。
 *
 * @param {Object} ctx 上下文对象。
 * @param {Object.<string, HTTPCredential> | null} credentials 主机作用域到凭据的映射表。
 * @returns {Object} 绑定凭据后的上下文对象。
 */
function WithHTTPCredentials(ctx, credentials) {
  const child = Object.create(ctx ?? null);
  httpCredentialsValues.set(child, credentials ?? null);
  if (ctx != null && httpRemoteValues.has(ctx)) {
    httpRemoteValues.set(child, httpRemoteValues.get(ctx));
  }
  return child;
}

/**
 * 将目标仓库远端地址绑定到上下文，用于 `fetch origin` 等参数中不含 URL 的命令；若命令行显式含 URL 则优先使用命令行参数。
 * 使用场景：在已克隆工作区执行不带显式 URL 的 Git 命令前装配上下文。
 *
 * @param {Object} ctx 上下文对象。
 * @param {string} remote 仓库远端地址。
 * @returns {Object} 绑定远端地址后的上下文对象。
 */
function WithHTTPRemote(ctx, remote) {
  const child = Object.create(ctx ?? null);
  httpRemoteValues.set(child, remote ?? "");
  if (ctx != null && httpCredentialsValues.has(ctx)) {
    httpCredentialsValues.set(child, httpCredentialsValues.get(ctx));
  }
  return child;
}

/**
 * 根据上下文绑定与命令行参数解析当前 Git 命令应匹配的 HTTPS 主机凭据、规范主机名及原始 URL 主机拼写。
 * 使用场景：`command` 构造隔离 HTTPS 认证环境变量与 `-c` 凭据助手参数。
 *
 * @param {Object | null} ctx 上下文对象。
 * @param {string[]} args Git 命令参数列表。
 * @returns {[HTTPCredential, string, string]} 三元组 `[credential, host, urlHost]`。
 */
function httpCredentialForCommand(ctx, args) {
  const credentials = ctx != null ? httpCredentialsValues.get(ctx) : null;
  if (credentials == null || Object.keys(credentials).length === 0) {
    return [new HTTPCredential(), "", ""];
  }
  let remote = (ctx != null ? httpRemoteValues.get(ctx) : "") ?? "";
  for (const arg of args ?? []) {
    if (arg.startsWith("https://") || arg.startsWith("http://") || IsSSHReference(arg)) {
      remote = arg;
      break;
    }
  }
  let u;
  try {
    u = new URL(remote);
  } catch {
    return [new HTTPCredential(), "", ""];
  }
  if (u.protocol !== "https:") {
    return [new HTTPCredential(), "", ""];
  }
  let host;
  try {
    host = HTTPSHostScope("https://" + u.host);
  } catch {
    return [new HTTPCredential(), "", ""];
  }
  const matched = credentials[host];
  const credential = new HTTPCredential(matched ?? {});
  if (credential.Username === "") {
    credential.Username = "x-access-token";
  }
  // Git 向 credential helper 传入的 host 可能是 URL 原始拼写或 HTTP 传输层规范化后的 IPv6 形式。
  const urlHost = u.host.toLowerCase().replace(/:443$/, "");
  return [credential, host, urlHost];
}

/**
 * 返回遵循 Git credential 协议的受限凭据助手脚本：仅当 `protocol=https` 且 `host` 命中目标主机时才输出用户名与密码，
 * 防止重定向、子模块或不可信检出窃取凭据。
 * 使用场景：`scopedHTTPAuthArgs` 构造 `-c credential.helper=...`。
 *
 * @returns {string} Git `!` 凭据助手脚本文本。
 */
function scopedCredentialHelper() {
  return (
    `!f() {
		test "$1" = get || exit 0
		protocol= host=
		while IFS= read -r line && test -n "$line"; do
			case "$line" in
				protocol=*) protocol=\${line#protocol=} ;;
				host=*) host=\${line#host=} ;;
			esac
		done
		test "$protocol" = https || exit 0
		host=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
		case "\${host%:443}" in
			"$` +
    gitHTTPHostEnv +
    `"|"$` +
    gitHTTPURLHostEnv +
    `")
				printf 'username=%s\\npassword=%s\\n' "$` +
    gitHTTPUserEnv +
    `" "$` +
    gitHTTPPassEnv +
    `" ;;
		esac
	}; f`
  );
}

/**
 * 构造清空继承凭据助手并在令牌非空时附加受限助手的 `git -c` 参数数组。
 * 使用场景：`command` 组装单次 Git 命令的认证参数。
 *
 * @param {HTTPCredential} credential 匹配到的 HTTPS 凭据对象。
 * @returns {string[]} `-c` 参数数组。
 */
function scopedHTTPAuthArgs(credential) {
  const args = ["-c", "credential.helper="];
  if (credential && credential.Token !== "") {
    args.push("-c", "credential.helper=" + scopedCredentialHelper());
  }
  return args;
}

/**
 * 为非 SSH Git 命令创建独立的临时 `HOME` 目录，避免读取宿主机 `.netrc` 或全局凭据存储。
 * 使用场景：`Run` 与 `Watch` 执行前准备隔离 `HOME` 并在 `finally` 中删除。
 *
 * @param {Object | null} ctx 上下文对象。
 * @returns {[string, function(): void]} 二元组 `[homeDir, cleanupFn]`；SSH 模式下返回 `["", () => {}]`。
 */
function privateHTTPHome(ctx) {
  const { UsesSSH } = require("./ssh.js");
  if (UsesSSH(ctx)) {
    return ["", () => {}];
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-git-home-"));
  const cleanup = () => {
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch {
      // 忽略清理异常，与 Go `_ = os.RemoveAll(home)` 一致。
    }
  };
  return [home, cleanup];
}

/**
 * 使用上下文中绑定的全部 HTTPS 凭据令牌对 Git 输出文本执行脱敏。
 * 使用场景：`Run` 与 `Watch` 脱敏命令输出与日志。
 *
 * @param {Object | null} ctx 上下文对象。
 * @param {string} text 原始输出文本。
 * @returns {string} 脱敏后的文本。
 */
function redactContextGitSecrets(ctx, text) {
  const credentials = ctx != null ? httpCredentialsValues.get(ctx) : null;
  let out = text;
  for (const credential of Object.values(credentials ?? {})) {
    if (credential && credential.Token) {
      out = Redact(out, credential.Token);
    }
  }
  return out;
}

module.exports = {
  HTTPCredential,
  WithHTTPCredentials,
  WithHTTPRemote,
  httpCredentialForCommand,
  scopedHTTPAuthArgs,
  privateHTTPHome,
  redactContextGitSecrets,
  gitHTTPHostEnv,
  gitHTTPURLHostEnv,
};
