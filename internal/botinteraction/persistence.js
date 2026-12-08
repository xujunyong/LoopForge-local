// persistence.js —— 对应 Go 文件：internal/botinteraction/persistence.go
//
// 文件作用与职责边界：
// 封装机器人回复的持久化容错逻辑（`saveReply`）：当底层 MySQL 因旧表 `utf8mb3` 字符集无法存储 emoji
// 返回错误码 1366 或 3988 时，自动降级保存可读提示回复而非中断连接留下孤儿任务。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(s *Service)` 跨文件方法通过 `attachPersistenceMethods` 挂载到 `Service.prototype`；
// - Go 的 `(string, string, error)` 译为成功返回 `[reply, detail]`、失败 `throw Error`。

"use strict";

/**
 * 保存机器人回复正文与详情；若命中 MySQL 1366/3988 字符集错误则降级写入可读提示并重试一次。
 * 使用场景：`Service.prototype.process` 在发送最终回复前持久化回复内容时调用。
 *
 * @param {Object} item 交互事件对象（`domain.BotInteraction`）。
 * @param {string} reply 回复正文。
 * @param {string} detail 错误或状态详情。
 * @returns {[string, string]} 实际保存的 `[reply, detail]` 元组；仍失败时抛出错误。
 */
function saveReply(item, reply, detail) {
  try {
    this.Store.SaveBotReply(item, reply, detail);
    return [reply, detail];
  } catch (err) {
    if (err && typeof err.Number === "number") {
      console.log(`wecom reply persistence failed id=${item.ID} mysql_code=${err.Number}`);
      if (err.Number === 1366 || err.Number === 3988) {
        reply =
          "AI 回复已生成，但数据库无法保存部分字符。请联系管理员将 Bot 消息表升级为 utf8mb4，然后重新发送请求。";
        detail = `消息保存失败：MySQL ${err.Number}，请升级 bot_interactions 字符集为 utf8mb4`;
        this.Store.SaveBotReply(item, reply, detail);
        return [reply, detail];
      }
    } else {
      console.log(`wecom reply persistence failed id=${item.ID} error_type=${err ? err.constructor.name : "unknown"}`);
    }
    throw err;
  }
}

/**
 * 将本文件的跨文件方法挂载到 `Service.prototype`。
 *
 * @param {Function} ServiceClass `botinteraction.Service` 构造函数。
 * @returns {void} 无返回值。
 */
function attachPersistenceMethods(ServiceClass) {
  ServiceClass.prototype.saveReply = saveReply;
}

module.exports = {
  attachPersistenceMethods,
};
