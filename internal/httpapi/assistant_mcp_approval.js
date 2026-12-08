"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_mcp_approval.go
 * 职责边界：在外部 MCP 写入工具调用前创建人工审批请求并阻塞轮询等待用户批准、拒绝或超时，
 * 同时对展示给审批人的参数字段进行脱敏并在结束时释放审批记录。
 */

const { AssistantNativeApproval } = require("../domain/assistant.js");
const { newAgentToolSessionToken } = require("./agent_tool_session.js");
const { redactAgentToolResult } = require("./agent_tool_catalog.js");
const {
  nativeApprovalPhase,
  nativeApprovalWait,
  redactNativeApprovalInputFields,
} = require("./assistant_native_approval.js");

const errMCPApprovalExpired = new Error("本次外部 MCP 调用已结束，审批已失效，操作未执行");

/**
 * 为外部 MCP 写入调用创建审批记录并轮询等待审批结果（allow / deny / 超时 / 阶段结束）。
 * 跨文件方法，供 agentToolGateway 原型挂载。
 * @param {object} ctx 请求上下文。
 * @param {object} session 当前工具会话（AgentToolSession）。
 * @param {string} name MCP 工具名。
 * @param {object} call MCP 调用对象（assistantMCPCall）。
 * @returns {Promise<void>} 批准后正常返回；拒绝、超时或失效时抛出错误。
 */
async function waitForMCPWriteApproval(ctx, session, name, call) {
  const { legacyRunnerToolRequestKey, mcpServerName } = require("./agent_tool_gateway.js"); // 尚未转写的同包文件，保留未来路径
  const { assistantControlScopeFrom } = require("./assistant_tasks.js"); // 尚未转写的同包文件，保留未来路径
  const { truncateRunes } = require("./assistant.js");

  if (ctx && ctx[legacyRunnerToolRequestKey]) {
    throw new Error("请先升级执行机器的 Runner，再使用外部 MCP 人工审批");
  }
  if (!this.deps || !this.repo || !session.ctx || session.ChatSessionID === "" || session.ChatOwnerID === 0) {
    throw new Error("外部 MCP 写入需要有效的会话审批上下文");
  }
  const generation = assistantControlScopeFrom(session.ctx).GenerationID;
  if (generation === "" || !session.nativeToolPhaseActive(ctx)) {
    throw errMCPApprovalExpired;
  }
  const [, hasServer] = this.lookupServer(session, call.Server);
  if (!hasServer) {
    throw new Error("当前会话没有可调用的外部 MCP 服务");
  }

  let id;
  try {
    id = newAgentToolSessionToken();
  } catch (err) {
    throw new Error(`无法创建外部 MCP 审批标识: ${err.message}`);
  }
  let input;
  try {
    input = JSON.stringify(call);
  } catch (err) {
    throw new Error(`外部 MCP 审批参数无效: ${err.message}`);
  }
  const phase = nativeApprovalPhase(session.Token);
  const [shown, hiddenFields] = redactNativeApprovalInputFields(input, session.User);
  let summary = mcpServerName(this, session, call.Server) + " · " + name;
  if (hiddenFields && hiddenFields.length > 0) {
    summary += `（${hiddenFields.length} 个字段已隐藏：${truncateRunes(hiddenFields.join("、"), 120)}）`;
  }
  const item = new AssistantNativeApproval({
    ID: id,
    GenerationID: generation,
    ActorID: session.UserID,
    Tool: name,
    Summary: redactAgentToolResult(summary, session.User),
    Input: shown,
  });
  try {
    this.repo.CreateNativeApproval(session.ChatOwnerID, session.ChatSessionID, phase, item);
  } catch (err) {
    throw new Error(`无法保存外部 MCP 审批请求: ${err.message}`);
  }

  try {
    const deadline = Date.now() + nativeApprovalWait;
    while (true) {
      const ctxAborted = Boolean(ctx && (ctx.aborted || (typeof ctx.Err === "function" && ctx.Err() !== null)));
      if (Date.now() >= deadline && !ctxAborted) {
        throw new Error("等待批准超时，外部 MCP 操作未执行");
      }
      if (!session.nativeToolPhaseActive(ctx)) {
        throw errMCPApprovalExpired;
      }
      const [current, ok] = this.repo.NativeApproval(session.ChatOwnerID, session.ChatSessionID, id);
      if (!ok || current.GenerationID !== generation) {
        throw errMCPApprovalExpired;
      }
      if (current.Decision === "allow") {
        if (!session.nativeToolPhaseActive(ctx)) {
          throw errMCPApprovalExpired;
        }
        return;
      }
      if (current.Decision === "deny") {
        throw new Error(`用户拒绝了本次外部 MCP 写入 ${name}，操作未执行。不要换一种方式重试。`);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  } finally {
    try {
      this.repo.ReleaseNativeApproval(session.ChatOwnerID, session.ChatSessionID, generation, phase, id);
    } catch (_) {
      // 忽略释放审批记录时的清理错误
    }
  }
}

/**
 * 将外部 MCP 审批等待方法挂载到 agentToolGateway 原型上。
 * @param {Function} GatewayClass agentToolGateway 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantMCPApprovalMethods(GatewayClass) {
  GatewayClass.prototype.waitForMCPWriteApproval = waitForMCPWriteApproval;
}

module.exports = {
  errMCPApprovalExpired,
  attachAssistantMCPApprovalMethods,
};
