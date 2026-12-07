/**
 * @file internal/runtime/workspace_checkpoint_transfer.js
 * @description 对应 Go 源文件：internal/runtime/workspace_checkpoint_transfer.go
 *
 * 职责与边界：
 * 实现执行机器侧工作区检查点的状态探测与落盘分块传输协议（`CheckpointTransfers`）：
 * 支持检查点导出（export / read / close）与分块上传恢复（upload / append / commit / close），
 * 通过随机句柄绑定 `runID` 与工作区根目录、限制并发传输数量与单块大小、定时清理 5 分钟不活跃句柄，
 * 并在提交上传时校验整体 SHA-256 后调用 `RestoreWorkspaceCheckpointFrom` 原子恢复工作区。
 * 仅允许经已认证的工作区控制通道调用本协议。
 *
 * 语法差异说明：
 * - `context.Context` 译为 `AbortSignal`；`context.WithTimeout` 译为 `AbortSignal.timeout` 与 `AbortSignal.any` 组合。
 * - `sync.Mutex`（含 `TryLock`）在单线程 JS 中不需要，直接略去。
 * - `time.Time` 译为 `Date`（零值 `null`）；`time.Duration` 译为毫秒数（`5 * 60 * 1000`）。
 * - `map[string]*checkpointTransfer` 译为普通对象 `{}`；JSON 编解码使用 `JSON.stringify` + `Buffer.from(..., "utf8")`。
 * - Go 标准库 `encoding/hex`、`io`、`os`、`path/filepath` 通过占位 `require` 保留原始调用形状；哈希与随机数使用 `node:crypto`。
 */

"use strict";

const crypto = require("node:crypto"); // Go crypto/rand, crypto/sha256
const hex = require("encoding/hex"); // Go encoding/hex（标准库占位引用，保留原始调用形状）
const io = require("io"); // Go io（标准库占位引用，保留原始调用形状）
const os = require("os"); // Go os（标准库占位引用，保留原始调用形状）
const filepath = require("path/filepath"); // Go path/filepath（标准库占位引用，保留原始调用形状）

const {
  RunnerWorkspaceResponse,
  WorkspaceErrorMissing,
  WorkspaceCheckpointTransfer,
  RunnerWorkspaceOperationCheckpointExport,
  RunnerWorkspaceOperationCheckpointUpload,
  RunnerWorkspaceOperationCheckpointClose,
  RunnerWorkspaceOperationCheckpointRead,
  RunnerWorkspaceOperationCheckpointAppend,
  RunnerWorkspaceOperationCheckpointCommit,
} = require("../domain/runner_workspace.js"); // 对应 Go 的 domain 包类型与常量

const {
  WorkspaceDirHasContent,
  WorkspaceCheckpointArchiveMaxBytes,
  WorkspaceCheckpointChunkBytes,
  CreateWorkspaceCheckpointToContext,
  RestoreWorkspaceCheckpointFrom,
} = require("./workspace_checkpoint.js"); // 对应 Go 同包常量与函数

/**
 * 落盘保存不可变导出文件与未完成上传文件的检查点传输管理器。
 * 句柄随机生成、限定于单次运行与工作区根目录、受并发数限制并在闲置后过期。
 */
class CheckpointTransfers {
  /**
   * 构造检查点传输管理器，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<CheckpointTransfers>} [init={}] - 可选初始字段值。
   */
  constructor(init = {}) {
    // Go 的 mu（sync.Mutex）在单线程 JS 中不需要，略去。
    /** @type {Record<string, checkpointTransfer>} 活跃传输句柄映射表 */
    this.items = init.items ?? {};
    /** @type {number} 正在初始化中的传输计数 */
    this.pending = init.pending ?? 0;
  }

  /**
   * 报告当前是否存在活跃或正在初始化中的检查点传输任务。
   *
   * @returns {boolean} 有未结束传输时返回 `true`，否则返回 `false`。
   */
  Active() {
    return Object.keys(this.items).length !== 0 || this.pending !== 0;
  }

  /**
   * 清理在 `now` 时刻已闲置超过 5 分钟的传输句柄并删除其磁盘临时文件。
   *
   * @param {Date} now - 当前时间戳。
   * @returns {void} 无返回值。
   */
  Sweep(now) {
    for (const [id, item] of Object.entries(this.items)) {
      if (item.used !== null && now.getTime() - item.used.getTime() > 5 * 60 * 1000) {
        try {
          item.file.Close();
        } catch (_) {
          // 忽略关闭错误
        }
        removeCheckpointFile(item.file);
        delete this.items[id];
      }
    }
  }

  /**
   * 关闭全部活跃传输句柄并清理对应磁盘临时文件。
   *
   * @returns {void} 无返回值。
   */
  Close() {
    const items = this.items;
    this.items = {};
    for (const item of Object.values(items)) {
      try {
        item.file.Close();
      } catch (_) {
        // 忽略关闭错误
      }
      removeCheckpointFile(item.file);
    }
  }

  /**
   * 处理一条工作区检查点传输控制请求，并在 5 分钟超时保护下返回统一响应信封。
   *
   * @param {AbortSignal | null} ctx - 调用方取消信号；可为 `null`。
   * @param {string} root - 工作区根目录路径。
   * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} req - 工作区控制请求对象。
   * @returns {RunnerWorkspaceResponse} 封装 HTTP 风格状态码、JSON 载荷或错误信息的响应对象。
   */
  Handle(ctx, root, req) {
    const timeoutSignal = AbortSignal.timeout(5 * 60 * 1000);
    const timeoutCtx = ctx ? AbortSignal.any([ctx, timeoutSignal]) : timeoutSignal;
    const response = new RunnerWorkspaceResponse({ Status: 200 });
    let value;
    try {
      value = this.handle(timeoutCtx, root, req);
    } catch (err) {
      response.Status = 409;
      response.Error = err.message;
      if (os.IsNotExist(err)) {
        response.Status = 404;
        response.Code = WorkspaceErrorMissing;
      }
      return response;
    }
    try {
      response.Payload = Buffer.from(JSON.stringify(value), "utf8");
    } catch (err) {
      response.Status = 409;
      response.Error = err.message;
    }
    return response;
  }

  /**
   * 执行具体的检查点传输子操作（export / upload / close / read / append / commit）。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @param {string} root - 工作区根目录路径。
   * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} req - 工作区控制请求对象。
   * @returns {object} 待序列化为 JSON 响应载荷的结果对象。
   * @throws {Error} 参数非法、并发超限、句柄失效/越权、校验失败或 I/O 失败时抛出错误。
   */
  handle(ctx, root, req) {
    this.Sweep(new Date());
    const op = req.Operation;
    const info = req.CheckpointTransfer;
    if (op === RunnerWorkspaceOperationCheckpointExport || op === RunnerWorkspaceOperationCheckpointUpload) {
      if (op === RunnerWorkspaceOperationCheckpointUpload) {
        if (info === null || info.Size <= 0 || info.Size > WorkspaceCheckpointArchiveMaxBytes || info.SHA256.length !== 64) {
          throw new Error("invalid checkpoint upload manifest");
        }
        hex.DecodeString(info.SHA256);
      }
      if (Object.keys(this.items).length + this.pending >= 4) {
        throw new Error("too many checkpoint transfers");
      }
      this.pending++;
      try {
        const f = os.CreateTemp("", "agentflow-checkpoint-");
        let keep = false;
        try {
          const raw = crypto.randomBytes(24);
          const item = new checkpointTransfer({
            runID: req.RunID,
            root,
            file: f,
            mode: op,
            used: new Date(),
          });
          item.info.ID = raw.toString("hex");
          if (op === RunnerWorkspaceOperationCheckpointExport) {
            const hash = crypto.createHash("sha256");
            const hashWriter = {
              Write(data) {
                hash.update(data);
                return data.length;
              },
            };
            CreateWorkspaceCheckpointToContext(ctx, root, new checkpointContextWriter({ ctx, writer: io.MultiWriter(f, hashWriter) }));
            const stat = f.Stat();
            item.info.Size = stat.Size();
            item.info.SHA256 = hash.digest("hex");
          } else {
            item.info.Size = info.Size;
            item.info.SHA256 = info.SHA256;
          }
          item.used = new Date();
          if (!this.items) {
            this.items = {};
          }
          this.items[item.info.ID] = item;
          keep = true;
          return item.info;
        } finally {
          if (!keep) {
            try {
              f.Close();
            } catch (_) {
              // 忽略关闭错误
            }
            removeCheckpointFile(f);
          }
        }
      } finally {
        this.pending--;
      }
    }
    if (info === null) {
      throw new Error("checkpoint transfer is required");
    }
    const item = this.items[info.ID] ?? null;
    if (item === null) {
      throw new Error("checkpoint transfer expired or unavailable");
    }
    if (item.runID !== req.RunID || item.root !== root) {
      throw new Error("checkpoint transfer scope mismatch");
    }
    item.used = new Date();
    const remove = () => {
      delete this.items[info.ID];
      try {
        item.file.Close();
      } catch (_) {
        // 忽略关闭错误
      }
      removeCheckpointFile(item.file);
    };
    switch (op) {
      case RunnerWorkspaceOperationCheckpointClose:
        remove();
        return { closed: true };
      case RunnerWorkspaceOperationCheckpointRead: {
        if (item.mode !== RunnerWorkspaceOperationCheckpointExport || info.Offset < 0 || info.Offset >= item.info.Size) {
          throw new Error("invalid checkpoint read");
        }
        const data = Buffer.alloc(Math.min(WorkspaceCheckpointChunkBytes, item.info.Size - info.Offset));
        item.file.ReadAt(data, info.Offset);
        return new WorkspaceCheckpointTransfer({ ID: info.ID, Offset: info.Offset, Data: data });
      }
      case RunnerWorkspaceOperationCheckpointAppend: {
        const dataLen = info.Data ? info.Data.length : 0;
        if (
          item.mode !== RunnerWorkspaceOperationCheckpointUpload ||
          dataLen === 0 ||
          dataLen > WorkspaceCheckpointChunkBytes ||
          info.Offset !== item.offset ||
          dataLen > item.info.Size - item.offset
        ) {
          throw new Error("invalid checkpoint chunk offset or size");
        }
        const n = item.file.WriteAt(info.Data, item.offset);
        item.offset += n;
        return new WorkspaceCheckpointTransfer({ ID: info.ID, Offset: item.offset });
      }
      case RunnerWorkspaceOperationCheckpointCommit: {
        if (item.mode !== RunnerWorkspaceOperationCheckpointUpload || item.offset !== item.info.Size) {
          throw new Error("incomplete checkpoint upload");
        }
        try {
          item.file.Seek(0, io.SeekStart);
          const hash = crypto.createHash("sha256");
          const hashWriter = {
            Write(data) {
              hash.update(data);
              return data.length;
            },
          };
          io.Copy(hashWriter, new checkpointContextReader({ ctx, reader: item.file }));
          if (hash.digest("hex") !== item.info.SHA256) {
            throw new Error("checkpoint checksum mismatch");
          }
          item.file.Seek(0, io.SeekStart);
          RestoreWorkspaceCheckpointFrom(root, new checkpointContextReader({ ctx, reader: item.file }));
          return { restored: true };
        } finally {
          remove();
        }
      }
    }
    throw new Error("unsupported checkpoint transfer operation");
  }
}

/**
 * 单条检查点传输会话状态（绑定运行 ID、工作区路径、临时文件句柄、元数据与最近活跃时间）。
 */
class checkpointTransfer {
  /**
   * 构造单条传输会话状态，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<checkpointTransfer>} [init={}] - 可选初始字段值。
   */
  constructor(init = {}) {
    // Go 的 mu（sync.Mutex）在单线程 JS 中不需要，略去。
    /** @type {string} 所属运行 ID */
    this.runID = init.runID ?? "";
    /** @type {string} 所属工作区根目录 */
    this.root = init.root ?? "";
    /** @type {string} 传输模式（export 或 upload） */
    this.mode = init.mode ?? "";
    /** @type {object | null} 对应 Go `*os.File` 的磁盘临时文件句柄 */
    this.file = init.file ?? null;
    /** @type {WorkspaceCheckpointTransfer} 传输元数据（ID、总大小、SHA-256 等） */
    this.info = init.info ?? new WorkspaceCheckpointTransfer();
    /** @type {number} 已写入字节偏移量（上传模式使用） */
    this.offset = init.offset ?? 0;
    /** @type {Date | null} 最近一次活跃时间 */
    this.used = init.used ?? null;
  }
}

/**
 * 在不打包归档的前提下探测工作区目录是否存在以及是否为空。
 * 调用方需在所属节点上将该探测与恢复、执行操作互斥隔离。
 *
 * @param {string} root - 工作区根目录路径。
 * @returns {RunnerWorkspaceResponse} 200 返回 `{ exists: true, empty: boolean }`；不存在返回 404；异常返回 409。
 */
function WorkspaceCheckpointStatus(root) {
  let info;
  try {
    info = os.Lstat(root);
  } catch (err) {
    if (os.IsNotExist(err)) {
      return new RunnerWorkspaceResponse({ Status: 404, Code: WorkspaceErrorMissing, Error: err.message });
    }
    return new RunnerWorkspaceResponse({ Status: 409, Error: err.message });
  }
  if (!info.IsDir()) {
    return new RunnerWorkspaceResponse({ Status: 409, Error: "workspace is not a directory" });
  }
  let hasContent;
  try {
    hasContent = WorkspaceDirHasContent(root);
  } catch (err) {
    return new RunnerWorkspaceResponse({ Status: 409, Error: err.message });
  }
  const payload = Buffer.from(JSON.stringify({ exists: true, empty: !hasContent }), "utf8");
  return new RunnerWorkspaceResponse({ Status: 200, Payload: payload });
}

/**
 * 安全删除由 `os.CreateTemp` 在进程临时目录下创建的检查点临时文件。
 * 通过校验文件名前缀、字符集与 `os.Root` 边界约束，确保不会依据客户端句柄误删临时目录之外的任何路径。
 *
 * @param {object | null} file - 对应 Go `*os.File` 的临时文件句柄。
 * @returns {void} 无返回值。
 */
function removeCheckpointFile(file) {
  if (file === null || file === undefined) {
    return;
  }
  const name = filepath.Clean(file.Name());
  const base = filepath.Base(name);
  if (!checkpointTempBase(base)) {
    return;
  }
  let temp;
  try {
    temp = filepath.Abs(os.TempDir());
  } catch (_) {
    return;
  }
  let rel;
  try {
    rel = filepath.Rel(temp, name);
  } catch (_) {
    return;
  }
  if (rel !== base || !filepath.IsLocal(rel)) {
    return;
  }
  let root;
  try {
    root = os.OpenRoot(temp);
  } catch (_) {
    return;
  }
  try {
    try {
      root.Remove(base);
    } catch (_) {
      // 忽略删除错误
    }
  } finally {
    root.Close();
  }
}

/**
 * 校验文件名是否为合法的检查点临时文件名（前缀为 `agentflow-checkpoint-` 且后缀仅含 ASCII 字母数字）。
 *
 * @param {string} base - 单级文件名。
 * @returns {boolean} 符合命名规范时返回 `true`，否则返回 `false`。
 */
function checkpointTempBase(base) {
  if (!base.startsWith("agentflow-checkpoint-")) {
    return false;
  }
  const rest = base.slice("agentflow-checkpoint-".length);
  if (rest === "" || !filepath.IsLocal(base) || filepath.Base(base) !== base) {
    return false;
  }
  for (let i = 0; i < rest.length; i++) {
    const code = rest.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isLower = code >= 97 && code <= 122;
    const isUpper = code >= 65 && code <= 90;
    if (!isDigit && !isLower && !isUpper) {
      return false;
    }
  }
  return true;
}

/**
 * 每次写入前检查取消信号的写入器包装类。
 */
class checkpointContextWriter {
  /**
   * 构造带取消检查的写入器，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<checkpointContextWriter>} [init={}] - 可选初始字段值。
   */
  constructor(init = {}) {
    /** @type {AbortSignal | null} 取消信号 */
    this.ctx = init.ctx ?? null;
    /** @type {object | null} 下游写入器 */
    this.writer = init.writer ?? null;
  }

  /**
   * 若上下文未取消则将 `data` 转发写入下游写入器；若已取消则抛出取消错误。
   *
   * @param {Buffer | Uint8Array} data - 待写入字节数据。
   * @returns {number} 实际写入的字节数。
   * @throws {Error} 上下文已取消或下游写入失败时抛出错误。
   */
  Write(data) {
    if (this.ctx && this.ctx.aborted) {
      throw this.ctx.reason || new Error("context canceled");
    }
    return this.writer.Write(data);
  }
}

/**
 * 每次读取前检查取消信号的读取器包装类。
 */
class checkpointContextReader {
  /**
   * 构造带取消检查的读取器，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<checkpointContextReader>} [init={}] - 可选初始字段值。
   */
  constructor(init = {}) {
    /** @type {AbortSignal | null} 取消信号 */
    this.ctx = init.ctx ?? null;
    /** @type {object | null} 下游读取器 */
    this.reader = init.reader ?? null;
  }

  /**
   * 若上下文未取消则从下游读取器读取数据到 `data`；若已取消则抛出取消错误。
   *
   * @param {Buffer | Uint8Array} data - 目标读取缓冲区。
   * @returns {number} 实际读取的字节数。
   * @throws {Error} 上下文已取消或下游读取失败时抛出错误。
   */
  Read(data) {
    if (this.ctx && this.ctx.aborted) {
      throw this.ctx.reason || new Error("context canceled");
    }
    return this.reader.Read(data);
  }
}

module.exports = {
  CheckpointTransfers,
  checkpointTransfer,
  WorkspaceCheckpointStatus,
  removeCheckpointFile,
  checkpointTempBase,
  checkpointContextWriter,
  checkpointContextReader,
};
