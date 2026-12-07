/**
 * @file internal/runtime/workspace_edit.js
 * @description 对应 Go 源文件：internal/runtime/workspace_edit.go
 *
 * 职责与边界：
 * 提供工作区文本文件的乐观锁（SHA-256 内容哈希）安全编辑与新建能力：
 * 限制文件大小在 1 MB 以内、必须是有效 UTF-8 且不含空字节、禁止隐藏路径与任何符号链接路径段，
 * 借助 `os.Root` 防止越界写入，并通过同目录临时文件落盘后原子重命名完成覆盖。
 *
 * 语法差异说明：
 * - Go 多返回值 `(值, error)` 译为成功返回值、失败抛出 `Error`；仅 `error` 译为成功返回 `undefined`、失败抛出 `Error`。
 * - `defer` 译为 `try { ... } finally { ... }`。
 * - 字符串字节长度使用 `Buffer.byteLength(content, "utf8")` 以与 Go `len(string)` 一致。
 * - SHA-256 哈希使用 `node:crypto`；`os`、`path/filepath`、`unicode/utf8` 保留 Go 标准库占位引用以维持 1:1 结构对照。
 */

"use strict";

const crypto = require("node:crypto"); // Go crypto/sha256, encoding/hex
const os = require("os"); // Go os（标准库占位引用，保留 os.OpenRoot 等原始调用形状）
const filepath = require("path/filepath"); // Go path/filepath（标准库占位引用，保留原始调用形状）
const utf8 = require("unicode/utf8"); // Go unicode/utf8（标准库占位引用，保留原始调用形状）

/**
 * 计算文本内容 `content` 的 UTF-8 字节 SHA-256 十六进制摘要。
 *
 * @param {string} content - 待计算哈希的文本内容。
 * @returns {string} 64 位小写十六进制 SHA-256 字符串。
 */
function WorkspaceContentSHA(content) {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * 基于乐观锁内容哈希安全编辑或新建工作区内的文本文件，返回写入后的新内容 SHA-256 摘要。
 * 新建文件时调用方必须显式传入 `expected === "missing"`；编辑已有文件时 `expected` 必须与磁盘当前内容哈希一致。
 * 拒绝任何符号链接路径段，并使用 `os.Root` 保证替换操作无法逃逸出工作区。
 *
 * @param {string} root - 工作区根目录路径。
 * @param {string} filePath - 目标文件相对路径。
 * @param {string} content - 待写入的新文本内容（≤ 1 MB、合法 UTF-8、不含空字节）。
 * @param {string} expected - 期望的旧内容 SHA-256 哈希；新建文件时固定传 `"missing"`。
 * @returns {string} 写入成功后新内容的 SHA-256 十六进制摘要。
 * @throws {Error} 内容超限/非法、路径非法、文件版本冲突、原文件为二进制或 I/O 失败时抛出错误。
 */
function WriteWorkspaceFile(root, filePath, content, expected) {
  if (Buffer.byteLength(content, "utf8") > (1 << 20) || !utf8.ValidString(content) || content.includes("\x00")) {
    throw new Error("只支持 1 MB 以内的文本文件");
  }
  const rel = resolveWorkspaceEditPath(root, filePath, expected);
  const base = os.OpenRoot(root);
  try {
    let info;
    try {
      info = base.Stat(rel);
    } catch (err) {
      if (os.IsNotExist(err) && expected === "missing") {
        createWorkspaceFile(base, rel, content);
        return WorkspaceContentSHA(content);
      }
      throw err;
    }
    if (!info.Mode().IsRegular() || info.Size() > (1 << 20)) {
      throw new Error("不是可编辑文本文件");
    }
    const previous = base.ReadFile(rel);
    const previousText = String(previous);
    if (expected === "" || WorkspaceContentSHA(previousText) !== expected) {
      throw new Error("文件内容已变化，请重新读取后再保存");
    }
    if (!utf8.Valid(previous) || previousText.includes("\x00")) {
      throw new Error("二进制文件不可编辑");
    }
    replaceWorkspaceFile(base, root, rel, content, info.Mode().Perm());
    return WorkspaceContentSHA(content);
  } finally {
    base.Close();
  }
}

/**
 * 原子覆盖已有文件：先在 `rel` 同级目录创建临时文件并写入、设置权限与刷盘，
 * 再在 `base` 范围内重命名覆盖 `rel`，最终始终清理临时文件。
 *
 * @param {object} base - 对应 Go `*os.Root`，工作区根句柄。
 * @param {string} root - 工作区根目录路径。
 * @param {string} rel - 目标文件相对于 `root` 的路径。
 * @param {string} content - 待写入的新文本内容。
 * @param {number} perm - 目标文件保留的权限位（对应 Go `os.FileMode`）。
 * @returns {void} 无返回值。
 * @throws {Error} 创建临时文件、设置权限、写入、同步、关闭或重命名失败时抛出错误。
 */
function replaceWorkspaceFile(base, root, rel, content, perm) {
  const f = os.CreateTemp(filepath.Join(root, filepath.Dir(rel)), ".agentflow-edit-*");
  const temp = f.Name();
  try {
    let writeErr = null;
    try {
      f.Chmod(perm);
      f.WriteString(content);
      f.Sync();
    } catch (err) {
      writeErr = err;
    }
    let closeErr = null;
    try {
      f.Close();
    } catch (err) {
      closeErr = err;
    }
    const finalErr = writeErr !== null ? writeErr : closeErr;
    if (finalErr !== null) {
      throw finalErr;
    }
    const tempRel = filepath.Rel(root, temp);
    base.Rename(tempRel, rel);
  } finally {
    os.Remove(temp);
  }
}

/**
 * 将 `filePath` 清洗为工作区相对路径，拒绝绝对路径、越界路径、隐藏路径段及任何符号链接路径段。
 * 当 `expected === "missing"` 时，仅允许最后一级文件名尚不存在，父目录必须已存在。
 *
 * @param {string} root - 工作区根目录路径。
 * @param {string} filePath - 待校验的原始相对路径。
 * @param {string} expected - 期望的旧内容哈希或 `"missing"`。
 * @returns {string} 校验通过后的工作区相对路径。
 * @throws {Error} 路径非法、包含隐藏段、文件或父目录不存在或命中符号链接时抛出错误。
 */
function resolveWorkspaceEditPath(root, filePath, expected) {
  const rel = filepath.Clean(filepath.FromSlash(filePath));
  if (rel === "." || filepath.IsAbs(rel) || rel === ".." || rel.startsWith(".." + filepath.Separator)) {
    throw new Error("invalid workspace path");
  }
  for (const part of filepath.ToSlash(rel).split("/")) {
    if (part.startsWith(".")) {
      throw new Error("隐藏文件不可编辑");
    }
  }
  for (let current = rel; current !== "."; current = filepath.Dir(current)) {
    let info;
    try {
      info = os.Lstat(filepath.Join(root, current));
    } catch (err) {
      if (os.IsNotExist(err) && current === rel && expected === "missing") {
        continue;
      }
      if (os.IsNotExist(err) && current === rel) {
        throw new Error(`文件 ${filepath.ToSlash(rel)} 不存在：新建文件时 expectedSha256 传 "missing"`);
      }
      if (os.IsNotExist(err)) {
        throw new Error(`目录 ${filepath.ToSlash(current)} 不存在：先在终端里 mkdir -p 创建目录，再新建文件`);
      }
      throw err;
    }
    if ((info.Mode() & os.ModeSymlink) !== 0) {
      throw new Error("符号链接不可编辑");
    }
  }
  return rel;
}

/**
 * 以独占创建模式将 `content` 写入尚不存在的新文件；若写入、同步或关闭失败则删除半成品文件。
 *
 * @param {object} base - 对应 Go `*os.Root`，工作区根句柄。
 * @param {string} rel - 新文件相对于工作区根的路径。
 * @param {string} content - 待写入的文本内容。
 * @returns {void} 无返回值。
 * @throws {Error} 文件已存在、写入失败、同步失败或关闭失败时抛出错误。
 */
function createWorkspaceFile(base, rel, content) {
  const f = base.OpenFile(rel, os.O_WRONLY | os.O_CREATE | os.O_EXCL, 0o644);
  let writeErr = null;
  try {
    f.WriteString(content);
    f.Sync();
  } catch (err) {
    writeErr = err;
  }
  let closeErr = null;
  try {
    f.Close();
  } catch (err) {
    closeErr = err;
  }
  const finalErr = writeErr !== null ? writeErr : closeErr;
  if (finalErr !== null) {
    base.Remove(rel);
    throw finalErr;
  }
}

module.exports = {
  WorkspaceContentSHA,
  WriteWorkspaceFile,
  replaceWorkspaceFile,
  resolveWorkspaceEditPath,
  createWorkspaceFile,
};
