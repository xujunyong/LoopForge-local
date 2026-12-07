// https_host.js —— 对应 Go 文件：internal/gitwork/https_host.go
//
// 文件作用与职责边界：
// 提供 HTTPS Git 凭据助手使用的规范主机作用域解析（委托给 `domain.HTTPSHostScope`），
// 以及从 `https://` 远端 URL 中提取主机作用域的辅助函数。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(string, error)` 译为成功返回主机作用域字符串、失败 `throw Error`；
// - Go 的 `(string, bool)` 译为二元组 `[host, ok]`。

"use strict";

const { HTTPSHostScope: domainHTTPSHostScope } = require("../domain/git_http_credential.js");

/**
 * 将原始 HTTPS 地址或主机规范化为 Git 凭据助手使用的主机作用域。
 * 使用场景：绑定或匹配按主机隔离的 HTTPS Git 凭据时调用。
 *
 * @param {string} raw 原始 HTTPS URL 或主机字符串。
 * @returns {string} 规范化后的主机作用域字符串。
 */
function HTTPSHostScope(raw) {
  return domainHTTPSHostScope(raw);
}

/**
 * 从 `https://` 远端地址中提取对应的凭据主机作用域；非 HTTPS 或无效地址返回 `["", false]`。
 * 使用场景：根据仓库克隆地址查找匹配的 HTTPS 凭据条目。
 *
 * @param {string} remote 仓库远端 URL。
 * @returns {[string, boolean]} 二元组 `[hostScope, ok]`。
 */
function HTTPSRemoteHost(remote) {
  let u;
  try {
    u = new URL((remote ?? "").trim());
  } catch {
    return ["", false];
  }
  if (u.protocol.toLowerCase() !== "https:" || u.host === "") {
    return ["", false];
  }
  try {
    const host = HTTPSHostScope("https://" + u.host);
    return [host, true];
  } catch {
    return ["", false];
  }
}

module.exports = {
  HTTPSHostScope,
  HTTPSRemoteHost,
};
