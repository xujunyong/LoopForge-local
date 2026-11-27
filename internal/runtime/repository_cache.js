"use strict";

/**
 * @file internal/runtime/repository_cache.js
 * @description 对应 Go 源文件 `internal/runtime/repository_cache.go`。
 * 管理宿主机私有仓库缓存根目录的初始化与读取，判断沙箱驱动是否属于原生进程沙箱，
 * 并按驱动类型向上下文注入仓库缓存路径以加速检出。
 *
 * Go -> JS 语法与结构差异说明：
 * - 单线程 JS 不需要 `sync/atomic.Value`，使用模块级字符串变量 `repositoryCacheRoot` 直接存储。
 * - `syscall.Stat_t` 权限与属主检查通过 Node.js `fs.lstatSync` 返回的 `uid`、`isDirectory()` 与 `mode` 对应实现。
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  SandboxDriverNative,
  SandboxDriverSeatbelt,
  SandboxDriverBwrap,
} = require("../domain/assets.js");
const { WithRepositoryCache } = require("../gitwork/repository_cache.js"); // 待翻译
const { sandboxDriver } = require("./runner.js");

/** 宿主机私有仓库缓存根目录路径（对应 Go `atomic.Value`）。 */
let repositoryCacheRoot = "";

/**
 * 根据工作区根目录在宿主机私有临时目录下初始化按工作区哈希隔离的仓库缓存根目录，
 * 并校验父目录属主与 0700 私有权限。传入空字符串时清空缓存路径。
 *
 * @param {string} workspaceRoot - 工作区根目录路径。
 * @returns {void} 无返回值；路径解析、目录创建或属主权限校验失败时抛出 `Error`。
 */
function SetRepositoryCacheRoot(workspaceRoot) {
  repositoryCacheRoot = "";
  if ((workspaceRoot ?? "").trim() === "") {
    return;
  }
  const workspace = path.resolve(workspaceRoot);
  const uid = typeof process.geteuid === "function" ? process.geteuid() : -1;
  const parent = `/tmp/.loopforge-repository-cache-${uid}`;
  try {
    fs.mkdirSync(parent, { mode: 0o700 });
  } catch (err) {
    if (!err || err.code !== "EEXIST") {
      throw err;
    }
  }
  const info = fs.lstatSync(parent);
  if (uid < 0 || info.uid !== uid || !info.isDirectory() || (info.mode & 0o077) !== 0) {
    throw new Error("repository cache directory must be private and owned by the running user");
  }
  const scope = crypto.createHash("sha256").update(workspace).digest().subarray(0, 16).toString("hex");
  repositoryCacheRoot = path.join(parent, scope);
}

/**
 * 返回由 `SetRepositoryCacheRoot` 选定的宿主机仓库缓存根目录路径。
 *
 * @returns {string} 仓库缓存根目录路径，未配置时返回空字符串 `""`。
 */
function RepositoryCacheRoot() {
  return repositoryCacheRoot;
}

/**
 * 判断指定沙箱驱动是否属于宿主机进程级原生沙箱（`native` / `seatbelt` / `bwrap`）。
 *
 * @param {string} driver - 沙箱驱动名称。
 * @returns {boolean} 属于原生进程沙箱返回 `true`，否则返回 `false`。
 */
function NativeSandboxDriver(driver) {
  switch ((driver ?? "").trim()) {
    case SandboxDriverNative:
    case SandboxDriverSeatbelt:
    case SandboxDriverBwrap:
      return true;
  }
  return false;
}

/**
 * 当目标驱动为原生进程沙箱时，向上下文注入宿主机仓库缓存路径以加速检出；
 * Docker 工作区仍直接从远端拉取，原样返回上下文。
 *
 * @param {object | AbortSignal | null} ctx - 执行上下文。
 * @param {string} driver - 沙箱驱动名称。
 * @returns {object | AbortSignal | null} 可能附带仓库缓存信息的上下文。
 */
function WithRepositoryCacheFor(ctx, driver) {
  if (!NativeSandboxDriver(driver)) {
    return ctx;
  }
  return WithRepositoryCache(ctx, RepositoryCacheRoot());
}

/**
 * 根据给定沙箱实例的驱动类型，向上下文注入宿主机仓库缓存路径。
 *
 * @param {object | AbortSignal | null} ctx - 执行上下文。
 * @param {object | null} sb - 沙箱实例（`Sandbox`）。
 * @returns {object | AbortSignal | null} 可能附带仓库缓存信息的上下文。
 */
function WithRepositoryCacheIn(ctx, sb) {
  if (sb == null) {
    return ctx;
  }
  return WithRepositoryCacheFor(ctx, sandboxDriver(sb));
}

module.exports = {
  SetRepositoryCacheRoot,
  RepositoryCacheRoot,
  NativeSandboxDriver,
  WithRepositoryCacheFor,
  WithRepositoryCacheIn,
};
