// path.js —— 对应 Go 文件：internal/preview/path.go
//
// 文件作用与职责边界：
// 定义预览模块共享的哨兵错误、HTTP 路径前缀常量（`/preview/`），
// 以及预览会话令牌路径解析（`ParsePreviewPath`）、相对路径安全清洗（`SanitizeRelPath`）
// 与归档成员路径清洗（`SanitizeArchiveMember`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(token, rel string, ok bool)` 译为三元组 `[token, rel, ok]`；
// - Go 的 `(string, error)` 译为成功返回清洗后路径、失败 `throw Error`（通过 `cause` 保留哨兵错误）。

"use strict";

const path = require("node:path");

const ErrUnsafePath = new Error("preview path is outside the run workspace");
const ErrUnsupportedEntry = new Error("preview archive rejected a non-regular file");
const ErrMissingIndex = new Error("preview source is missing the entry file");
const ErrLimitExceeded = new Error("preview archive exceeded size or file limits");
const ErrInvalidKind = new Error("preview kind is not supported");
const ErrPreviewBusy = new Error("preview archive already in progress");
const ErrPreviewGone = new Error("preview is no longer archiving");
const ErrPreviewNotFound = new Error("preview not found");

const HTTPPathPrefix = "/preview/";
const tokenHexLen = 32;

/**
 * 拼装指定预览会话令牌的基础 URL 路径（`/preview/<token>`）。
 * 使用场景：网关重写前端静态资源基准路径与响应重定向地址。
 *
 * @param {string} token 32 位小写十六进制会话令牌。
 * @returns {string} 预览基础路径。
 */
function PreviewBasePath(token) {
  return HTTPPathPrefix.replace(/\/$/, "") + "/" + token;
}

/**
 * 校验预览会话令牌是否为 32 位小写十六进制字符串。
 *
 * @param {string} token 待校验令牌。
 * @returns {boolean} 是否合法。
 */
function validSessionToken(token) {
  if ((token ?? "").length !== tokenHexLen) {
    return false;
  }
  for (let i = 0; i < token.length; i++) {
    const c = token.charCodeAt(i);
    if ((c < 48 || c > 57) && (c < 97 || c > 102)) {
      return false;
    }
  }
  return true;
}

/**
 * 从 `/preview/{token}/...` 请求路径中提取合法会话令牌与归档内相对路径。
 * 使用场景：预览网关路由分发与静态文件查找。
 *
 * @param {string} raw 原始 HTTP 请求路径。
 * @returns {[string, string, boolean]} 三元组 `[token, rel, ok]`。
 */
function ParsePreviewPath(raw) {
  const cleaned = path.posix.normalize("/" + (raw ?? "").trim());
  const prefix = HTTPPathPrefix.replace(/\/$/, "") + "/";
  if (!cleaned.startsWith(prefix)) {
    return ["", "", false];
  }
  const rest = cleaned.slice(prefix.length);
  const slashIdx = rest.indexOf("/");
  const token = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
  const remainder = slashIdx >= 0 ? rest.slice(slashIdx + 1) : "";
  if (!validSessionToken(token)) {
    return ["", "", false];
  }
  return [token, remainder, true];
}

/**
 * 严格清洗用户或请求传入的相对路径，拒绝空路径、NUL、反斜杠、编码穿越（`%2e`/`%2f`/`%5c`）、绝对路径与 `..` 段。
 * 使用场景：校验预览源码目录、入口文件及网关请求子路径。
 *
 * @param {string} raw 原始相对路径字符串。
 * @returns {string} 规范化后的安全 POSIX 相对路径。
 */
function SanitizeRelPath(raw) {
  const value = (raw ?? "").trim();
  if (value === "") {
    throw new Error(`${ErrUnsafePath.message}: empty path`, { cause: ErrUnsafePath });
  }
  if (value.includes("\x00")) {
    throw new Error(`${ErrUnsafePath.message}: invalid encoding`, { cause: ErrUnsafePath });
  }
  if (value.includes("\\")) {
    throw new Error(`${ErrUnsafePath.message}: backslash is not allowed`, { cause: ErrUnsafePath });
  }
  const replaced = value
    .replace(/%2e/gi, ".")
    .replace(/%2f/gi, "/")
    .replace(/%5c/gi, "/");
  if (replaced !== value) {
    throw new Error(`${ErrUnsafePath.message}: encoded path traversal`, { cause: ErrUnsafePath });
  }
  if (path.posix.isAbsolute(value) || value.startsWith("/")) {
    throw new Error(`${ErrUnsafePath.message}: absolute path`, { cause: ErrUnsafePath });
  }
  for (const part of value.split("/")) {
    if (part === "..") {
      throw new Error(`${ErrUnsafePath.message}: ${raw}`, { cause: ErrUnsafePath });
    }
  }
  const clean = path.posix.normalize(value);
  if (clean === "." || clean === ".." || clean.startsWith("../")) {
    throw new Error(`${ErrUnsafePath.message}: ${raw}`, { cause: ErrUnsafePath });
  }
  for (const part of clean.split("/")) {
    if (part === "" || part === "." || part === "..") {
      throw new Error(`${ErrUnsafePath.message}: ${raw}`, { cause: ErrUnsafePath });
    }
  }
  return clean;
}

/**
 * 清洗 tar 归档成员路径，统一斜杠、去 `./` 前缀并拒绝空路径、目录尾斜杠、NUL、绝对路径及 `..` 穿越。
 * 使用场景：打包与解包静态预览归档时校验成员路径。
 *
 * @param {string} name 原始归档成员路径。
 * @returns {string} 规范化后的安全成员路径。
 */
function SanitizeArchiveMember(name) {
  let cleanName = (name ?? "").replace(/\\/g, "/").trim();
  if (cleanName.startsWith("./")) {
    cleanName = cleanName.slice(2);
  }
  if (cleanName === "" || cleanName.endsWith("/")) {
    throw new Error(`${ErrUnsafePath.message}: empty member`, { cause: ErrUnsafePath });
  }
  if (cleanName.includes("\x00")) {
    throw new Error(`${ErrUnsafePath.message}: NUL in member`, { cause: ErrUnsafePath });
  }
  if (path.posix.isAbsolute(cleanName) || cleanName.startsWith("/")) {
    throw new Error(`${ErrUnsafePath.message}: absolute member`, { cause: ErrUnsafePath });
  }
  const clean = path.posix.normalize(cleanName);
  if (clean === "." || clean === ".." || clean.startsWith("../")) {
    throw new Error(`${ErrUnsafePath.message}: ${name}`, { cause: ErrUnsafePath });
  }
  return clean;
}

module.exports = {
  ErrUnsafePath,
  ErrUnsupportedEntry,
  ErrMissingIndex,
  ErrLimitExceeded,
  ErrInvalidKind,
  ErrPreviewBusy,
  ErrPreviewGone,
  ErrPreviewNotFound,
  HTTPPathPrefix,
  PreviewBasePath,
  ParsePreviewPath,
  SanitizeRelPath,
  SanitizeArchiveMember,
};
