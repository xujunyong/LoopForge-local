// store_db.js —— 对应 Go 文件：internal/preview/store_db.go
//
// 文件作用与职责边界：
// 实现基于数据库（生产 MySQL / 测试 SQLite）的预览归档存储（`DBStore`），
// 按内容寻址校验体积与 SHA-256 后读写 `tar.zst` 二进制块，无需跨 API 实例共享磁盘。
//
// Go 与 JS 语法差异说明：
// - Go 的 `Open` 返回 `(io.ReadSeekCloser, Object, error)`，译为成功返回 `[memBlob, Object]`、失败 `throw Error`；
// - Go 的 `Put` / `Delete` 返回 `error`，译为成功无返回值、失败 `throw Error`。

"use strict";

const crypto = require("node:crypto");

const { ErrPreviewNotFound } = require("./path.js");
const { Object: ObjectMeta, memBlob, ContentKey } = require("./store.js");

/**
 * 基于数据库 `BlobRepository` 的预览归档存储实现（对应 Go `DBStore` 结构体）。
 */
class DBStore {
  /**
   * 创建数据库存储实例。
   *
   * @param {Object | null} [st=null] 实现 `BlobRepository` 契约的仓储对象。
   * @returns {DBStore} 新的 `DBStore` 实例。
   */
  constructor(st = null) {
    this.repo = st;
  }

  /**
   * 读取归档字节流，校验预期大小与 SHA-256 后按内容寻址键写入数据库。
   * 使用场景：本地打包或远程 Runner 上传预览包后持久化归档内容。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} key 调用方传入键名（实际以内容 SHA-256 作为存储键）。
   * @param {Buffer | Object} src 归档字节数据或可读对象。
   * @param {number} size 预期字节大小（`> 0` 时严格校验长度一致）。
   * @param {string} sha256Hex 可选预期 SHA-256 十六进制串（非空时严格校验）。
   * @returns {void} 无返回值。
   */
  Put(ctx, key, src, size, sha256Hex) {
    if (ctx && ctx.aborted) {
      throw ctx.reason ?? new Error("context canceled");
    }
    let data;
    try {
      if (Buffer.isBuffer(src)) {
        data = size > 0 ? src.subarray(0, size + 1) : src;
      } else if (src && typeof src.ReadAll === "function") {
        data = Buffer.from(src.ReadAll(size > 0 ? size + 1 : 0));
      } else if (src && Buffer.isBuffer(src.data)) {
        data = size > 0 ? src.data.subarray(0, size + 1) : src.data;
      } else {
        data = Buffer.from(src ?? "");
      }
    } catch (err) {
      throw new Error(`read preview blob: ${err.message}`, { cause: err });
    }
    if (size > 0 && data.length !== size) {
      throw new Error(`preview object size mismatch: got ${data.length} want ${size}`);
    }
    const got = crypto.createHash("sha256").update(data).digest("hex");
    if ((sha256Hex ?? "") !== "" && got.toLowerCase() !== sha256Hex.toLowerCase()) {
      throw new Error("preview object sha256 mismatch");
    }
    void key;
    this.repo.PutPreviewBlob(ContentKey(got), data);
  }

  /**
   * 按内容寻址键从数据库读取归档二进制块并返回内存读取器与元数据。
   * 使用场景：预览网关或下载接口提取归档文件。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} key 预览归档存储键。
   * @returns {[memBlob, ObjectMeta]} 二元组 `[reader, meta]`。
   */
  Open(ctx, key) {
    if (ctx && ctx.aborted) {
      throw ctx.reason ?? new Error("context canceled");
    }
    const [data, size, ok] = this.repo.PreviewBlob(ContentKey(key));
    if (!ok) {
      throw new Error(`${ErrPreviewNotFound.message}: blob ${key}`, { cause: ErrPreviewNotFound });
    }
    return [new memBlob(data), new ObjectMeta({ Key: key, SHA256: ContentKey(key), Size: size })];
  }

  /**
   * 按内容寻址键从数据库删除预览归档块。
   * 使用场景：预览过期清理且无其他就绪预览引用同一存储键时调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} key 预览归档存储键。
   * @returns {void} 无返回值。
   */
  Delete(ctx, key) {
    if (ctx && ctx.aborted) {
      throw ctx.reason ?? new Error("context canceled");
    }
    this.repo.DeletePreviewBlob(ContentKey(key));
  }
}

/**
 * 创建基于数据库仓储的新 `DBStore` 实例。
 * 使用场景：控制面初始化预览服务存储后端。
 *
 * @param {Object} st 实现 `BlobRepository` 的仓储实例。
 * @returns {DBStore} 新的 `DBStore` 实例。
 */
function NewDBStore(st) {
  return new DBStore(st);
}

module.exports = {
  DBStore,
  NewDBStore,
};
