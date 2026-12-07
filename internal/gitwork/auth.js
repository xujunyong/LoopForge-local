// auth.js —— 对应 Go 文件：internal/gitwork/auth.go
//
// 文件作用与职责边界：
// 提供控制面与 Runner 守护进程共享的 Git 认证与脱敏基础能力：
// 拆解凭据令牌中的 HTTP Basic 用户名（`private` / `oauth2`）、在上下文中绑定令牌、
// 构造隔离的沙箱/子进程 Git 环境变量与一次性 `-c` 配置参数、改写带令牌的远端地址以及输出脱敏。
//
// Go 与 JS 语法差异说明：
// - Go 的 `context.WithValue` / `ctx.Value` 在 JS 中以 `WeakMap` 绑定在上下文对象上表达；
// - Go 的多返回值 `(user, token string)` 译为二元组 `[user, token]`；
// - Go 的 `map[string]string` 译为普通对象 `{}`。

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { GongfengHost } = require("../config/integration_hosts.js");

const TokenEnv = "AGENTFLOW_GIT_TOKEN";
const HTTPUser = "private";
const OAuthHTTPUser = "oauth2";

const tokenCtxValues = new WeakMap();

const gitHTTPUserEnv = "AGENTFLOW_GIT_HTTP_USER";
const gitHTTPPassEnv = "AGENTFLOW_GIT_HTTP_PASSWORD";

/**
 * 从存储的 Git 凭据字符串中拆分出 HTTP Basic 用户名（`"private"` 或 `"oauth2"`）与裸令牌。
 * 使用场景：构造工蜂 HTTPS 认证 URL 或注入凭据环境变量前解析令牌前缀。
 *
 * @param {string} raw 原始凭据字符串（可能带有 `oauth2:` 或 `private:` 前缀）。
 * @returns {[string, string]} 二元组 `[user, token]`。
 */
function SplitToken(raw) {
  raw = (raw ?? "").trim();
  if (raw === "") {
    return [HTTPUser, ""];
  }
  const lower = raw.toLowerCase();
  if (lower.startsWith(OAuthHTTPUser + ":")) {
    const tok = raw.slice(OAuthHTTPUser.length + 1).trim();
    if (tok !== "") {
      return [OAuthHTTPUser, tok];
    }
  }
  if (lower.startsWith(HTTPUser + ":")) {
    const tok = raw.slice(HTTPUser.length + 1).trim();
    if (tok !== "") {
      return [HTTPUser, tok];
    }
  }
  return [HTTPUser, raw];
}

/**
 * 读取宿主机级别的兜底 Git 令牌环境变量（仅用于输出脱敏）。
 * 使用场景：`Redact` 脱敏 Git 命令输出时追加宿主机令牌。
 *
 * @returns {string} 去首尾空白后的环境变量值。
 */
function EnvToken() {
  return (process.env[TokenEnv] ?? "").trim();
}

/**
 * 将 Git 令牌绑定到上下文对象中，供本次上下文内的 Git 命令使用。
 * 使用场景：单次工作流或任务调用前装配 Git 认证上下文。
 *
 * @param {Object} ctx 上下文对象（`AbortSignal` 或包装对象）。
 * @param {string} token Git 令牌字符串。
 * @returns {Object} 绑定令牌后的上下文对象；若令牌为空则原样返回 `ctx`。
 */
function WithToken(ctx, token) {
  token = (token ?? "").trim();
  if (token === "") {
    return ctx;
  }
  const child = Object.create(ctx ?? null);
  tokenCtxValues.set(child, token);
  return child;
}

/**
 * 从上下文对象中读取通过 `WithToken` 绑定的 Git 令牌。
 * 使用场景：`Run` 与 `Watch` 执行 Git 命令及脱敏输出时读取令牌。
 *
 * @param {Object | null} ctx 上下文对象。
 * @returns {string} 绑定的令牌字符串；未绑定或为空时返回 `""`。
 */
function TokenFrom(ctx) {
  if (ctx != null) {
    const t = tokenCtxValues.get(ctx);
    if (typeof t === "string" && t.trim() !== "") {
      return t.trim();
    }
  }
  return "";
}

/**
 * 生成工蜂主机需要统一重写为带令牌 HTTPS 的 URL 前缀列表。
 * 使用场景：`SandboxEnv` 与 `AuthConfigArgs` 生成 `url.<authed>.insteadof` 规则。
 *
 * @param {string} host 工蜂域名。
 * @returns {string[]} 需重写的 4 种协议前缀数组。
 */
function gongfengInsteadOfPrefixes(host) {
  return ["git@" + host + ":", "ssh://git@" + host + "/", "https://" + host + "/", "http://" + host + "/"];
}

/**
 * 构造内嵌 Basic Auth 用户名与密码的工蜂 HTTPS 根地址。
 * 使用场景：作为 `insteadof` 重写目标 URL。
 *
 * @param {string} token 原始 Git 令牌。
 * @param {string} host 目标主机名。
 * @returns {string} 形如 `https://user:secret@host/` 的 URL 字符串。
 */
function authedBase(token, host) {
  const [user, secret] = SplitToken(token);
  const u = new URL("https://" + host + "/");
  u.username = user;
  u.password = secret;
  return u.toString();
}

/**
 * 构造供子进程使用的 Git 隔离环境变量映射：禁用交互提示、限制允许协议，并在提供令牌时附加工蜂 URL 重写。
 * 使用场景：沙箱执行或 `Env` 组装子进程 Git 环境变量。
 *
 * @param {string} token 可选 Git 令牌。
 * @returns {Object.<string, string>} 环境变量键值对象。
 */
function SandboxEnv(token) {
  const { AllowedProtocols } = require("./remote.js");
  const extra = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: AllowedProtocols,
  };
  const [user, secret] = SplitToken(token);
  const host = GongfengHost();
  if (secret === "" || host === "") {
    return extra;
  }
  // 凭据辅助脚本读取这两个环境变量，避免令牌直接拼接到 Shell 文本中导致逃逸。
  extra[gitHTTPUserEnv] = user;
  extra[gitHTTPPassEnv] = secret;
  const authed = authedBase(token, host);
  const prefixes = gongfengInsteadOfPrefixes(host);
  extra["GIT_CONFIG_COUNT"] = String(prefixes.length);
  for (let i = 0; i < prefixes.length; i++) {
    extra[`GIT_CONFIG_KEY_${i}`] = "url." + authed + ".insteadof";
    extra[`GIT_CONFIG_VALUE_${i}`] = prefixes[i];
  }
  return extra;
}

/**
 * 返回清理掉继承的 `GIT_CONFIG_*` / `ASKPASS` / `GIT_ALLOW_PROTOCOL` 覆盖项并合并 `SandboxEnv(token)` 后的进程环境变量数组。
 * 使用场景：构造独立 Git 子进程的 `cmd.Env`。
 *
 * @param {string} token 可选 Git 令牌。
 * @returns {string[]} 形如 `KEY=VALUE` 的环境变量数组。
 */
function Env(token) {
  const env = [];
  for (const [k, v] of Object.entries(process.env)) {
    const kv = `${k}=${v ?? ""}`;
    if (
      kv.startsWith("GIT_CONFIG_COUNT=") ||
      kv.startsWith("GIT_CONFIG_KEY_") ||
      kv.startsWith("GIT_CONFIG_VALUE_") ||
      kv.startsWith("GIT_ASKPASS=") ||
      kv.startsWith("SSH_ASKPASS=") ||
      kv.startsWith("GIT_ALLOW_PROTOCOL=") ||
      kv.startsWith("GIT_PROTOCOL_FROM_USER=") ||
      kv.startsWith(gitHTTPUserEnv + "=") ||
      kv.startsWith(gitHTTPPassEnv + "=")
    ) {
      continue;
    }
    env.push(kv);
  }
  for (const [k, v] of Object.entries(SandboxEnv(token))) {
    env.push(`${k}=${v}`);
  }
  return env;
}

/**
 * 选择执行 Git 命令时已存在的工作目录：优先工作区本身，其次其父目录（克隆前尚不存在工作区），最后回退到当前进程目录或系统临时目录。
 * 使用场景：`command` 启动 Git 子进程前设置 `cwd`。
 *
 * @param {string} workspace 工作区目录路径。
 * @returns {string} 可用的现存目录路径。
 */
function CommandDir(workspace) {
  workspace = (workspace ?? "").trim();
  if (workspace !== "") {
    try {
      if (fs.statSync(workspace).isDirectory()) {
        return workspace;
      }
    } catch {
      // 工作区尚不存在时尝试父目录。
    }
    const parent = path.dirname(workspace);
    try {
      if (fs.statSync(parent).isDirectory()) {
        return parent;
      }
    } catch {
      // 父目录不存在时继续回退。
    }
  }
  try {
    const wd = process.cwd();
    if (wd !== "") {
      return wd;
    }
  } catch {
    // 忽略获取当前工作目录失败。
  }
  return os.tmpdir();
}

/**
 * 在 `KEY=VALUE` 数组中设置指定键的值，替换所有同名旧条目；若不存在则追加到末尾。
 * 使用场景：覆盖子进程 `HOME`、`PWD`、SSH 或 HTTP 凭据环境变量。
 *
 * @param {string[]} env 原始环境变量数组。
 * @param {string} key 目标变量名。
 * @param {string} value 目标变量值。
 * @returns {string[]} 更新后的新环境变量数组。
 */
function WithEnvValue(env, key, value) {
  const prefix = key + "=";
  const out = [];
  let found = false;
  for (const kv of env ?? []) {
    if (kv.startsWith(prefix)) {
      if (!found) {
        out.push(prefix + value);
        found = true;
      }
      continue;
    }
    out.push(kv);
  }
  if (!found) {
    out.push(prefix + value);
  }
  return out;
}

/**
 * 返回供 Git `!` 凭据助手使用的内联 Shell 函数，从进程环境变量读取用户名与密码。
 * 使用场景：`AuthConfigArgs` 拼装工蜂主机凭据助手参数。
 *
 * @returns {string} Git `credential.helper` 值字符串。
 */
function credentialHelper() {
  return (
    `!f() { test "$1" = get || exit 0; printf 'username=%s\\npassword=%s\\n' "$` +
    gitHTTPUserEnv +
    `" "$` +
    gitHTTPPassEnv +
    `"; }; f`
  );
}

/**
 * 生成用于单次 Git 命令的 `-c` 认证参数列表（不落盘到任何 `.git/config`）。
 * 使用场景：需要通过命令行参数为单条 Git 命令注入工蜂令牌认证时调用。
 *
 * @param {string} token Git 令牌字符串。
 * @returns {string[] | null} `-c` 参数数组；令牌或工蜂主机为空时返回 `null`。
 */
function AuthConfigArgs(token) {
  const [, secret] = SplitToken(token);
  const host = GongfengHost();
  if (secret === "" || host === "") {
    return null;
  }
  const helperKey = "credential.https://" + host + ".helper=";
  const args = ["-c", helperKey, "-c", helperKey + credentialHelper()];
  const authed = authedBase(token, host);
  for (const prefix of gongfengInsteadOfPrefixes(host)) {
    args.push("-c", "url." + authed + ".insteadof=" + prefix);
  }
  return args;
}

/**
 * 将令牌嵌入 HTTPS（或 `git@` 形式 SSH）远端地址中；若原地址已含非 `oauth2` 用户名则原样保留。
 * 使用场景：兼容需要带凭据 HTTPS 克隆地址的调用方。
 *
 * @param {string} remote 原始远端地址。
 * @param {string} token Git 令牌。
 * @returns {string} 改写后的远端地址或原地址。
 */
function RewriteRemoteForToken(remote, token) {
  remote = (remote ?? "").trim();
  const [user, secret] = SplitToken(token);
  if (remote === "" || secret === "") {
    return remote;
  }
  if (remote.startsWith("git@")) {
    const hostPath = remote.slice("git@".length);
    const colonIdx = hostPath.indexOf(":");
    if (colonIdx <= 0 || colonIdx === hostPath.length - 1) {
      return remote;
    }
    const host = hostPath.slice(0, colonIdx);
    const repoPath = hostPath.slice(colonIdx + 1).replace(/^\/+/, "");
    return "https://" + user + ":" + secret + "@" + host + "/" + repoPath;
  }
  let u;
  try {
    u = new URL(remote);
  } catch {
    return remote;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return remote;
  }
  if (u.username !== "" && u.username.toLowerCase() !== "oauth2") {
    return remote;
  }
  u.username = user;
  u.password = secret;
  return u.toString();
}

const urlUserinfo = /\b(https?|git|ssh|git\+ssh|ssh\+git):\/\/([^\s/@]+)@/gi;

/**
 * 掩码自由文本中任意 URL 携带的 userinfo 凭据：HTTP(S)/git 协议整体掩码，SSH 协议保留用户名仅掩码密码部分。
 * 使用场景：`Redact` 清洗命令输出与错误日志。
 *
 * @param {string} s 原始文本。
 * @returns {string} 脱敏后的文本。
 */
function redactURLUserinfo(s) {
  return (s ?? "").replace(urlUserinfo, (match, scheme, info) => {
    const lowerScheme = scheme.toLowerCase();
    if (lowerScheme.startsWith("ssh") || lowerScheme.endsWith("+ssh")) {
      const colonIdx = info.indexOf(":");
      if (colonIdx >= 0) {
        return scheme + "://" + info.slice(0, colonIdx) + ":***@";
      }
      return match;
    }
    return scheme + "://***@";
  });
}

/**
 * 掩码 Git 输出中的指定令牌（含宿主机 `EnvToken`）以及 URL 内嵌凭据。
 * 使用场景：所有 Git 命令返回输出或构造报错信息前调用，防止密钥泄露。
 *
 * @param {string} s 原始输出文本。
 * @param {...string} tokens 需要额外掩码的令牌列表。
 * @returns {string} 脱敏后的文本。
 */
function Redact(s, ...tokens) {
  let out = redactURLUserinfo(s);
  const seen = {};
  for (const raw of [...tokens, EnvToken()]) {
    const [, sec] = SplitToken(raw);
    for (const candidate of [(raw ?? "").trim(), sec]) {
      if (candidate === "" || seen[candidate]) {
        continue;
      }
      seen[candidate] = true;
      out = out.replaceAll(candidate, "***");
    }
  }
  return out;
}

module.exports = {
  TokenEnv,
  HTTPUser,
  OAuthHTTPUser,
  gitHTTPUserEnv,
  gitHTTPPassEnv,
  SplitToken,
  EnvToken,
  WithToken,
  TokenFrom,
  SandboxEnv,
  Env,
  CommandDir,
  WithEnvValue,
  AuthConfigArgs,
  RewriteRemoteForToken,
  Redact,
};
