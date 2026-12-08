"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_session_origin.go
 * 职责边界：通过上下文透传会话来源标记（Source 与 TaskID），使定时任务等写入路径能够自动标记会话来源。
 */

const assistantSessionOriginKey = Symbol("assistantSessionOriginKey");

/**
 * 会话来源元数据（来源类别与关联任务 ID）。
 */
class assistantSessionOrigin {
  /**
   * 构造会话来源对象。
   * @param {object} [init={}] 初始字段（Source、TaskID）。
   */
  constructor(init = {}) {
    this.Source = init.Source || "";
    this.TaskID = init.TaskID || "";
  }
}

/**
 * 将会话来源元数据注入上下文对象。
 * @param {object|null} ctx 基础上下文。
 * @param {string} source 来源标识。
 * @param {string} taskID 关联任务 ID。
 * @returns {object} 附带来源信息的新上下文。
 */
function withAssistantSessionOrigin(ctx, source, taskID) {
  return {
    ...(ctx || {}),
    [assistantSessionOriginKey]: new assistantSessionOrigin({
      Source: (source || "").trim(),
      TaskID: (taskID || "").trim(),
    }),
  };
}

/**
 * 从上下文中读取会话来源元数据，不存在时返回零值对象。
 * @param {object|null} ctx 上下文。
 * @returns {assistantSessionOrigin} 会话来源对象。
 */
function assistantSessionOriginFrom(ctx) {
  if (!ctx || !ctx[assistantSessionOriginKey]) {
    return new assistantSessionOrigin();
  }
  return ctx[assistantSessionOriginKey];
}

module.exports = {
  assistantSessionOrigin,
  assistantSessionOriginKey,
  withAssistantSessionOrigin,
  assistantSessionOriginFrom,
};
