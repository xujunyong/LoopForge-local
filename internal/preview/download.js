// download.js —— 对应 Go 文件：internal/preview/download.go
//
// 文件作用与职责边界：
// 负责将数据库存储的 `tar.zst` 静态预览包无损转换为可下载的临时 ZIP 文件（`Service.prototype.OpenDownload`），
// 保留原始构建产物与相对路径且不注入预览垫片脚本，并在关闭时通过安全临时目录句柄删除临时文件。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(s *Service) OpenDownload(...)` 跨文件方法挂载在 `Service.prototype` 上；
// - Go 的 `archive/tar`、`archive/zip` 与 `github.com/klauspost/compress/zstd` 保留原始包路径 `require`；
// - Go 的 `errors.Join` 译为 `AggregateError` 或收集关闭错误。

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tar = require("archive/tar"); // 对应 Go 标准库 archive/tar
const zip = require("archive/zip"); // 对应 Go 标准库 archive/zip
const zstd = require("github.com/klauspost/compress/zstd"); // 对应 Go 第三方包 github.com/klauspost/compress/zstd
const { PreviewExpired, PreviewDeleted, PreviewDeleting } = require("../domain/preview.js");
const { DefaultMaxFiles, DefaultMaxCompressed, DefaultMaxExpanded, Config } = require("./config.js");
const { ErrUnsupportedEntry, ErrMissingIndex, ErrLimitExceeded, SanitizeArchiveMember } = require("./path.js");
const { Service } = require("./service.js");

const ErrPreviewNotReady = new Error("preview is not ready for download");
const ErrPreviewExpired = new Error("preview has expired or been deleted");

/**
 * 封装临时 ZIP 下载文件，关闭时自动删除临时文件（对应 Go `previewDownload` 结构体）。
 */
class previewDownload {
  /**
   * 创建下载文件句柄包装器。
   *
   * @param {Partial<previewDownload>} [init={}] 可选初始字段值。
   * @returns {previewDownload} 新的 `previewDownload` 实例。
   */
  constructor(init = {}) {
    this.fd = init.fd ?? null;
    this.dir = init.dir ?? "";
    this.name = init.name ?? "";
    this.filePath = init.filePath ?? "";
  }

  /**
   * 关闭文件描述符并删除临时下载 ZIP 文件。
   *
   * @returns {void} 无返回值。
   */
  Close() {
    const errs = [];
    if (this.fd != null) {
      try {
        fs.closeSync(this.fd);
      } catch (err) {
        errs.push(err);
      }
      this.fd = null;
    }
    if (this.filePath) {
      try {
        fs.rmSync(this.filePath, { force: true });
      } catch (err) {
        errs.push(err);
      }
    }
    if (errs.length > 0) {
      throw errs.length === 1 ? errs[0] : new AggregateError(errs, errs.map((e) => e.message).join("; "));
    }
  }
}

/**
 * 将已就绪的预览归档实时转封装为可定位读取的临时 ZIP 文件返回；调用方 `Close()` 时清理临时文件。
 * 使用场景：HTTP 下载预览产物包接口。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {Object} p 预览记录对象（`domain.RunPreview`）。
 * @returns {previewDownload} 可读取的临时 ZIP 下载句柄。
 */
Service.prototype.OpenDownload = function OpenDownload(ctx, p) {
  const { bundleKey } = require("./gateway.js");
  const now = this.clock();
  if (
    p.Status === PreviewExpired ||
    p.Status === PreviewDeleted ||
    p.Status === PreviewDeleting ||
    (p.ExpiresAt != null && p.ExpiresAt.getTime() <= now.getTime())
  ) {
    throw ErrPreviewExpired;
  }
  if (!p.Serveable()) {
    throw ErrPreviewNotReady;
  }
  if (ctx && ctx.aborted) {
    throw ctx.reason ?? new Error("context canceled");
  }
  const [src, obj] = this.store.Open(ctx, bundleKey(p));
  try {
    const limits = this.limits().withDefaults(
      new Config({
        MaxFiles: DefaultMaxFiles,
        MaxCompressed: DefaultMaxCompressed,
        MaxExpanded: DefaultMaxExpanded,
      })
    );
    if (obj.Size > limits.MaxCompressed) {
      throw ErrLimitExceeded;
    }
    const tmpDir = os.tmpdir();
    const name = `agentflow-preview-download-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.zip`;
    const filePath = path.join(tmpDir, name);
    const fd = fs.openSync(filePath, "w+");
    const download = new previewDownload({ fd, dir: tmpDir, name, filePath });
    let ok = false;
    try {
      writeDownloadZIP(ctx, src, p.EntryFile, limits, download);
      try {
        this.repo.MarkPreviewAccessed(p.ID, this.clock());
      } catch {
        // 忽略访问时间更新失败。
      }
      ok = true;
      return download;
    } finally {
      if (!ok) {
        try {
          download.Close();
        } catch {
          // 忽略失败回滚清理异常。
        }
      }
    }
  } finally {
    src.Close();
  }
};

/**
 * 将 `tar.zst` 归档中的普通文件按原始相对路径转写入 `zip.Writer`，不注入任何预览垫片脚本。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {Object} src 归档输入流。
 * @param {string} entryFile 入口文件相对路径。
 * @param {Object} limits 配额限制。
 * @param {Object} dst 目标写入流。
 * @returns {void} 无返回值。
 */
function writeDownloadZIP(ctx, src, entryFile, limits, dst) {
  const dec = zstd.NewReader(new downloadReader(ctx, src), zstd.WithDecoderConcurrency(1));
  try {
    const tr = tar.NewReader(dec);
    const zw = zip.NewWriter(dst);
    const seen = {};
    let seenCount = 0;
    let expanded = 0;
    while (true) {
      if (ctx && ctx.aborted) {
        throw ctx.reason ?? new Error("context canceled");
      }
      const hdr = tr.Next();
      if (hdr == null) {
        break;
      }
      const [name, skip] = downloadEntryName(hdr);
      if (skip) {
        continue;
      }
      if (seen[name]) {
        throw new Error(`duplicate preview file "${name}"`);
      }
      if (seenCount >= limits.MaxFiles || hdr.Size > limits.MaxExpanded - expanded) {
        throw ErrLimitExceeded;
      }
      seen[name] = true;
      seenCount += 1;
      expanded += hdr.Size;
      copyDownloadMember(ctx, zw, tr, name, hdr);
    }
    if (!seen[entryFile]) {
      throw ErrMissingIndex;
    }
    if (typeof dec.Drain === "function") {
      dec.Drain();
    }
    zw.Close();
  } finally {
    dec.Close();
  }
}

/**
 * 校验下载用 tar 成员头：目录跳过，非普通文件或带 `Linkname` 拒绝，普通文件返回清洗后的成员名。
 *
 * @param {Object} hdr `tar.Header` 对象。
 * @returns {[string, boolean]} 二元组 `[sanitizedName, skip]`。
 */
function downloadEntryName(hdr) {
  if (hdr.Typeflag === tar.TypeDir) {
    return ["", true];
  }
  if ((hdr.Typeflag !== tar.TypeReg && hdr.Typeflag !== tar.TypeRegA) || (hdr.Linkname ?? "") !== "") {
    throw ErrUnsupportedEntry;
  }
  const name = SanitizeArchiveMember(hdr.Name);
  return [name, false];
}

/**
 * 将单个普通文件以 Deflate 压缩、0644 权限写入 ZIP，保留原始修改时间并校验复制字节数。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {Object} zw `zip.Writer` 实例。
 * @param {Object} src tar 成员读取流。
 * @param {string} name 成员相对路径。
 * @param {Object} hdr tar 头信息。
 * @returns {void} 无返回值。
 */
function copyDownloadMember(ctx, zw, src, name, hdr) {
  const zh = { Name: name, Method: zip.Deflate, Modified: hdr.ModTime, Mode: 0o644 };
  const member = zw.CreateHeader(zh);
  const reader = new downloadReader(ctx, src);
  const data = reader.ReadAll(hdr.Size);
  const n = member.Write(data);
  if (n !== hdr.Size) {
    throw new Error(`preview file "${name}" size mismatch`);
  }
}

/**
 * 在每次读取前检查 `AbortSignal` 取消状态的读取包装器（对应 Go `downloadReader` 结构体）。
 */
class downloadReader {
  /**
   * 创建带取消感知的读取包装器。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {Object} src 底层读取流。
   * @returns {downloadReader} 新的 `downloadReader` 实例。
   */
  constructor(ctx, src) {
    this.ctx = ctx;
    this.src = src;
  }

  /**
   * 检查上下文取消后从底层流读取数据。
   *
   * @param {Buffer} p 目标缓冲区。
   * @returns {number} 实际读取字节数。
   */
  Read(p) {
    if (this.ctx && this.ctx.aborted) {
      throw this.ctx.reason ?? new Error("context canceled");
    }
    return this.src.Read(p);
  }

  /**
   * 检查上下文取消后读取最多 `size` 字节。
   *
   * @param {number} size 最大字节数。
   * @returns {Buffer} 读取到的字节缓冲区。
   */
  ReadAll(size) {
    if (this.ctx && this.ctx.aborted) {
      throw this.ctx.reason ?? new Error("context canceled");
    }
    return this.src.ReadAll(size);
  }
}

module.exports = {
  ErrPreviewNotReady,
  ErrPreviewExpired,
  previewDownload,
};
