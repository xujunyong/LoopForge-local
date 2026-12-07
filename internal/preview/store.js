// store.js —— 对应 Go 文件：internal/preview/store.go
//
// 文件作用与职责边界：
// 定义预览归档存储抽象接口（`Store`）、对象元数据（`Object`）、单次归档配额限制（`Limits`）、
// 归档结果（`Result`）、内存字节块只读包装（`memBlob`）、内容寻址键规范化（`ContentKey`）以及可注入时钟类型。
//
// Go 与 JS 语法差异说明：
// - Go 接口 `Store` 以 JSDoc `@typedef` 表达；结构体译为带 `constructor(init = {})` 的类；
// - Go 的 `time.Time` 译为 `Date`（零值 `null`）。

"use strict";

/**
 * 预览归档存储接口契约（对应 Go `Store` 接口）。
 *
 * @typedef {Object} Store
 * @property {function(AbortSignal | null, string, Object, number, string): void} Put 写入归档二进制对象。
 * @property {function(AbortSignal | null, string): [memBlob, Object]} Open 打开已存储归档并返回可读对象与元数据。
 * @property {function(AbortSignal | null, string): void} Delete 删除指定键对应的归档对象。
 */

/**
 * 打开已存储预览归档时返回的元数据（对应 Go `Object` 结构体）。
 */
class ObjectMeta {
  /**
   * 创建对象元数据实例，按 Go 零值初始化字段。
   *
   * @param {Partial<ObjectMeta>} [init={}] 可选初始字段值。
   * @returns {ObjectMeta} 新的对象元数据实例。
   */
  constructor(init = {}) {
    this.Key = init.Key ?? "";
    this.SHA256 = init.SHA256 ?? "";
    this.Size = init.Size ?? 0;
  }
}

/**
 * 内存字节缓冲区的只读关闭包装（对应 Go `memBlob` 结构体）。
 */
class memBlob {
  /**
   * 创建基于内存 `Buffer` 的只读流包装器。
   *
   * @param {Buffer} data 归档原始字节内容。
   * @returns {memBlob} 新的 `memBlob` 实例。
   */
  constructor(data) {
    this.data = Buffer.isBuffer(data) ? data : Buffer.from(data ?? "");
    this.offset = 0;
  }

  /**
   * 关闭读取器（内存对象为空操作）。
   *
   * @returns {void} 无返回值。
   */
  Close() {
    return;
  }
}

/**
 * 将 SHA-256 十六进制字符串规范化为内容寻址存储键（去空白并转小写）。
 * 使用场景：`DBStore` 与归档服务生成或查询预览对象键。
 *
 * @param {string} sha256Hex SHA-256 十六进制字符串。
 * @returns {string} 规范化后的小写存储键。
 */
function ContentKey(sha256Hex) {
  return (sha256Hex ?? "").trim().toLowerCase();
}

/**
 * 单次静态预览归档的文件数与体积配额限制（对应 Go `Limits` 结构体）；零值字段回退到 `Config`。
 */
class Limits {
  /**
   * 创建归档配额限制对象，按 Go 零值初始化字段。
   *
   * @param {Partial<Limits>} [init={}] 可选初始字段值。
   * @returns {Limits} 新的 `Limits` 实例。
   */
  constructor(init = {}) {
    this.MaxFiles = init.MaxFiles ?? 0;
    this.MaxCompressed = init.MaxCompressed ?? 0;
    this.MaxExpanded = init.MaxExpanded ?? 0;
  }

  /**
   * 用 `Config` 中的默认值补齐当前 `Limits` 中未设置（`<= 0`）的配额字段，返回新副本。
   * 使用场景：打包与校验归档前确定最终生效上限。
   *
   * @param {Object} cfg 预览配置对象（`Config`）。
   * @returns {Limits} 补齐默认值后的 `Limits` 实例。
   */
  withDefaults(cfg) {
    return new Limits({
      MaxFiles: this.MaxFiles <= 0 ? cfg.MaxFiles : this.MaxFiles,
      MaxCompressed: this.MaxCompressed <= 0 ? cfg.MaxCompressed : this.MaxCompressed,
      MaxExpanded: this.MaxExpanded <= 0 ? cfg.MaxExpanded : this.MaxExpanded,
    });
  }
}

/**
 * 静态预览归档成功后的产出摘要（对应 Go `Result` 结构体）。
 */
class Result {
  /**
   * 创建归档结果对象，按 Go 零值初始化字段。
   *
   * @param {Partial<Result>} [init={}] 可选初始字段值。
   * @returns {Result} 新的 `Result` 实例。
   */
  constructor(init = {}) {
    this.StorageKey = init.StorageKey ?? "";
    this.SHA256 = init.SHA256 ?? "";
    this.CompressedSize = init.CompressedSize ?? 0;
    this.ExpandedSize = init.ExpandedSize ?? 0;
    this.FileCount = init.FileCount ?? 0;
    this.EntryFile = init.EntryFile ?? "";
  }
}

/**
 * 返回当前 UTC 时间 `Date` 对象（对应 Go `utcNow`）。
 *
 * @returns {Date} 当前时间对象。
 */
function utcNow() {
  return new Date();
}

module.exports = {
  Object: ObjectMeta,
  memBlob,
  ContentKey,
  Limits,
  Result,
  utcNow,
};
