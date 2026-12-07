// archive.js —— 对应 Go 文件：internal/preview/archive.go
//
// 文件作用与职责边界：
// 实现静态预览目录的规范化 `tar.zst` 归档打包（`ArchiveDir`）、远程上传归档校验（`InspectTarZst`）、
// 原子解压（`ExtractTarZst`）、内存按成员提取（`ReadTarZstMember`）以及客户端路由 History API 探测（`UsesHistoryAPI`）。
// 全程拒绝符号链接、硬链接、设备/FIFO/Socket 文件，且不调用外部 `tar` 命令。
//
// Go 与 JS 语法差异说明：
// - Go 的 `archive/tar` 与第三方包 `github.com/klauspost/compress/zstd` 保留原始包路径 `require`，不编造桩实现；
// - Go 的 `(Result, error)` / `(bool, error)` / `([]byte, error)` 译为成功返回值、失败 `throw Error`；
// - Go 的 `defer` 清理译为 `try ... finally`。

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const tar = require("archive/tar"); // 对应 Go 标准库 archive/tar
const zstd = require("github.com/klauspost/compress/zstd"); // 对应 Go 第三方包 github.com/klauspost/compress/zstd
const {
  ErrUnsafePath,
  ErrUnsupportedEntry,
  ErrMissingIndex,
  ErrLimitExceeded,
  SanitizeRelPath,
  SanitizeArchiveMember,
} = require("./path.js");
const { ContentKey, Result } = require("./store.js");

const tarEpoch = 0;

/**
 * 归档扫描收集到的单个普通文件条目（对应 Go `fileEntry` 结构体）。
 */
class fileEntry {
  /**
   * 创建文件条目对象，按 Go 零值初始化字段。
   *
   * @param {Partial<fileEntry>} [init={}] 可选初始字段值。
   * @returns {fileEntry} 新的 `fileEntry` 实例。
   */
  constructor(init = {}) {
    this.abs = init.abs ?? "";
    this.name = init.name ?? "";
    this.mode = init.mode ?? 0;
    this.size = init.size ?? 0;
  }
}

/**
 * 写入字节数计数与上限拦截包装器（对应 Go `countWriter` 结构体）。
 */
class countWriter {
  /**
   * 创建计数写入器。
   *
   * @param {Partial<countWriter>} [init={}] 可选初始字段值。
   * @returns {countWriter} 新的 `countWriter` 实例。
   */
  constructor(init = {}) {
    this.w = init.w ?? null;
    this.n = init.n ?? 0;
    this.limit = init.limit ?? 0;
  }

  /**
   * 向底层写入器写入字节块并在超过 `limit` 时抛出 `ErrLimitExceeded`。
   *
   * @param {Buffer} p 待写入字节缓冲区。
   * @returns {number} 实际写入字节数。
   */
  Write(p) {
    if (this.limit > 0 && this.n + p.length > this.limit) {
      throw new Error(`${ErrLimitExceeded.message}: compressed size`, { cause: ErrLimitExceeded });
    }
    const n = this.w.Write(p);
    this.n += n;
    return n;
  }
}

/**
 * 将位于 `workspace` 内的 `sourcePath` 目录打包为规范化 `tar.zst` 写入 `dst`，
 * 拒绝符号链接、硬链接及特殊文件，校验入口文件存在与体积/文件数上限。
 * 使用场景：本地预览归档与 Runner 预览归档任务打包产物目录。
 *
 * @param {string} workspace 运行工作区根目录路径。
 * @param {string} sourcePath 相对工作区的静态产物目录路径。
 * @param {string} indexFile 相对 `sourcePath` 的入口文件路径（如 `index.html`）。
 * @param {Object} limits 归档限制配置（`Limits`）。
 * @param {Object} dst 目标写入流（`io.Writer`）。
 * @returns {Result} 归档结果摘要（存储键、SHA-256、压缩与解压体积、文件数、入口文件）。
 */
function ArchiveDir(workspace, sourcePath, indexFile, limits, dst) {
  const absWorkspace = path.resolve(workspace);
  const rel = SanitizeRelPath(sourcePath);
  const cleanIndex = SanitizeRelPath(indexFile);
  const root = path.join(absWorkspace, ...rel.split("/"));
  let info;
  try {
    info = fs.lstatSync(root);
  } catch (err) {
    throw new Error(`open preview source: ${err.message}`, { cause: err });
  }
  if (!info.isDirectory()) {
    throw new Error(`preview source "${rel}" is not a directory`);
  }
  rejectSpecial(root, info);

  const [entries, expanded] = collectRegularFiles(absWorkspace, root, limits);
  if (!containsIndex(entries, cleanIndex)) {
    throw new Error(`${ErrMissingIndex.message}: ${cleanIndex}`, { cause: ErrMissingIndex });
  }
  const [sum, compressed] = writeTarZst(dst, entries, limits.MaxCompressed);
  return new Result({
    StorageKey: ContentKey(sum),
    SHA256: sum,
    CompressedSize: compressed,
    ExpandedSize: expanded,
    FileCount: entries.length,
    EntryFile: cleanIndex,
  });
}

/**
 * 将已排序的普通文件条目流式打包为 `tar.zst` 写入 `dst`，返回压缩流的十六进制 SHA-256 与压缩字节数。
 *
 * @param {Object} dst 目标写入流。
 * @param {fileEntry[]} entries 已排序的文件条目列表。
 * @param {number} maxCompressed 压缩流字节上限（`> 0` 时生效）。
 * @returns {[string, number]} 二元组 `[sha256Hex, compressedBytes]`。
 */
function writeTarZst(dst, entries, maxCompressed) {
  const hash = crypto.createHash("sha256");
  const multi = {
    Write(p) {
      hash.update(p);
      return dst.Write(p);
    },
  };
  const counter = new countWriter({ w: multi, limit: maxCompressed });
  let enc;
  try {
    enc = zstd.NewWriter(counter, zstd.WithEncoderLevel(zstd.SpeedDefault));
  } catch (err) {
    throw new Error(`zstd encoder: ${err.message}`, { cause: err });
  }
  const tw = tar.NewWriter(enc);
  try {
    for (const item of entries) {
      writeTarFile(tw, item);
    }
    tw.Close();
    enc.Close();
  } catch (err) {
    try {
      tw.Close();
    } catch {
      // 忽略关闭次生错误。
    }
    try {
      enc.Close();
    } catch {
      // 忽略关闭次生错误。
    }
    throw err;
  }
  return [hash.digest("hex"), counter.n];
}

/**
 * 递归遍历 `root` 收集所有合法普通文件条目，按路径字典序排序并累计解压体积。
 *
 * @param {string} workspace 工作区绝对路径。
 * @param {string} root 预览源目录绝对路径。
 * @param {Object} limits 归档配额限制。
 * @returns {[fileEntry[], number]} 二元组 `[entries, expandedBytes]`。
 */
function collectRegularFiles(workspace, root, limits) {
  const entries = [];
  let expanded = 0;

  const walk = (currentDir) => {
    const dirEntries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const d of dirEntries) {
      const abs = path.join(currentDir, d.name);
      const info = fs.lstatSync(abs);
      rejectSpecial(abs, info);
      const rel = path.relative(root, abs).replace(/\\/g, "/");
      if (rel === ".") {
        continue;
      }
      SanitizeArchiveMember(rel);
      if (info.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!info.isFile()) {
        throw new Error(`${ErrUnsupportedEntry.message}: ${rel}`, { cause: ErrUnsupportedEntry });
      }
      checkTarFileCount(entries.length + 1, limits);
      expanded += info.size;
      checkExpandedSize(expanded, limits);
      const wsRel = path.relative(workspace, abs);
      if (wsRel === ".." || wsRel.startsWith(".." + path.sep) || path.isAbsolute(wsRel)) {
        throw new Error(`${ErrUnsafePath.message}: ${rel}`, { cause: ErrUnsafePath });
      }
      entries.push(new fileEntry({ abs, name: rel, mode: info.mode, size: info.size }));
    }
  };

  walk(root);
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return [entries, expanded];
}

/**
 * 判断收集到的条目列表中是否包含指定入口文件。
 *
 * @param {fileEntry[]} entries 文件条目列表。
 * @param {string} indexFile 入口文件相对路径。
 * @returns {boolean} 是否包含入口文件。
 */
function containsIndex(entries, indexFile) {
  return entries.some((item) => item.name === indexFile);
}

/**
 * 将单个普通文件以规范化头信息（固定 epoch、0644/0755 权限、匿名 uid/gid）写入 `tar.Writer`。
 *
 * @param {Object} tw `tar.Writer` 实例。
 * @param {fileEntry} item 待写入文件条目。
 * @returns {void} 无返回值。
 */
function writeTarFile(tw, item) {
  const data = fs.readFileSync(item.abs);
  const mode = (item.mode & 0o111) !== 0 ? 0o755 : 0o644;
  const hdr = {
    Typeflag: tar.TypeReg,
    Name: item.name,
    Mode: mode,
    Size: item.size,
    ModTime: new Date(tarEpoch * 1000),
    Uid: 0,
    Gid: 0,
    Uname: "",
    Gname: "",
    Format: tar.FormatUSTAR,
  };
  try {
    tw.WriteHeader(hdr);
  } catch {
    hdr.Format = tar.FormatPAX;
    tw.WriteHeader(hdr);
  }
  const n = tw.Write(data);
  if (n !== item.size) {
    throw new Error(`preview file ${item.name} changed during archive`);
  }
}

/**
 * 拒绝符号链接、设备/FIFO/Socket 特殊文件以及多硬链接普通文件。
 *
 * @param {string} targetPath 文件路径。
 * @param {fs.Stats} info `fs.lstatSync` 返回的文件信息。
 * @returns {void} 无返回值。
 */
function rejectSpecial(targetPath, info) {
  if (info.isSymbolicLink()) {
    throw new Error(`${ErrUnsupportedEntry.message}: symlink ${targetPath}`, { cause: ErrUnsupportedEntry });
  }
  if (info.isBlockDevice() || info.isCharacterDevice() || info.isFIFO() || info.isSocket()) {
    throw new Error(`${ErrUnsupportedEntry.message}: special file ${targetPath}`, { cause: ErrUnsupportedEntry });
  }
  if (info.isDirectory()) {
    return;
  }
  if (typeof info.nlink === "number" && info.nlink > 1) {
    throw new Error(`${ErrUnsupportedEntry.message}: hardlink ${targetPath}`, { cause: ErrUnsupportedEntry });
  }
}

/**
 * 校验 Runner 上传的 `tar.zst` 归档合法性（压缩大小、文件数、解压大小、禁止链接、入口文件存在）并计算内容摘要。
 * 使用场景：`Service.AcceptUpload` 入库前全量核验上传包。
 *
 * @param {Object} src 归档输入流（`io.Reader`）。
 * @param {string} indexFile 期望存在的入口文件相对路径。
 * @param {Object} limits 归档配额限制。
 * @returns {Result} 校验通过后的归档结果摘要。
 */
function InspectTarZst(src, indexFile, limits) {
  const cleanIndex = SanitizeRelPath(indexFile);
  const hash = crypto.createHash("sha256");
  const counter = new countWriter({
    w: {
      Write(p) {
        hash.update(p);
        return p.length;
      },
    },
    limit: limits.MaxCompressed,
  });
  const dec = zstd.NewReader({ src, tee: counter });
  try {
    const tr = tar.NewReader(dec);
    let files = 0;
    let expanded = 0;
    let found = false;
    while (true) {
      const hdr = tr.Next();
      if (hdr == null) {
        break;
      }
      const [name, skip] = tarRegularMember(hdr);
      if (skip) {
        continue;
      }
      if ((hdr.Linkname ?? "") !== "") {
        throw new Error(`${ErrUnsupportedEntry.message}: link ${name}`, { cause: ErrUnsupportedEntry });
      }
      files += 1;
      checkTarFileCount(files, limits);
      expanded += hdr.Size;
      checkExpandedSize(expanded, limits);
      const copied = tr.Discard(hdr.Size + 1);
      if (copied !== hdr.Size) {
        throw new Error(`tar member ${name} size mismatch`);
      }
      if (name === cleanIndex) {
        found = true;
      }
    }
    if (typeof dec.Drain === "function") {
      dec.Drain();
    }
    if (!found) {
      throw new Error(`${ErrMissingIndex.message}: ${cleanIndex}`, { cause: ErrMissingIndex });
    }
    const sum = hash.digest("hex");
    return new Result({
      StorageKey: ContentKey(sum),
      SHA256: sum,
      CompressedSize: counter.n,
      ExpandedSize: expanded,
      FileCount: files,
      EntryFile: cleanIndex,
    });
  } finally {
    dec.Close();
  }
}

/**
 * 将已校验的 `tar.zst` 归档解压到临时目录并在全部成功后原子替换目标目录 `dest`。
 * 使用场景：需要将预览归档物化到本地目录时调用。
 *
 * @param {Object} src 归档输入流。
 * @param {string} dest 目标解压目录路径。
 * @param {Object} limits 归档配额限制。
 * @returns {void} 无返回值。
 */
function ExtractTarZst(src, dest, limits) {
  const parent = path.dirname(dest);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const tmp = fs.mkdtempSync(path.join(parent, "expand-"));
  try {
    const dec = zstd.NewReader(src);
    try {
      const tr = tar.NewReader(dec);
      let files = 0;
      let expanded = 0;
      while (true) {
        const hdr = tr.Next();
        if (hdr == null) {
          break;
        }
        const [name, skip] = tarRegularMember(hdr);
        if (skip) {
          continue;
        }
        files += 1;
        checkTarFileCount(files, limits);
        expanded += hdr.Size;
        checkExpandedSize(expanded, limits);
        extractTarMember(tr, tmp, name, hdr.Size);
      }
    } finally {
      dec.Close();
    }
    try {
      fs.rmSync(dest, { recursive: true, force: true });
    } catch {
      // 忽略旧目录删除失败。
    }
    fs.renameSync(tmp, dest);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // 若已成功 rename，此处静默忽略。
    }
  }
}

/**
 * 将单个清洗后的普通成员以独占新建方式写入 `root/name`，并校验写入字节数与头声明一致。
 *
 * @param {Object} r 成员读取流（`tar.Reader`）。
 * @param {string} root 临时解压根目录。
 * @param {string} name 已清洗的成员相对路径。
 * @param {number} size 预期字节大小。
 * @returns {void} 无返回值。
 */
function extractTarMember(r, root, name, size) {
  const full = path.join(root, ...name.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o755 });
  const fd = fs.openSync(full, "wx", 0o644);
  try {
    const data = r.ReadAll(size);
    fs.writeFileSync(fd, data);
    if (data.length !== size) {
      throw new Error(`extracted ${name} size mismatch`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 校验单个 tar 成员头：目录条目返回跳过，非普通文件拒绝，普通文件返回清洗后的成员名。
 *
 * @param {Object} hdr `tar.Header` 对象。
 * @returns {[string, boolean]} 二元组 `[sanitizedName, skip]`。
 */
function tarRegularMember(hdr) {
  switch (hdr.Typeflag) {
    case tar.TypeDir:
      return ["", true];
    case tar.TypeReg:
    case tar.TypeRegA:
      break;
    default:
      throw new Error(`${ErrUnsupportedEntry.message}: tar type ${hdr.Typeflag}`, { cause: ErrUnsupportedEntry });
  }
  const name = SanitizeArchiveMember(hdr.Name);
  return [name, false];
}

/**
 * 校验已扫描普通文件数量是否超过 `limits.MaxFiles`。
 *
 * @param {number} files 当前累计文件数。
 * @param {Object} limits 配额限制。
 * @returns {void} 无返回值。
 */
function checkTarFileCount(files, limits) {
  if (limits.MaxFiles > 0 && files > limits.MaxFiles) {
    throw new Error(`${ErrLimitExceeded.message}: more than ${limits.MaxFiles} files`, { cause: ErrLimitExceeded });
  }
}

/**
 * 校验已扫描解压总字节数是否超过 `limits.MaxExpanded`。
 *
 * @param {number} expanded 当前累计解压字节数。
 * @param {Object} limits 配额限制。
 * @returns {void} 无返回值。
 */
function checkExpandedSize(expanded, limits) {
  if (limits.MaxExpanded > 0 && expanded > limits.MaxExpanded) {
    throw new Error(`${ErrLimitExceeded.message}: expanded size`, { cause: ErrLimitExceeded });
  }
}

/**
 * 从压缩的 `tar.zst` 流中按名提取单个普通文件到内存，不向磁盘落盘其余文件。
 * 使用场景：预览网关实时响应静态文件请求。
 *
 * @param {Object} src 归档输入流。
 * @param {string} name 目标成员相对路径。
 * @param {Object} limits 归档配额限制。
 * @returns {Buffer} 提取到的文件字节内容。
 */
function ReadTarZstMember(src, name, limits) {
  const want = SanitizeArchiveMember(name);
  const dec = zstd.NewReader(src);
  try {
    const tr = tar.NewReader(dec);
    let files = 0;
    while (true) {
      const hdr = tr.Next();
      if (hdr == null) {
        break;
      }
      const [member, skip] = tarRegularMember(hdr);
      if (skip) {
        continue;
      }
      files += 1;
      checkTarFileCount(files, limits);
      if (member !== want) {
        tr.Discard(hdr.Size + 1);
        continue;
      }
      checkExpandedSize(hdr.Size, limits);
      const body = tr.ReadAll(hdr.Size + 1);
      if (body.length !== hdr.Size) {
        throw new Error(`extracted ${member} size mismatch`);
      }
      return body;
    }
  } finally {
    dec.Close();
  }
  const notExist = new Error("file does not exist");
  notExist.code = "ENOENT";
  throw notExist;
}

const historyCalls = [Buffer.from("pushState", "utf8"), Buffer.from("replaceState", "utf8")];

/**
 * 扫描归档内的 `.js`/`.mjs`/`.cjs`/`.html`/`.htm` 文件，判断是否调用了 `history.pushState` 或 `replaceState`（客户端路由特征）。
 * 使用场景：预览网关决定是否启用 History 垫片的路由启动拦截模式。
 *
 * @param {Object} src 归档输入流。
 * @param {Object} limits 归档配额限制。
 * @returns {boolean} 归档是否使用了 History API。
 */
function UsesHistoryAPI(src, limits) {
  const dec = zstd.NewReader(src);
  try {
    const tr = tar.NewReader(dec);
    let files = 0;
    while (true) {
      const hdr = tr.Next();
      if (hdr == null) {
        return false;
      }
      if (hdr.Typeflag !== tar.TypeReg && hdr.Typeflag !== tar.TypeRegA) {
        continue;
      }
      files += 1;
      checkTarFileCount(files, limits);
      const ext = path.posix.extname(hdr.Name).toLowerCase();
      if (ext !== ".js" && ext !== ".mjs" && ext !== ".cjs" && ext !== ".html" && ext !== ".htm") {
        continue;
      }
      if (containsAny(tr, hdr.Size, historyCalls)) {
        return true;
      }
    }
  } finally {
    dec.Close();
  }
}

/**
 * 按滑动重叠窗口扫描读取流，判断其中是否出现任一目标字节子串。
 *
 * @param {Object} r 读取流。
 * @param {number} maxBytes 最多读取的字节数。
 * @param {Buffer[]} needles 目标字节模式数组。
 * @returns {boolean} 是否命中任一模式。
 */
function containsAny(r, maxBytes, needles) {
  const body = r.ReadAll(maxBytes);
  for (const needle of needles) {
    if (body.includes(needle)) {
      return true;
    }
  }
  return false;
}

module.exports = {
  countWriter,
  ArchiveDir,
  InspectTarZst,
  ExtractTarZst,
  ReadTarZstMember,
  UsesHistoryAPI,
};
