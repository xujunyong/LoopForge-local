// assistant_attachment_sweep.js —— 对应 Go 文件：internal/httpapi/assistant_attachment_sweep.go
//
// 文件作用与职责边界：
// 实现已删除对话附件的后台延迟垃圾回收：
// 删除对话时将消息引用的附件以 `<owner>-<id>` 空标记文件写入持久化队列目录（`queueConversationAttachments`），
// 后台防抖并每 30 分钟按 512 个一批扫描对话、待执行轮次与聊天室表引用（`sweepQueuedAttachments`），
// 仅删除确认无任何引用的磁盘附件文件。
//
// Go 与 JS 语法差异说明：
// - Go 的 `attachmentSweepWake chan struct{}` 防抖唤醒译为 `setTimeout(..., attachmentSweepDebounce)` 合并触发；
// - Go 的 `(h *assistantHandlers)` 跨文件方法通过 `attachAttachmentSweepMethods` 挂载到 `assistantHandlers.prototype`。

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const attachmentSweepBatch = 512;
const attachmentSweepDebounce = 10 * 1000;
const attachmentSweepEvery = 30 * 60 * 1000;

/**
 * 返回附件 GC 持久化标记队列目录路径。
 *
 * @returns {string} 队列目录绝对路径。
 */
function attachmentSweepQueueDir() {
  const { assistantSessionBase } = require("./assistant_session.js"); // 尚未转写
  return path.join(assistantSessionBase(), "attachment-gc");
}

/**
 * 将已删除对话消息中列出的全部附件写入标记队列并唤醒后台清理器。
 *
 * @param {Object} conv 已删除的会话对象（`domain.AssistantSession`）。
 * @returns {void} 无返回值。
 */
function queueConversationAttachments(conv) {
  const { validWorkbenchAttachmentID } = require("./assistant_workbench.js"); // 尚未转写
  let queued = 0;
  const dir = attachmentSweepQueueDir();
  for (const m of conv.Messages ?? []) {
    let owner = m.AuthorID;
    if (!owner) {
      owner = conv.UserID;
    }
    for (const a of m.Attachments ?? []) {
      if (owner <= 0 || !validWorkbenchAttachmentID(a.ID)) {
        continue;
      }
      if (queued === 0) {
        try {
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        } catch (err) {
          console.log(`queue attachments of conversation ${conv.ID}: ${err}`);
          return;
        }
      }
      const name = path.join(dir, `${owner}-${a.ID}`);
      try {
        fs.writeFileSync(name, Buffer.alloc(0), { mode: 0o600 });
        queued++;
      } catch (err) {
        console.log(`queue attachment ${a.ID} of conversation ${conv.ID}: ${err}`);
      }
    }
  }
  if (queued > 0 && typeof this._wakeAttachmentSweep === "function") {
    this._wakeAttachmentSweep();
  }
}

/**
 * 队列中的单个待清理附件标记项（对应 Go `queuedAttachment` 结构体）。
 */
class queuedAttachment {
  /**
   * 创建队列标记项，按 Go 零值初始化字段。
   *
   * @param {Partial<queuedAttachment>} [init={}] 可选初始字段值。
   * @returns {queuedAttachment} 新的 `queuedAttachment` 实例。
   */
  constructor(init = {}) {
    this.marker = init.marker ?? "";
    this.owner = init.owner ?? 0;
    this.id = init.id ?? "";
  }
}

/**
 * 解析 `<owner>-<id>` 格式的队列标记文件名。
 *
 * @param {string} name 标记文件名。
 * @returns {[queuedAttachment, boolean]} `[item, ok]` 元组。
 */
function parseQueuedAttachment(name) {
  const { validWorkbenchAttachmentID } = require("./assistant_workbench.js"); // 尚未转写
  const dash = (name ?? "").indexOf("-");
  if (dash < 0) {
    return [new queuedAttachment(), false];
  }
  const ownerText = name.slice(0, dash);
  const id = name.slice(dash + 1);
  if (!/^\d+$/.test(ownerText)) {
    return [new queuedAttachment(), false];
  }
  const owner = Number.parseInt(ownerText, 10);
  if (!Number.isSafeInteger(owner) || owner <= 0 || !validWorkbenchAttachmentID(id)) {
    return [new queuedAttachment(), false];
  }
  return [new queuedAttachment({ marker: name, owner, id }), true];
}

/**
 * 分批扫描队列目录中的所有附件标记，向数据库核对对话与聊天室引用，仅删除无引用的磁盘文件并返回删除数量。
 *
 * @returns {number} 本次成功删除的附件文件数。
 */
function sweepQueuedAttachments() {
  const { removeWorkbenchAttachment } = require("./assistant_workbench.js"); // 尚未转写
  const dir = attachmentSweepQueueDir();
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      console.log(`attachment sweep: ${err}`);
    }
    return 0;
  }
  const queue = [];
  for (const entry of entries) {
    const [q, ok] = parseQueuedAttachment(entry.name);
    if (ok && entry.isFile()) {
      queue.push(q);
    } else {
      try {
        fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
      } catch (_ignore) {
        // 忽略非法条目清理失败
      }
    }
  }
  let removed = 0;
  for (let start = 0; start < queue.length; start += attachmentSweepBatch) {
    const batch = queue.slice(start, Math.min(start + attachmentSweepBatch, queue.length));
    const ids = batch.map((q) => q.id);
    let inUse;
    try {
      inUse = this.repo.AssistantAttachmentsInUse(ids);
      const rooms = this.repo.RoomAttachmentsInUse(ids);
      for (const id of Object.keys(rooms ?? {})) {
        inUse[id] = true;
      }
    } catch (err) {
      console.log(`attachment sweep: ${err}; ${queue.length - start} files stay queued`);
      return removed;
    }
    for (const q of batch) {
      if (!inUse[q.id] && removeWorkbenchAttachment(q.owner, q.id)) {
        removed++;
      }
      try {
        fs.unlinkSync(path.join(dir, q.marker));
      } catch (_ignore) {
        // 忽略标记删除失败
      }
    }
  }
  return removed;
}

/**
 * 启动后台附件清理循环：启动时先执行一次、每 30 分钟定时扫描，并在收到删除唤醒后防抖 10 秒执行。
 *
 * @param {AbortSignal | null} ctx 服务停止信号。
 * @returns {void} 无返回值。
 */
function startAttachmentSweeper(ctx) {
  if (this == null || this.repo == null || ctx == null) {
    return;
  }
  const sweep = () => {
    const n = this.sweepQueuedAttachments();
    if (n > 0) {
      console.log(`attachment sweep: removed ${n} files of deleted conversations`);
    }
  };
  let debounceTimer = null;
  this._wakeAttachmentSweep = () => {
    if (debounceTimer != null || (ctx && ctx.aborted)) {
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!ctx || !ctx.aborted) {
        sweep();
      }
    }, attachmentSweepDebounce);
  };
  const periodicTimer = setInterval(() => {
    if (ctx && ctx.aborted) {
      clearInterval(periodicTimer);
      return;
    }
    sweep();
  }, attachmentSweepEvery);
  if (typeof ctx.addEventListener === "function") {
    ctx.addEventListener(
      "abort",
      () => {
        clearInterval(periodicTimer);
        if (debounceTimer != null) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
      },
      { once: true }
    );
  }
  Promise.resolve().then(sweep);
}

/**
 * 将本文件的跨文件方法挂载到 `assistantHandlers.prototype`。
 *
 * @param {Function} HandlersClass `assistantHandlers` 构造函数。
 * @returns {void} 无返回值。
 */
function attachAttachmentSweepMethods(HandlersClass) {
  HandlersClass.prototype.queueConversationAttachments = queueConversationAttachments;
  HandlersClass.prototype.sweepQueuedAttachments = sweepQueuedAttachments;
  HandlersClass.prototype.startAttachmentSweeper = startAttachmentSweeper;
}

module.exports = {
  attachmentSweepBatch,
  attachmentSweepDebounce,
  attachmentSweepEvery,
  attachmentSweepQueueDir,
  queuedAttachment,
  parseQueuedAttachment,
  attachAttachmentSweepMethods,
};
