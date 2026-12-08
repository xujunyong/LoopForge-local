"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_sandbox.go
 * 职责边界：处理普通项目会话的运行环境（sandboxProfileId）偏好设置更新，
 * 不改动会话转录或已冻结的现有工作区环境。
 */

/**
 * 更新普通项目会话绑定的沙箱配置偏好（空字符串表示跟随项目默认）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function sessionSandbox(c) {
  const { decode } = require("./gin_helpers.js"); // 尚未转写的同包文件，保留未来路径
  const [u, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  let ownerID;
  try {
    [ownerID] = this.conversationScope(c, c.Param("id"), "", "", u.ID);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  const [s, exists] = this.repo.AssistantSession(ownerID, c.Param("id"));
  if (!exists || s.ProjectID === "" || s.Shared || s.RunID !== "") {
    c.JSON(403, { error: "仅普通项目会话可以选择运行环境" });
    return;
  }
  const body = { sandboxProfileId: null };
  if (!decode(c, body)) {
    return;
  }
  if (body.sandboxProfileId === null || body.sandboxProfileId === undefined) {
    c.JSON(400, { error: "请提供 sandboxProfileId，空字符串表示跟随项目默认" });
    return;
  }
  let id = String(body.sandboxProfileId).trim();
  if (id !== "") {
    try {
      const profile = this.repo.ConversationSandbox(s.ProjectID, id);
      id = profile.ID;
    } catch (err) {
      c.JSON(400, { error: err.message });
      return;
    }
  }
  try {
    this.repo.SetAssistantSessionSandbox(ownerID, s.ID, id);
  } catch (err) {
    c.JSON(409, { error: err.message });
    return;
  }
  const [stored] = this.repo.AssistantSession(ownerID, s.ID);
  c.JSON(200, stored);
}

/**
 * 将会话沙箱配置方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantSandboxMethods(HandlersClass) {
  HandlersClass.prototype.sessionSandbox = sessionSandbox;
}

module.exports = {
  attachAssistantSandboxMethods,
};
