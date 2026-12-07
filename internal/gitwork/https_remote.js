// https_remote.js —— 对应 Go 文件：internal/gitwork/https_remote.go
//
// 文件作用与职责边界：
// 校验通用 HTTPS Git 克隆地址的格式安全性（拒绝内嵌凭据、查询参数、片段、反斜杠、空白与控制字符），
// 规范化主机作用域与路径，并提取仓库名称。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(remote, name string, err error)` 译为成功返回 `[remote, name]`、失败 `throw Error`；
// - Go 的 `unicode.IsControl` 译为控制字符正则 `/[\u0000-\u001F\u007F-\u009F]/`。

"use strict";

const { HTTPSHostScope } = require("./https_host.js");

const controlCharRe = /[\u0000-\u001F\u007F-\u009F]/;

/**
 * 校验并规范化通用 HTTPS Git 传输地址，不依赖具体托管平台产品，凭据由 Git credential helper 单独提供。
 * 使用场景：仓库创建或配置保存时校验用户输入的 HTTPS 克隆地址。
 *
 * @param {string} raw 原始 HTTPS 克隆地址（兼容 `git clone ` 前缀）。
 * @returns {[string, string]} 二元组 `[normalizedRemote, repoName]`。
 */
function HTTPSRepositoryURL(raw) {
  raw = (raw ?? "").trim();
  if (raw.startsWith("git clone ")) {
    raw = raw.slice("git clone ".length).trim();
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("请提供不含凭据、查询参数或片段的 HTTPS Git 克隆地址");
  }
  if (
    u.protocol !== "https:" ||
    u.username !== "" ||
    u.password !== "" ||
    raw.includes("@") && raw.indexOf("@") < raw.indexOf("/", "https://".length) ||
    u.search !== "" ||
    u.hash !== "" ||
    /[\\\t\r\n ]/.test(raw)
  ) {
    throw new Error("请提供不含凭据、查询参数或片段的 HTTPS Git 克隆地址");
  }
  const host = HTTPSHostScope("https://" + u.host);
  const trimmedPath = u.pathname.replace(/^\/+|\/+$/g, "");
  if (trimmedPath === "") {
    throw new Error("Git 地址缺少仓库路径");
  }
  for (const part of trimmedPath.split("/")) {
    if (part === "" || part === "." || part === ".." || controlCharRe.test(part)) {
      throw new Error("Git 仓库路径无效");
    }
  }
  u.host = host;
  u.pathname = "/" + trimmedPath;
  const lastSegment = trimmedPath.slice(trimmedPath.lastIndexOf("/") + 1);
  const name = lastSegment.endsWith(".git") ? lastSegment.slice(0, -".git".length) : lastSegment;
  if (name === "") {
    throw new Error("Git 仓库名称不能为空");
  }
  return [u.toString(), name];
}

module.exports = {
  HTTPSRepositoryURL,
};
