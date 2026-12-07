/**
 * @file internal/runtime/workspace_artifacts.js
 * @description 对应 Go 源文件：internal/runtime/workspace_artifacts.go
 *
 * 职责与边界：
 * 将归档的工作区文本产物文件以原子、仅新建（create-only）的方式恢复到工作区目录中：
 * 在写入前校验路径合法性（禁止越界与隐藏路径）、内容大小、UTF-8 编码、空字节与 SHA-256 校验和；
 * 借助 `os.Root` 限制操作边界并跳过已存在目标或包含符号链接/非目录父路径的目标，确保并发 Agent 写入始终优先。
 *
 * 语法差异说明：
 * - Go 多返回值 `(值, error)` 译为成功返回值、失败抛出 `Error`；在 `RestoreMissingWorkspaceArtifacts` 中，
 *   部分恢复后遇到错误时直接抛出 `Error`（遵循统一错误约定）。
 * - `defer base.Close()` 译为 `try { ... } finally { base.Close(); }`。
 * - `sync/atomic.Uint64` 在单线程 JS 中以普通模块级计数器 `artifactTempSequence` 表达。
 * - 字符串字节长度使用 `Buffer.byteLength(str, "utf8")` 以与 Go `len(string)` 一致。
 */

"use strict";

const os = require("os"); // Go os（标准库占位引用，保留 os.OpenRoot 等原始调用形状）
const filepath = require("path/filepath"); // Go path/filepath（标准库占位引用，保留原始调用形状）
const utf8 = require("unicode/utf8"); // Go unicode/utf8（标准库占位引用，保留原始调用形状）

const { WorkspaceCheckpointMaxBytes } = require("./workspace_checkpoint.js"); // 对应 Go 同包常量
const { WorkspaceContentSHA } = require("./workspace_edit.js"); // 对应 Go 同包函数

// 临时文件名自增序号（对应 Go 的 sync/atomic.Uint64，单线程 JS 无需原子操作）。
let artifactTempSequence = 0;

/**
 * 将完整的归档产物文件原子地发布到工作区中（仅补全缺失文件）。
 * 链接操作为仅新建：目标路径上已存在的并发 Agent 写入、文件、目录或符号链接始终优先，不会被覆盖。
 * 禁止将凭据或 Git 元数据（隐藏路径）作为归档输出路径传入。
 *
 * @param {string} root - 工作区根目录路径。
 * @param {Array<import("../domain/runner_workspace.js").WorkspaceArtifactFile>} files - 待恢复的归档产物文件列表。
 * @returns {string[] | null} 实际新恢复的相对路径数组（正斜杠格式）；入参为空时返回 `null`。
 * @throws {Error} 路径非法、隐藏路径、校验和/大小/UTF-8 校验失败或文件系统操作出错时抛出错误。
 */
function RestoreMissingWorkspaceArtifacts(root, files) {
  if (!files || files.length === 0) {
    return null;
  }
  let total = 0;
  for (const f of files) {
    const rel = filepath.Clean(filepath.FromSlash(f.Path));
    if (rel === "." || filepath.IsAbs(rel) || rel === ".." || rel.startsWith(".." + filepath.Separator)) {
      throw new Error(`invalid archived artifact path: ${f.Path}`);
    }
    for (const part of filepath.ToSlash(rel).split("/")) {
      if (part.startsWith(".")) {
        throw new Error(`hidden archived artifact path: ${f.Path}`);
      }
    }
    const contentLen = Buffer.byteLength(f.Content, "utf8");
    total += contentLen;
    if (
      contentLen > (1 << 20) ||
      total > WorkspaceCheckpointMaxBytes ||
      !utf8.ValidString(f.Content) ||
      f.Content.includes("\x00") ||
      f.SHA256 === "" ||
      WorkspaceContentSHA(f.Content) !== f.SHA256
    ) {
      throw new Error(`archived artifact failed validation: ${f.Path}`);
    }
  }
  const base = os.OpenRoot(root);
  try {
    /** @type {string[]} */
    const restored = [];
    for (const f of files) {
      const rel = filepath.Clean(filepath.FromSlash(f.Path));
      let exists = false;
      try {
        base.Lstat(rel);
        exists = true;
      } catch (err) {
        if (!os.IsNotExist(err)) {
          throw err;
        }
      }
      if (exists) {
        continue;
      }
      const parent = filepath.Dir(rel);
      let safe = true;
      for (let current = parent; current !== "."; current = filepath.Dir(current)) {
        let st;
        try {
          st = base.Lstat(current);
        } catch (err) {
          if (os.IsNotExist(err)) {
            continue;
          }
          throw err;
        }
        if ((st.Mode() & os.ModeSymlink) !== 0 || !st.IsDir()) {
          safe = false;
          break;
        }
      }
      if (!safe) {
        continue;
      }
      base.MkdirAll(parent, 0o755);
      // 先在同级目录写入私有临时文件，再通过硬链接发布，不覆盖已有目标。
      // os.Root 会在父目录并发变化时仍将全部操作限制在工作区边界内。
      const temp = stageArchivedArtifact(base, parent, f.Content);
      let linkErr = null;
      try {
        base.Link(temp, rel);
      } catch (err) {
        linkErr = err;
      }
      try {
        base.Remove(temp);
      } catch (_) {
        // 忽略清理临时文件时的错误
      }
      if (linkErr !== null) {
        if (os.IsExist(linkErr)) {
          continue;
        }
        throw linkErr;
      }
      restored.push(filepath.ToSlash(rel));
    }
    return restored;
  } finally {
    base.Close();
  }
}

/**
 * 将归档文件内容写入 `parent` 下的全新私有临时文件（落盘后权限调整为 `0644`），返回其相对于 `base` 的路径。
 * 遇到文件名冲突时最多重试 10 次；任何写入或同步失败都会清理半成品临时文件。
 *
 * @param {object} base - 对应 Go `*os.Root`，限定操作范围的工作区根句柄。
 * @param {string} parent - 相对于工作区根的父目录路径。
 * @param {string} content - 待写入的文本内容。
 * @returns {string} 临时文件相对于 `base` 的路径。
 * @throws {Error} 写入失败、关闭失败或连续 10 次碰撞仍无法创建临时文件时抛出错误。
 */
function stageArchivedArtifact(base, parent, content) {
  for (let attempt = 0; attempt < 10; attempt++) {
    artifactTempSequence += 1;
    const candidate = filepath.Join(parent, `.agentflow-artifact-${os.Getpid()}-${artifactTempSequence}`);
    let out;
    try {
      out = base.OpenFile(candidate, os.O_WRONLY | os.O_CREATE | os.O_EXCL, 0o600);
    } catch (err) {
      if (os.IsExist(err)) {
        continue;
      }
      throw err;
    }
    let writeErr = null;
    try {
      out.WriteString(content);
      out.Chmod(0o644);
      out.Sync();
    } catch (err) {
      writeErr = err;
    }
    let closeErr = null;
    try {
      out.Close();
    } catch (err) {
      closeErr = err;
    }
    const finalErr = writeErr !== null ? writeErr : closeErr;
    if (finalErr !== null) {
      try {
        base.Remove(candidate);
      } catch (_) {
        // 忽略清理失败
      }
      throw finalErr;
    }
    return candidate;
  }
  throw new Error("cannot stage archived artifact");
}

module.exports = {
  RestoreMissingWorkspaceArtifacts,
  stageArchivedArtifact,
};
