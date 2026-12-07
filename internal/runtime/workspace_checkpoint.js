/**
 * @file internal/runtime/workspace_checkpoint.js
 * @description 对应 Go 源文件：internal/runtime/workspace_checkpoint.go
 *
 * 职责与边界：
 * 实现工作区检查点（tar.gz 归档）的打包、流式导出、安全恢复、校验与空检查点生成：
 * - 打包时排除运行时控制目录（`.agentflow`）及未受 Git 跟踪的依赖缓存（`node_modules`、`.cache`、`__pycache__`、`.zvec-grep`），
 *   通过 `checkpointGitTracker` 惰性扫描仓内受 Git 跟踪的排除项使其得以保留；
 * - 强制限制压缩后大小、展开后大小与文件总数，并拒绝外部 Git worktree 元数据（常规文件形式的 `.git`）；
 * - 恢复时先解压至临时暂存目录并完整校验 gzip 校验和，再通过原子替换写入目标工作区（拒绝覆盖已有内容的工作区）。
 *
 * 语法差异说明：
 * - `context.Context` 译为 `AbortSignal`；`context.WithTimeout` 译为 `AbortSignal.timeout` 与 `AbortSignal.any` 组合。
 * - Go 多返回值 `(值, error)` 译为成功返回值、失败抛出 `Error`；`(值, bool)` 译为 `[值, boolean]`。
 * - `workspaceCheckpointExpandedMax` 在 Go 中为 `2 << 30`（64 位整型 2 GiB）；JS 位移按 32 位有符号整数运算会溢出，故写为 `2 * 1024 * 1024 * 1024`。
 * - `map[string]bool`、`map[string]*checkpointGitIndex` 译为普通对象 `{}`。
 * - Go 标准库 `archive/tar`、`bytes`、`compress/gzip`、`io`、`io/fs`、`os`、`os/exec`、`path`、`path/filepath` 通过占位 `require` 保留原始调用形状。
 */

"use strict";

const tar = require("archive/tar"); // Go archive/tar（标准库占位引用，保留原始调用形状）
const bytes = require("bytes"); // Go bytes（标准库占位引用，保留原始调用形状）
const gzip = require("compress/gzip"); // Go compress/gzip（标准库占位引用，保留原始调用形状）
const io = require("io"); // Go io（标准库占位引用，保留原始调用形状）
const iofs = require("io/fs"); // Go io/fs（标准库占位引用，保留原始调用形状）
const os = require("os"); // Go os（标准库占位引用，保留原始调用形状）
const exec = require("os/exec"); // Go os/exec（标准库占位引用，保留原始调用形状）
const pathpkg = require("path"); // Go path（标准库占位引用，保留原始调用形状）
const filepath = require("path/filepath"); // Go path/filepath（标准库占位引用，保留原始调用形状）

// 检查点排除执行凭据与可复现依赖缓存。
// 有界归档若无法保存，绝不能授权删除原工作区。
const WorkspaceCheckpointMaxBytes = 12 << 20;

// 内联 RPC 保留原有上限；大归档走有界分块与落盘流，绝不塞入单个大 JSON 或数据库单元格。
const WorkspaceCheckpointArchiveMaxBytes = 512 << 20;
const WorkspaceCheckpointChunkBytes = 4 << 20;
// 对应 Go 的 `2 << 30`（2 GiB）；JS 按位左移受 32 位有符号整数限制会溢出，改用等价乘法常量。
const workspaceCheckpointExpandedMax = 2 * 1024 * 1024 * 1024;
const checkpointGitOutputMaxBytes = 16 << 20;

// 扫描 Git 索引命令的超时时间（15 秒，毫秒数）。
let checkpointGitIndexTimeout = 15 * 1000;

// checkpointRestoreExcludedNames 是恢复归档时绝不允许包含（且打包时绝不采集，即使已提交到仓库）的路径段。
let checkpointRestoreExcludedNames = [".agentflow"];

// checkpointExcludedNames 在打包时跳过，但作为受 Git 跟踪的仓库文件时可保留（checkpointRestoreExcludedNames 除外）。
let checkpointExcludedNames = [...checkpointRestoreExcludedNames, "node_modules", ".cache", "__pycache__", ".zvec-grep"];

/**
 * 判断工作区目录 `root` 在磁盘上是否已包含用户或仓库文件。
 * 不存在的目录、空目录或仅包含平台运行时 `.agentflow` 目录时视为无用户工作区内容。
 *
 * @param {string} root - 工作区目录路径。
 * @returns {boolean} 存在用户或仓库内容时返回 `true`，否则返回 `false`。
 * @throws {Error} 路径存在但不是目录，或读取目录元数据失败时抛出错误。
 */
function WorkspaceDirHasContent(root) {
  let info;
  try {
    info = os.Lstat(root);
  } catch (err) {
    if (os.IsNotExist(err)) {
      return false;
    }
    throw err;
  }
  if (!info.IsDir()) {
    throw new Error("workspace is not a directory");
  }
  const entries = os.ReadDir(root);
  for (const entry of entries) {
    if (entry.Name() === ".agentflow" && entry.IsDir()) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * 检查相对路径中是否包含 `names` 列表中的任意路径段。
 *
 * @param {string} filePath - 待检查路径。
 * @param {string[]} names - 需要匹配的路径段名称列表。
 * @returns {boolean} 命中任意路径段时返回 `true`，否则返回 `false`。
 */
function checkpointPathHasComponent(filePath, names) {
  for (const part of filepath.ToSlash(filePath).split("/")) {
    if (names.includes(part)) {
      return true;
    }
  }
  return false;
}

/**
 * 判断路径是否命中检查点打包排除列表。
 *
 * @param {string} filePath - 待检查路径。
 * @returns {boolean} 命中排除列表时返回 `true`。
 */
function checkpointExcluded(filePath) {
  return checkpointPathHasComponent(filePath, checkpointExcludedNames);
}

/**
 * 判断路径是否命中检查点恢复绝对禁止列表（如 `.agentflow`）。
 *
 * @param {string} filePath - 待检查路径。
 * @returns {boolean} 命中禁止列表时返回 `true`。
 */
function checkpointRestoreExcluded(filePath) {
  return checkpointPathHasComponent(filePath, checkpointRestoreExcludedNames);
}

/**
 * 清洗并校验检查点归档条目路径，拒绝 `.`、绝对路径或尝试向上级目录逃逸的路径。
 *
 * @param {string} filePath - 归档条目原始路径。
 * @returns {string} 清洗后的相对路径。
 * @throws {Error} 路径非法或越界时抛出错误。
 */
function checkpointPath(filePath) {
  const clean = filepath.Clean(filepath.FromSlash(filePath));
  if (clean === "." || filepath.IsAbs(clean) || clean === ".." || clean.startsWith(".." + filepath.Separator)) {
    throw new Error("invalid checkpoint path");
  }
  return clean;
}

/**
 * 将工作区 `root` 打包为内存中的 tar.gz 检查点字节切片（受 `WorkspaceCheckpointMaxBytes` 限制）。
 *
 * @param {string} root - 工作区根目录路径。
 * @returns {Buffer} 压缩后的检查点字节数据。
 * @throws {Error} 打包失败或超出大小限制时抛出错误。
 */
function CreateWorkspaceCheckpoint(root) {
  return CreateWorkspaceCheckpointContext(null, root);
}

/**
 * 在可取消上下文下将工作区 `root` 打包为内存中的 tar.gz 检查点字节切片。
 *
 * @param {AbortSignal | null} ctx - 取消信号；可为 `null`。
 * @param {string} root - 工作区根目录路径。
 * @returns {Buffer} 压缩后的检查点字节数据。
 * @throws {Error} 上下文取消、打包失败或超出 `WorkspaceCheckpointMaxBytes` 时抛出错误。
 */
function CreateWorkspaceCheckpointContext(ctx, root) {
  const buffer = new bytes.Buffer();
  CreateWorkspaceCheckpointToContext(ctx, root, new checkpointBoundedWriter({ writer: buffer, left: WorkspaceCheckpointMaxBytes }));
  return buffer.Bytes();
}

/**
 * 将工作区 `root` 打包为 tar.gz 流并写入目标写入器 `destination`。
 *
 * @param {string} root - 工作区根目录路径。
 * @param {object} destination - 目标写入器（具备 `Write(p)` 方法）。
 * @returns {void} 无返回值。
 * @throws {Error} 打包或写入失败时抛出错误。
 */
function CreateWorkspaceCheckpointTo(root, destination) {
  return CreateWorkspaceCheckpointToContext(null, root, destination);
}

/**
 * 在可取消上下文下将工作区 `root` 打包为 tar.gz 流并写入 `destination`。
 * 遍历期间受压缩后上限、展开后上限与 100000 文件数上限约束，并保留受 Git 跟踪的排除目录内文件。
 *
 * @param {AbortSignal | null} ctx - 取消信号；为 `null` 时按永不取消处理。
 * @param {string} root - 工作区根目录路径。
 * @param {object} destination - 目标写入器（具备 `Write(p)` 方法）。
 * @returns {void} 无返回值。
 * @throws {Error} 目录非法、上下文取消、超出限制、遇到不支持的文件或写入/关闭失败时抛出错误。
 */
function CreateWorkspaceCheckpointToContext(ctx, root, destination) {
  const info = os.Lstat(root);
  if (!info.IsDir()) {
    throw new Error("workspace is not a directory");
  }
  const base = os.OpenRoot(root);
  try {
    const zipped = gzip.NewWriterLevel(
      new checkpointBoundedWriter({ writer: destination, left: WorkspaceCheckpointArchiveMaxBytes }),
      gzip.BestSpeed
    );
    const writer = tar.NewWriter(new checkpointBoundedWriter({ writer: zipped, left: workspaceCheckpointExpandedMax }));
    let expanded = 0;
    let entries = 0;
    const tracker = new checkpointGitTracker({ ctx, root, base });
    let walkErr = null;
    try {
      iofs.WalkDir(base.FS(), ".", function (relPath, entry, err) {
        if (err) {
          throw err;
        }
        if (ctx && ctx.aborted) {
          throw ctx.reason || new Error("context canceled");
        }
        if (relPath === ".") {
          return null;
        }
        if (checkpointExcluded(relPath)) {
          if (checkpointRestoreExcluded(relPath) || !tracker.keeps(relPath, entry.IsDir())) {
            if (entry.IsDir()) {
              return iofs.SkipDir;
            }
            return null;
          }
        }
        entries++;
        if (entries > 100000) {
          throw new Error("workspace checkpoint exceeds file count limit");
        }
        const entryInfo = entry.Info();
        const header = checkpointEntryHeader(base, relPath, entryInfo);
        expanded += header.Size;
        if (expanded > workspaceCheckpointExpandedMax) {
          throw new Error("workspace checkpoint exceeds expanded size limit");
        }
        writer.WriteHeader(header);
        if (filepath.Base(relPath) === ".git" && entryInfo.Mode().IsRegular()) {
          throw new Error(`external Git worktree metadata cannot be checkpointed: ${relPath}`);
        }
        if (entryInfo.Mode().IsRegular()) {
          copyCheckpointFile(base, writer, relPath, header.Size);
        }
        return null;
      });
    } catch (err) {
      walkErr = err;
    }
    let closeTar = null;
    try {
      writer.Close();
    } catch (err) {
      closeTar = err;
    }
    let closeZip = null;
    try {
      zipped.Close();
    } catch (err) {
      closeZip = err;
    }
    if (walkErr !== null) {
      throw walkErr;
    }
    if (closeTar !== null) {
      throw closeTar;
    }
    if (closeZip !== null) {
      throw closeZip;
    }
  } finally {
    base.Close();
  }
}

/**
 * 为单个工作区条目构建 tar 头部：符号链接目标原样记录；拒绝目录、常规文件和符号链接以外的条目；
 * 清空属主与属组字段，使归档不依赖宿主机用户体系。
 *
 * @param {object} base - 对应 Go `*os.Root`，工作区根句柄。
 * @param {string} filePath - 条目相对路径。
 * @param {object} info - 对应 Go `fs.FileInfo`，条目文件信息。
 * @returns {object} 构建好的 `tar.Header` 对象。
 * @throws {Error} 读取符号链接失败、文件类型不受支持或构建头部失败时抛出错误。
 */
function checkpointEntryHeader(base, filePath, info) {
  let link = "";
  if ((info.Mode() & os.ModeSymlink) !== 0) {
    // 符号链接按原样归档，包括仓库检出中可能合法存在的绝对或外部目标。
    // 若拒绝它们，会导致此类工作区无法保存检查点进而永不回收。
    link = base.Readlink(filePath);
  } else if (!info.IsDir() && !info.Mode().IsRegular()) {
    throw new Error(`unsupported checkpoint file: ${filePath}`);
  }
  const header = tar.FileInfoHeader(info, link);
  header.Name = filepath.ToSlash(filePath);
  header.Uid = 0;
  header.Gid = 0;
  header.Uname = "";
  header.Gname = "";
  return header;
}

/**
 * 将 `filePath` 处常规文件的前 `size` 字节流式复制到 `writer`，若复制和关闭同时出错优先上报复制错误。
 *
 * @param {object} base - 对应 Go `*os.Root`，工作区根句柄。
 * @param {object} writer - 目标写入器。
 * @param {string} filePath - 常规文件相对路径。
 * @param {number} size - 待复制字节数。
 * @returns {void} 无返回值。
 * @throws {Error} 打开文件、复制内容或关闭文件失败时抛出错误。
 */
function copyCheckpointFile(base, writer, filePath, size) {
  const file = base.Open(filePath);
  let copyErr = null;
  try {
    io.CopyN(writer, file, size);
  } catch (err) {
    copyErr = err;
  }
  let closeErr = null;
  try {
    file.Close();
  } catch (err) {
    closeErr = err;
  }
  if (copyErr !== null) {
    throw copyErr;
  }
  if (closeErr !== null) {
    throw closeErr;
  }
}

/**
 * 记录单个 Git 仓库中命中排除规则但受 Git 跟踪的文件及祖先目录集合。
 */
class checkpointGitIndex {
  /**
   * 构造 Git 索引缓存对象，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<checkpointGitIndex>} [init={}] - 可选初始字段值。
   */
  constructor(init = {}) {
    /** @type {Record<string, boolean>} 受跟踪的排除文件路径集合 */
    this.files = init.files ?? {};
    /** @type {Record<string, boolean>} 受跟踪排除文件的祖先目录集合 */
    this.dirs = init.dirs ?? {};
  }
}

/**
 * 带容量上限的内存缓冲区，用于安全捕获 `git ls-files` 标准输出，防止超大输出耗尽内存。
 */
class checkpointLimitedBuffer {
  /**
   * 构造有界缓冲区实例，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<checkpointLimitedBuffer>} [init={}] - 可选初始字段值。
   */
  constructor(init = {}) {
    /** @type {object} 底层 bytes.Buffer 实例 */
    this.buf = init.buf ?? new bytes.Buffer();
    /** @type {number} 允许写入的最大字节数 */
    this.limit = init.limit ?? 0;
    /** @type {boolean} 是否已触发溢出 */
    this.overflow = init.overflow ?? false;
  }

  /**
   * 将字节数据 `p` 写入缓冲区；若写入后将超过 `limit`，则标记溢出并抛出错误。
   *
   * @param {Buffer | Uint8Array} p - 待写入字节数据。
   * @returns {number} 实际写入的字节数。
   * @throws {Error} 超出容量上限或底层写入失败时抛出错误。
   */
  Write(p) {
    if (this.buf.Len() + p.length > this.limit) {
      this.overflow = true;
      throw new Error("git output exceeds limit");
    }
    return this.buf.Write(p);
  }
}

/**
 * 按仓库惰性索引工作区 `root` 内命中 `checkpointExcludedNames` 的受 Git 跟踪文件，
 * 使已提交到仓库的资源（如提交入库的 `web/*\/node_modules` 文件）在检查点中得以保留，同时继续跳过未跟踪的依赖安装。
 */
class checkpointGitTracker {
  /**
   * 构造 Git 跟踪索引器，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<checkpointGitTracker>} [init={}] - 可选初始字段值。
   */
  constructor(init = {}) {
    /** @type {AbortSignal | null} 取消信号 */
    this.ctx = init.ctx ?? null;
    /** @type {string} 工作区根目录绝对路径 */
    this.root = init.root ?? "";
    /** @type {object | null} 对应 Go `*os.Root` 的工作区根句柄 */
    this.base = init.base ?? null;
    /** @type {Record<string, boolean>} 目录是否为自包含 Git 仓库的缓存 */
    this.repoFlags = init.repoFlags ?? {};
    /** @type {Record<string, checkpointGitIndex>} 各仓库的跟踪文件索引缓存 */
    this.indexes = init.indexes ?? {};
  }

  /**
   * 判断命中排除规则的相对路径 `rel` 是否因受 Git 跟踪而应当保留在检查点中。
   *
   * @param {string} rel - 相对于工作区根的路径。
   * @param {boolean} isDir - 该路径是否为目录。
   * @returns {boolean} 应保留时返回 `true`，否则返回 `false`。
   */
  keeps(rel, isDir) {
    const [repoRel, ok] = this.findRepo(pathpkg.Dir(filepath.ToSlash(rel)));
    if (!ok) {
      return false;
    }
    const idx = this.repoIndex(repoRel);
    if (idx === null || Object.keys(idx.files).length === 0) {
      return false;
    }
    let repoFile = filepath.ToSlash(rel);
    if (repoRel !== ".") {
      repoFile = repoFile.startsWith(repoRel + "/") ? repoFile.slice((repoRel + "/").length) : repoFile;
    }
    if (isDir) {
      return Boolean(idx.dirs[repoFile] || idx.files[repoFile]);
    }
    return Boolean(idx.files[repoFile]);
  }

  /**
   * 从 `startDir` 向上查找包含自包含 `.git` 目录的最近祖先仓库路径。
   *
   * @param {string} startDir - 起始相对目录（正斜杠风格）。
   * @returns {[string, boolean]} 二元组 `[repoRel, ok]`：`repoRel` 为仓库相对路径，`ok` 表示是否找到。
   */
  findRepo(startDir) {
    if (!this.repoFlags) {
      this.repoFlags = {};
    }
    for (let dir = pathpkg.Clean(startDir); ; dir = pathpkg.Dir(dir)) {
      if (Object.prototype.hasOwnProperty.call(this.repoFlags, dir)) {
        if (this.repoFlags[dir]) {
          return [dir, true];
        }
      } else {
        let gitPath = ".git";
        if (dir !== ".") {
          gitPath = pathpkg.Join(dir, ".git");
        }
        // 子模块与 linked worktree 使用常规文件形式的 .git（引用外部元数据时已被拒绝），
        // 因此此处仅对自包含 .git 目录建索引。
        let isRepo = false;
        try {
          const info = this.base.Lstat(filepath.FromSlash(gitPath));
          isRepo = info.IsDir();
        } catch (_) {
          isRepo = false;
        }
        this.repoFlags[dir] = isRepo;
        if (isRepo) {
          return [dir, true];
        }
      }
      if (dir === "." || dir === "/" || dir === "") {
        return ["", false];
      }
    }
  }

  /**
   * 为指定相对路径的 Git 仓库执行安全的 `git ls-files -z`，缓存其中命中排除规则的受跟踪文件及祖先目录。
   *
   * @param {string} repoRel - 仓库相对于工作区根的路径（根仓库为 `"."`）。
   * @returns {checkpointGitIndex} 该仓库的跟踪文件索引（失败或无命中时返回空索引）。
   */
  repoIndex(repoRel) {
    if (!this.indexes) {
      this.indexes = {};
    }
    if (Object.prototype.hasOwnProperty.call(this.indexes, repoRel)) {
      return this.indexes[repoRel];
    }
    const idx = new checkpointGitIndex();
    this.indexes[repoRel] = idx;
    try {
      const indexInfo = this.base.Lstat(filepath.FromSlash(pathpkg.Join(repoRel, ".git/index")));
      if (!indexInfo.Mode().IsRegular()) {
        return idx;
      }
    } catch (statErr) {
      if (!os.IsNotExist(statErr)) {
        return idx;
      }
    }
    let repoAbs = this.root;
    if (repoRel !== ".") {
      repoAbs = filepath.Join(this.root, filepath.FromSlash(repoRel));
    }
    const timeoutSignal = AbortSignal.timeout(checkpointGitIndexTimeout);
    const cmdCtx = this.ctx ? AbortSignal.any([this.ctx, timeoutSignal]) : timeoutSignal;
    // 固定 git-dir/work-tree 并禁用可执行仓库配置键，与 gitwork.checkoutGit 保持一致，
    // 确保扫描沙箱可控仓库时的安全性。
    const cmd = exec.CommandContext(
      cmdCtx,
      "git",
      "--git-dir=" + filepath.Join(repoAbs, ".git"),
      "--work-tree=" + repoAbs,
      "-c", "safe.directory=*",
      "-c", "core.fsmonitor=",
      "-c", "core.hooksPath=" + os.DevNull,
      "-c", "core.pager=cat",
      "-c", "core.editor=true",
      "-c", "core.askPass=",
      "-c", "credential.helper=",
      "ls-files", "-z", "--"
    );
    cmd.WaitDelay = 1000;
    cmd.Dir = repoAbs;
    const env = [];
    for (const entry of os.Environ()) {
      const eqIdx = entry.indexOf("=");
      const name = eqIdx >= 0 ? entry.slice(0, eqIdx) : entry;
      switch (name) {
        case "GIT_DIR":
        case "GIT_WORK_TREE":
        case "GIT_INDEX_FILE":
        case "GIT_OBJECT_DIRECTORY":
        case "GIT_ALTERNATE_OBJECT_DIRECTORIES":
        case "GIT_COMMON_DIR":
        case "GIT_CONFIG_PARAMETERS":
        case "GIT_CONFIG_COUNT":
          continue;
      }
      env.push(entry);
    }
    cmd.Env = [
      ...env,
      "GIT_CONFIG_NOSYSTEM=1",
      "GIT_CONFIG_GLOBAL=" + os.DevNull,
      "GIT_TERMINAL_PROMPT=0",
      "GIT_OPTIONAL_LOCKS=0",
      "GIT_PAGER=cat",
      "GIT_ASKPASS=",
      "SSH_ASKPASS=",
    ];
    const out = new checkpointLimitedBuffer({ limit: checkpointGitOutputMaxBytes });
    cmd.Stdout = out;
    try {
      cmd.Run();
    } catch (_) {
      return idx;
    }
    if (out.overflow || out.buf.Len() === 0) {
      return idx;
    }
    idx.files = {};
    idx.dirs = {};
    for (const raw of bytes.Split(out.buf.Bytes(), Buffer.from([0]))) {
      if (raw.length === 0) {
        continue;
      }
      const p = filepath.ToSlash(String(raw));
      if (!checkpointExcluded(p) || checkpointRestoreExcluded(p)) {
        continue;
      }
      idx.files[p] = true;
      for (let dir = pathpkg.Dir(p); dir !== "." && dir !== ""; dir = pathpkg.Dir(dir)) {
        if (idx.dirs[dir]) {
          break;
        }
        idx.dirs[dir] = true;
      }
    }
    return idx;
  }
}

/**
 * 检查恢复目标目录 `root` 是否允许被替换为恢复后的工作区。
 * 目标不存在时返回 `false`；目标为空目录（或仅含 `.agentflow`）时返回 `true`；已存在内容或非目录时抛错拒绝覆盖。
 *
 * @param {string} root - 目标工作区目录路径。
 * @returns {boolean} 目标目录已存在且可安全替换时返回 `true`，目标不存在时返回 `false`。
 * @throws {Error} 目标不是目录、已包含工作区内容或读取状态失败时抛出错误。
 */
function ensureReplaceableWorkspaceTarget(root) {
  let info;
  try {
    info = os.Lstat(root);
  } catch (err) {
    if (os.IsNotExist(err)) {
      return false;
    }
    throw err;
  }
  if (!info.IsDir()) {
    throw new Error("workspace already exists; refusing to overwrite");
  }
  const hasContent = WorkspaceDirHasContent(root);
  if (hasContent) {
    throw new Error("workspace already exists; refusing to overwrite");
  }
  return true;
}

/**
 * 将已解压校验完成的暂存目录 `stage` 原子替换到目标工作区路径 `root`。
 *
 * @param {string} stage - 暂存目录路径。
 * @param {string} root - 目标工作区路径。
 * @returns {void} 无返回值。
 * @throws {Error} 目标不可替换或重命名失败时抛出错误。
 */
function replaceRestoredWorkspace(stage, root) {
  return replaceRestoredWorkspaceWithRaceHook(stage, root, null);
}

/**
 * 将暂存目录 `stage` 安全替换为 `root`，并支持在移走原空目录前注入测试竞态钩子 `beforeRename`。
 * 若在移走原目录后二次检查发现其中并发出现了用户内容，会立即回滚恢复原目录并拒绝覆盖。
 *
 * @param {string} stage - 暂存目录路径。
 * @param {string} root - 目标工作区路径。
 * @param {Function | null} beforeRename - 可选竞态测试钩子（移走原目录前调用）。
 * @returns {void} 无返回值。
 * @throws {Error} 目标目录已包含内容、备份创建失败或重命名失败时抛出错误。
 */
function replaceRestoredWorkspaceWithRaceHook(stage, root, beforeRename) {
  const exists = ensureReplaceableWorkspaceTarget(root);
  if (!exists) {
    os.Rename(stage, root);
    return;
  }
  if (beforeRename !== null && beforeRename !== undefined) {
    beforeRename();
  }
  const backupParent = os.MkdirTemp(filepath.Dir(root), ".workspace-replace-");
  try {
    const backup = filepath.Join(backupParent, "prev");
    os.Rename(root, backup);
    let hasContent = false;
    let checkErr = null;
    try {
      hasContent = WorkspaceDirHasContent(backup);
    } catch (err) {
      checkErr = err;
    }
    if (checkErr !== null || hasContent) {
      try {
        os.Rename(backup, root);
      } catch (_) {
        // 回滚失败时保留主错误
      }
      if (checkErr !== null) {
        throw checkErr;
      }
      throw new Error("workspace already exists; refusing to overwrite");
    }
    try {
      os.Rename(stage, root);
    } catch (err) {
      try {
        os.Rename(backup, root);
      } catch (_) {
        // 回滚失败时保留重命名错误
      }
      throw err;
    }
  } finally {
    os.RemoveAll(backupParent);
  }
}

/**
 * 从内存字节切片 `content` 恢复工作区检查点到 `root`（受 `WorkspaceCheckpointMaxBytes` 限制）。
 *
 * @param {string} root - 目标工作区目录路径。
 * @param {Buffer | Uint8Array} content - 检查点 tar.gz 字节数据。
 * @returns {void} 无返回值。
 * @throws {Error} 字节大小非法、归档损坏或目标工作区已存在内容时抛出错误。
 */
function RestoreWorkspaceCheckpoint(root, content) {
  if (!content || content.length === 0 || content.length > WorkspaceCheckpointMaxBytes) {
    throw new Error("invalid workspace checkpoint size");
  }
  return RestoreWorkspaceCheckpointFrom(root, bytes.NewReader(content));
}

/**
 * 从输入流 `source` 解压、校验并原子恢复工作区检查点到目标目录 `root`。
 * 先在同级临时暂存目录展开所有条目并耗尽流以验证 gzip 校验和，全部通过后再原子替换目标目录。
 *
 * @param {string} root - 目标工作区目录路径。
 * @param {object} source - 检查点 tar.gz 读取器（对应 Go `io.Reader`）。
 * @returns {void} 无返回值。
 * @throws {Error} 目标不可替换、归档超限、路径非法、文件数超限、校验和失败或 I/O 出错时抛出错误。
 */
function RestoreWorkspaceCheckpointFrom(root, source) {
  root = filepath.Clean(root);
  ensureReplaceableWorkspaceTarget(root);
  os.MkdirAll(filepath.Dir(root), 0o700);
  const stage = os.MkdirTemp(filepath.Dir(root), ".workspace-restore-");
  try {
    const base = os.OpenRoot(stage);
    try {
      const compressed = new io.LimitedReader({ R: source, N: WorkspaceCheckpointArchiveMaxBytes + 1 });
      const zipped = gzip.NewReader(compressed);
      try {
        const limited = new io.LimitedReader({ R: zipped, N: workspaceCheckpointExpandedMax + 1 });
        const reader = tar.NewReader(limited);
        let expanded = 0;
        /** @type {Record<string, boolean>} */
        const seen = {};
        let seenCount = 0;
        for (;;) {
          let header;
          try {
            header = reader.Next();
          } catch (err) {
            if (err === io.EOF) {
              break;
            }
            throw err;
          }
          const entryPath = checkpointPath(header.Name);
          if (checkpointRestoreExcluded(entryPath) || seen[entryPath]) {
            throw new Error(`invalid checkpoint entry: ${entryPath}`);
          }
          if (seenCount >= 100000) {
            throw new Error("checkpoint exceeds file count limit");
          }
          seen[entryPath] = true;
          seenCount++;
          expanded += header.Size;
          if (header.Size < 0 || expanded > workspaceCheckpointExpandedMax) {
            throw new Error("checkpoint expanded size exceeds limit");
          }
          restoreCheckpointEntry(base, entryPath, header, reader);
        }
        // 在暴露任何恢复文件之前，读尽剩余流以完成 gzip 校验和验证。
        io.Copy(io.Discard, limited);
        if (limited.N === 0 || compressed.N === 0) {
          throw new Error("checkpoint expanded size exceeds limit");
        }
      } finally {
        zipped.Close();
      }
    } finally {
      base.Close();
    }
    replaceRestoredWorkspace(stage, root);
  } finally {
    os.RemoveAll(stage);
  }
}

/**
 * 在暂存根目录 `base` 内将单个已校验的 tar 条目落盘到 `filePath`。
 * 常规文件内容从当前已定位到条目正文处的 `reader` 读取。
 *
 * @param {object} base - 对应 Go `*os.Root`，暂存目录根句柄。
 * @param {string} filePath - 条目相对路径。
 * @param {object} header - 对应 Go `*tar.Header`，条目头部信息。
 * @param {object} reader - 对应 Go `io.Reader`，定位在条目正文处的读取器。
 * @returns {void} 无返回值。
 * @throws {Error} 创建目录、写入文件、创建符号链接失败或遇到不支持的条目类型时抛出错误。
 */
function restoreCheckpointEntry(base, filePath, header, reader) {
  base.MkdirAll(filepath.Dir(filePath), 0o755);
  const mode = header.Mode & 0o777;
  switch (header.Typeflag) {
    case tar.TypeDir:
      base.MkdirAll(filePath, mode);
      return;
    case tar.TypeReg: {
      const file = base.OpenFile(filePath, os.O_WRONLY | os.O_CREATE | os.O_EXCL, mode);
      let writeErr = null;
      try {
        io.CopyN(file, reader, header.Size);
        file.Sync();
      } catch (err) {
        writeErr = err;
      }
      let closeErr = null;
      try {
        file.Close();
      } catch (err) {
        closeErr = err;
      }
      const finalErr = writeErr !== null ? writeErr : closeErr;
      if (finalErr !== null) {
        throw finalErr;
      }
      return;
    }
    case tar.TypeSymlink:
      // 符号链接目标按惰性数据原样恢复，与 git checkout 行为一致。
      // os.Root 会拒绝穿越指向暂存根外部的链接，因此后续条目绝不会通过该链接越界写入。
      base.Symlink(header.Linkname, filePath);
      return;
    default:
      throw new Error("unsupported checkpoint entry");
  }
}

/**
 * 生成一个合法的空 tar.gz 工作区检查点字节切片。
 *
 * @returns {Buffer} 空检查点的 tar.gz 字节数据。
 */
function EmptyWorkspaceCheckpoint() {
  const buffer = new bytes.Buffer();
  const zipped = gzip.NewWriter(buffer);
  const writer = tar.NewWriter(zipped);
  try {
    writer.Close();
  } catch (_) {
    // 忽略空归档关闭错误
  }
  try {
    zipped.Close();
  } catch (_) {
    // 忽略 gzip 关闭错误
  }
  return buffer.Bytes();
}

/**
 * 校验内存中的工作区检查点字节切片是否合法且可完整恢复。
 *
 * @param {Buffer | Uint8Array} content - 检查点字节数据。
 * @returns {void} 无返回值。
 * @throws {Error} 大小非法或解压校验失败时抛出错误。
 */
function ValidateWorkspaceCheckpoint(content) {
  if (!content || content.length === 0 || content.length > WorkspaceCheckpointMaxBytes) {
    throw new Error("invalid workspace checkpoint size");
  }
  return ValidateWorkspaceCheckpointFrom(bytes.NewReader(content));
}

/**
 * 通过向临时目录完整执行一次恢复来校验检查点输入流的完整性与安全性。
 *
 * @param {object} source - 检查点输入流（对应 Go `io.Reader`）。
 * @returns {void} 无返回值。
 * @throws {Error} 临时目录创建失败或检查点内容不合法时抛出错误。
 */
function ValidateWorkspaceCheckpointFrom(source) {
  const temp = os.MkdirTemp("", "workspace-checkpoint-validate-");
  try {
    RestoreWorkspaceCheckpointFrom(filepath.Join(temp, "files"), source);
  } finally {
    os.RemoveAll(temp);
  }
}

/**
 * 有界写入器，同时用于限制内存中压缩字节数与完整 tar 流（含头部与填充）字节数，
 * 确保打包阶段接受的归档必然满足恢复阶段的体积上限。
 */
class checkpointBoundedWriter {
  /**
   * 构造有界写入器实例，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<checkpointBoundedWriter>} [init={}] - 可选初始字段值。
   */
  constructor(init = {}) {
    /** @type {object | null} 下游写入器 */
    this.writer = init.writer ?? null;
    /** @type {number} 剩余允许写入的字节配额 */
    this.left = init.left ?? 0;
  }

  /**
   * 将字节数据 `p` 转发写入下游写入器；若超出剩余配额则拒绝写入并抛出错误。
   *
   * @param {Buffer | Uint8Array} p - 待写入字节数据。
   * @returns {number} 实际写入的字节数。
   * @throws {Error} 超出剩余配额或下游写入失败时抛出错误。
   */
  Write(p) {
    if (p.length > this.left) {
      throw new Error("workspace checkpoint exceeds size limit; keep original workspace");
    }
    const n = this.writer.Write(p);
    this.left -= n;
    return n;
  }
}

module.exports = {
  WorkspaceCheckpointMaxBytes,
  WorkspaceCheckpointArchiveMaxBytes,
  WorkspaceCheckpointChunkBytes,
  workspaceCheckpointExpandedMax,
  checkpointGitIndexTimeout,
  checkpointRestoreExcludedNames,
  checkpointExcludedNames,
  WorkspaceDirHasContent,
  checkpointPathHasComponent,
  checkpointExcluded,
  checkpointRestoreExcluded,
  checkpointPath,
  CreateWorkspaceCheckpoint,
  CreateWorkspaceCheckpointContext,
  CreateWorkspaceCheckpointTo,
  CreateWorkspaceCheckpointToContext,
  checkpointEntryHeader,
  copyCheckpointFile,
  checkpointGitIndex,
  checkpointLimitedBuffer,
  checkpointGitTracker,
  ensureReplaceableWorkspaceTarget,
  replaceRestoredWorkspace,
  replaceRestoredWorkspaceWithRaceHook,
  RestoreWorkspaceCheckpoint,
  RestoreWorkspaceCheckpointFrom,
  restoreCheckpointEntry,
  EmptyWorkspaceCheckpoint,
  ValidateWorkspaceCheckpoint,
  ValidateWorkspaceCheckpointFrom,
  checkpointBoundedWriter,
};
