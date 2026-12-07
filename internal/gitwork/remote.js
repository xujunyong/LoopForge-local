/**
 * @file internal/gitwork/remote.js
 * @description 对应 Go 源文件：internal/gitwork/remote.go
 * 作用与职责边界：定义平台启动 Git 子进程时允许使用的协议白名单（`AllowedProtocols`），
 * 以及校验仓库远程地址的安全性，拒绝选项注入、远程助手协议（`<transport>::<address>`）、控制字符与未授权本地路径。
 * 语法差异说明：
 * - Go 的 `error` 返回值译为成功返回 `undefined`、失败 `throw new Error(...)`。
 * - Go 的 `(string, bool)` 多返回值译为 `[string, boolean]` 数组元组。
 * - Go 的 `map[string]bool` 译为普通对象 `{}`。
 */

"use strict";

const { URL } = require("node:url");

// AllowedProtocols 是平台启动的每个 Git 进程使用的 GIT_ALLOW_PROTOCOL 白名单，
// 禁用 ext::、fd:: 等可执行任意命令的远程助手协议。
const AllowedProtocols = "https:http:ssh:git:file";

const networkSchemes = {
  https: true,
  http: true,
  ssh: true,
  git: true,
  "git+ssh": true,
  "ssh+git": true,
};

/**
 * 校验仓库远程地址，拒绝可能被 Git 解析为命令行选项、远程助手协议或不支持协议的地址。
 * 本地路径与 `file://` 地址仅在 `allowLocal` 为 `true` 时允许通过（仅平台管理员可使用）。
 * 使用场景：保存仓库配置、克隆或刷新缓存前校验远程地址合法性。
 *
 * @param {string} raw - 原始仓库地址字符串。
 * @param {boolean} allowLocal - 是否允许本地路径及 `file://` 协议。
 * @returns {void} 校验通过时无返回值；地址不合法时抛出包含中文原因的 `Error`。
 */
function ValidateRemoteURL(raw, allowLocal) {
  const s = raw.trim();
  if (s === "") {
    throw new Error("仓库地址为空");
  }
  if (s.startsWith("-")) {
    throw new Error("仓库地址不能以 - 开头");
  }
  for (const ch of s) {
    const r = ch.codePointAt(0);
    if (r < 0x20 || r === 0x7f) {
      throw new Error("仓库地址包含控制字符");
    }
  }
  const helperIdx = s.indexOf("::");
  if (helperIdx >= 0 && isTransportName(s.slice(0, helperIdx))) {
    throw new Error(`不支持的仓库地址协议 ${JSON.stringify(s.slice(0, helperIdx))}`);
  }
  const schemeIdx = s.indexOf("://");
  if (schemeIdx >= 0) {
    const scheme = s.slice(0, schemeIdx).toLowerCase();
    if (scheme === "file") {
      if (!allowLocal) {
        throw new Error("仅平台管理员可以使用本地仓库路径");
      }
      return;
    }
    if (!networkSchemes[scheme]) {
      throw new Error(`不支持的仓库地址协议 ${JSON.stringify(scheme)}，请使用 https 或 ssh`);
    }
    let u;
    try {
      u = new URL(s);
    } catch {
      throw new Error("仓库地址无法解析");
    }
    if (u.hostname === "") {
      throw new Error("仓库地址无法解析");
    }
    if (u.hostname.startsWith("-")) {
      throw new Error("仓库地址主机名不能以 - 开头");
    }
    return;
  }
  const [host, ok] = scpHost(s);
  if (ok) {
    if (host === "" || host.startsWith("-")) {
      throw new Error("仓库地址主机名无效");
    }
    return;
  }
  if (!allowLocal) {
    throw new Error("仅平台管理员可以使用本地仓库路径");
  }
}

/**
 * 判断字符串是否符合 Git 对 `<transport>::<address>` 传输协议前缀的判定（仅由 RFC 3986 非保留字符与 `+` 组成）。
 * 使用场景：由 `ValidateRemoteURL` 与同包 `ssh_remote.js` 的 `IsSSHReference` 调用，识别远程助手语法。
 *
 * @param {string} s - `::` 之前的协议前缀字符串。
 * @returns {boolean} 符合传输协议名称规则时返回 `true`，否则返回 `false`。
 */
function isTransportName(s) {
  if (s === "") {
    return false;
  }
  for (const ch of s) {
    const r = ch.codePointAt(0);
    const isLower = r >= 0x61 && r <= 0x7a;
    const isUpper = r >= 0x41 && r <= 0x5a;
    const isDigit = r >= 0x30 && r <= 0x39;
    const isAllowedSymbol = ch === "-" || ch === "." || ch === "_" || ch === "~" || ch === "+";
    if (!(isLower || isUpper || isDigit || isAllowedSymbol)) {
      return false;
    }
  }
  return true;
}

/**
 * 解析 scp 风格远程地址（`[user@]host:path`）中的主机名部分；当冒号出现在首个斜杠之前时 Git 将其视为 SSH 地址。
 * 使用场景：由 `ValidateRemoteURL` 与同包 `ssh_remote.js` 的 `IsSSHReference` 调用。
 *
 * @param {string} s - 待解析的远程地址字符串。
 * @returns {[string, boolean]} `[主机名, 是否为 scp 风格地址]` 元组。
 */
function scpHost(s) {
  const colon = s.indexOf(":");
  if (colon < 0) {
    return ["", false];
  }
  const slash = s.indexOf("/");
  if (slash >= 0 && slash < colon) {
    return ["", false];
  }
  let hostPart = s.slice(0, colon);
  if (hostPart.startsWith("[")) {
    const end = s.indexOf("]:");
    if (end < 0) {
      return ["", false];
    }
    hostPart = s.slice(1, end);
  }
  const at = hostPart.lastIndexOf("@");
  if (at >= 0) {
    hostPart = hostPart.slice(at + 1);
  }
  return [hostPart, true];
}

module.exports = {
  AllowedProtocols,
  ValidateRemoteURL,
  isTransportName,
  scpHost,
};
