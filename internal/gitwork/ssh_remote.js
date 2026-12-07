// ssh_remote.js —— 对应 Go 文件：internal/gitwork/ssh_remote.go
//
// 文件作用与职责边界：
// 负责 Git SSH 远端地址（`ssh://` URL 与 `user@host:path` scp 写法）的识别、严格校验、
// 规范化解析以及主机作用域（`host:port`）与 SSH 配置别名 URL 的构造。
//
// Go 与 JS 语法差异说明：
// - Go 的 `SSHRemote` 结构体译为带 `constructor(init = {})` 的类，零值为空字符串；
// - Go 的 `(SSHRemote, error)` / `(string, error)` 译为成功返回值、失败 `throw Error`；
// - Go 的多返回值 `(user, host, path, port, ok)` 译为 5 元组 `[user, host, path, port, ok]`；
// - IP 地址解析使用 Node 内置 `node:net`（`net.isIP`）模拟 `netip.ParseAddr`。

"use strict";

const net = require("node:net");

/**
 * 解析并规范化后的 Git SSH 远端地址（对应 Go `SSHRemote` 结构体）。
 */
class SSHRemote {
  /**
   * 创建 SSH 远端地址对象，按 Go 零值初始化全部字符串字段。
   *
   * @param {Partial<SSHRemote>} [init={}] 可选初始字段值。
   * @returns {SSHRemote} 新的 `SSHRemote` 实例。
   */
  constructor(init = {}) {
    this.URL = init.URL ?? "";
    this.User = init.User ?? "";
    this.Host = init.Host ?? "";
    this.Path = init.Path ?? "";
    this.Port = init.Port ?? "";
  }

  /**
   * 返回规范化的 `host:port`（IPv6 自动加方括号）端点字符串。
   * 使用场景：作为 known_hosts 主机作用域键与 TCP 拨号地址。
   *
   * @returns {string} 拼接后的 `host:port` 端点。
   */
  Endpoint() {
    return joinHostPort(this.Host, this.Port);
  }

  /**
   * 使用指定的 SSH 配置 Host 别名重写远端克隆地址，保留原有 `ssh://` 或 scp 路径形态。
   * 使用场景：生成临时 SSH config 后将远端改写为别名，强制命中隔离配置。
   *
   * @param {string} alias SSH config 中定义的 Host 别名。
   * @returns {string} 指向该别名的克隆地址。
   */
  aliasURL(alias) {
    if (this.URL.startsWith("ssh://")) {
      return "ssh://" + this.User + "@" + joinHostPort(alias, this.Port) + this.Path;
    }
    return this.User + "@" + alias + ":" + this.Path;
  }
}

/**
 * 拼接主机与端口（IPv6 地址自动加方括号），对应 Go `net.JoinHostPort`。
 *
 * @param {string} host 主机名或 IP。
 * @param {string} port 端口字符串。
 * @returns {string} `host:port` 或 `[ipv6]:port`。
 */
function joinHostPort(host, port) {
  if (host.includes(":")) {
    return `[${host}]:${port}`;
  }
  return `${host}:${port}`;
}

/**
 * 将主机名（可带可选端口）或完整 SSH URL 规范化为 `host:port` 作用域。
 * 使用场景：平台登记 SSH 主机信任公钥、探测主机公钥或匹配 known_hosts 作用域时调用。
 *
 * @param {string} raw 原始主机名、`host:port` 或 SSH 克隆地址。
 * @returns {string} 规范化后的 `host:port`（未指定端口默认 `22`）。
 */
function SSHHostScope(raw) {
  try {
    const remote = ParseSSHRemote(raw);
    return remote.Endpoint();
  } catch {
    // 非完整 SSH 远端地址时继续尝试按纯 IP 或主机名解析。
  }
  const address = (raw ?? "").trim();
  if (net.isIP(address) !== 0 && !address.includes("%")) {
    return joinHostPort(address, "22");
  }
  if (!address.includes("/") && !address.includes("@")) {
    try {
      const remote = ParseSSHRemote("ssh://git@" + address + "/repo");
      return remote.Endpoint();
    } catch {
      // 落入下方统一报错。
    }
  }
  throw new Error("请输入 SSH 主机名，可附带端口，例如 gitlab.com 或 git.example.org:2222");
}

const sshUser = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const sshHost = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const sshPath = /^[A-Za-z0-9_.~/-]+$/;
const sshSCP = /^([^@]+)@(\[[^\]]+\]|[^:/]+):(.+)$/;

/**
 * 判断输入字符串是否为显式的 SSH 克隆地址（含需拒绝的畸形 SSH 地址），与网页链接或传统项目链接区分。
 * 使用场景：仓库配置校验与远程地址协议分流。
 *
 * @param {string} raw 原始仓库地址或 `git clone ...` 粘贴文本。
 * @returns {boolean} 是否为 SSH 引用。
 */
function IsSSHReference(raw) {
  const { isTransportName, scpHost } = require("./remote.js");
  const s = trimCloneReference(raw);
  const lower = s.toLowerCase();
  const idx = lower.indexOf("://");
  if (idx >= 0) {
    const scheme = lower.slice(0, idx);
    return scheme === "ssh" || scheme === "git+ssh" || scheme === "ssh+git";
  }
  const transportIdx = s.indexOf("::");
  if (transportIdx >= 0 && isTransportName(s.slice(0, transportIdx))) {
    return false;
  }
  const [, scp] = scpHost(s);
  return scp;
}

/**
 * 去除克隆引用首尾空白、引号及可选的 `git clone ` 前缀。
 * 使用场景：容错解析用户直接粘贴的 `git clone` 命令或带引号地址。
 *
 * @param {string} raw 原始输入字符串。
 * @returns {string} 清理后的裸地址字符串。
 */
function trimCloneReference(raw) {
  const stripQuotes = (str) => str.replace(/^["']+|["']+$/g, "");
  let s = stripQuotes((raw ?? "").trim());
  if (s.startsWith("git clone ")) {
    s = s.slice("git clone ".length);
  }
  return stripQuotes(s.trim());
}

/**
 * 解析并严格校验 Git SSH URL 或 scp 风格克隆地址，拒绝内嵌密码、Shell 元字符或隐式宿主机账号。
 * 使用场景：仓库绑定、SSH 主机信任与隔离克隆前校验地址合法性。
 *
 * @param {string} raw 原始 Git SSH 地址。
 * @returns {SSHRemote} 规范化后的 `SSHRemote` 对象。
 */
function ParseSSHRemote(raw) {
  const s = trimCloneReference(raw);
  const invalid = new Error(
    "请使用 Git SSH 地址，例如 git@gitlab.com:group/repo.git 或 ssh://git@git.example.org:2222/group/repo.git"
  );
  if (s.length > 2048 || /[ \t\r\n%?#\\]/.test(s)) {
    throw invalid;
  }
  const [user, rawHost, repoPath, port, ok] = splitSSHRemote(s);
  if (!ok) {
    throw invalid;
  }
  let host = rawHost.toLowerCase();
  if (net.isIP(host) !== 0 && !host.includes("%")) {
    // 合法纯 IP（无 zone）直接保留。
  } else if (!sshHost.test(host) || host.includes("..")) {
    throw invalid;
  }
  if (!sshUser.test(user) || !validSSHRepoPath(repoPath)) {
    throw invalid;
  }
  // 保留绝对 SSH URL 与相对账号主目录（scp 形式）之间的语义区别。
  let normalizedURL;
  if (s.startsWith("ssh://")) {
    normalizedURL = "ssh://" + user + "@" + joinHostPort(host, port) + repoPath;
  } else {
    const hostPart = host.includes(":") ? "[" + host + "]" : host;
    normalizedURL = user + "@" + hostPart + ":" + repoPath;
  }
  return new SSHRemote({ URL: normalizedURL, User: user, Host: host, Path: repoPath, Port: port });
}

/**
 * 从 `ssh://` URL 或 scp 风格地址中拆分出用户名、主机、路径与端口；拒绝密码与越界端口。
 * 使用场景：`ParseSSHRemote` 内部拆解步骤，由调用方继续做字符集校验与规范化。
 *
 * @param {string} s 清理后的地址字符串。
 * @returns {[string, string, string, string, boolean]} 五元组 `[user, host, path, port, ok]`。
 */
function splitSSHRemote(s) {
  let port = "22";
  if (s.startsWith("ssh://")) {
    let u;
    try {
      u = new URL(s);
    } catch {
      return ["", "", "", "", false];
    }
    const authorityEnd = s.indexOf("/", "ssh://".length);
    const authority = authorityEnd >= 0 ? s.slice("ssh://".length, authorityEnd) : s.slice("ssh://".length);
    const atIdx = authority.lastIndexOf("@");
    if (atIdx < 0) {
      return ["", "", "", "", false];
    }
    const userInfo = authority.slice(0, atIdx);
    const hostPort = authority.slice(atIdx + 1);
    if (hostPort.endsWith(":") || userInfo.includes(":")) {
      return ["", "", "", "", false];
    }
    if (u.port !== "") {
      const p = Number.parseInt(u.port, 10);
      if (!/^\d+$/.test(u.port) || Number.isNaN(p) || p < 1 || p > 65535) {
        return ["", "", "", "", false];
      }
      port = String(p);
    }
    const hostname = u.hostname.replace(/^\[|\]$/g, "");
    return [u.username, hostname, u.pathname, port, true];
  }
  const m = sshSCP.exec(s);
  if (m != null) {
    return [m[1], m[2].replace(/^\[+|\]+$/g, ""), m[3], port, true];
  }
  return ["", "", "", "", false];
}

/**
 * 校验 SSH 仓库路径仅包含安全字符、不含空段/`. `或`..`段且末段指明有效仓库名。
 * 使用场景：`ParseSSHRemote` 校验路径段合法性。
 *
 * @param {string} repoPath 仓库路径字符串。
 * @returns {boolean} 路径是否合法。
 */
function validSSHRepoPath(repoPath) {
  if (!sshPath.test(repoPath)) {
    return false;
  }
  const trimmed = repoPath.startsWith("/") ? repoPath.slice(1) : repoPath;
  for (const part of trimmed.split("/")) {
    if (part === "" || part === "." || part === "..") {
      return false;
    }
  }
  const last = repoPath.slice(repoPath.lastIndexOf("/") + 1);
  const name = last.endsWith(".git") ? last.slice(0, -".git".length) : last;
  return name !== "";
}

module.exports = {
  SSHRemote,
  SSHHostScope,
  IsSSHReference,
  ParseSSHRemote,
  trimCloneReference,
};
