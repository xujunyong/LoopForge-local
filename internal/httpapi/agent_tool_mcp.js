// agent_tool_mcp.js —— 对应 Go 文件：internal/httpapi/agent_tool_mcp.go
//
// 文件作用与职责边界：
// 实现会话级内部 MCP 网关（`agentToolGateway`）的 HTTP/JSON-RPC 入口与工具分发器：
// 校验会话令牌与模式切换围栏、处理 `initialize`/`ping`/`tools/list`/`tools/call`/`notifications/cancelled`
// 以及私有方法 `agentflow/nativeApproval` 与 `agentflow/gitCredential`；负责终态工具提交、平台工具与外部 MCP
// 工具的审批拦截与脱敏转发。
//
// Go 与 JS 语法差异说明：
// - Go 的 `agentToolGateway` 单嵌入 `*deps`，在 JS 中通过属性持有 `deps` 并在构造函数展开关键字段；
// - Go 的 `sync.RWMutex`（`session.toolsMu`）在单线程 JS 中直接略去；
// - Go 的 `context.WithValue(ctx, agentToolTokenKey{}, token)` 译为私有符号属性附加。

"use strict";

const { AssistantModeWorkspace } = require("../domain/assistant.js");
const { MCPServerDefinition } = require("../domain/assets.js");
const { WithConversationWorkspaceToken } = require("../engine/workspace.js");
const { ToolInputSchema } = require("../mcpserver/schema.js");
const {
  agentToolSessionMCPName,
  errAgentToolInvalidSession,
  errAgentToolTerminalCommitted,
  errAgentToolUnknown,
  errAgentToolForbidden,
  agentToolDescriptor,
  stripAgentToolServerPrefix,
  parseNamespacedAgentTool,
  agentToolNameAllowed,
  assistantPlatformToolAllowed,
  tapdInnerToolAllowed,
  defaultToolSchema,
  lookupAgentTool,
  redactAgentToolResult,
  mcpToolTextResult,
  attachAgentToolCatalogMethods,
} = require("./agent_tool_catalog.js");
const { cancelledRequestID } = require("./agent_tool_call_cancel.js");
const {
  agentGitCredentialMethod,
  attachAgentToolGitCredentialMethods,
} = require("./agent_tool_git_credential.js");
const {
  AgentToolClarify,
  AgentToolAssistant,
  AgentToolScheduled,
  AgentToolReport,
  AgentTerminalClarification,
  AgentTerminalAssistant,
  AgentTerminalReport,
  AgentTerminalResult,
  AgentToolSession,
  agentToolSessions,
  logAgentToolEvent,
} = require("./agent_tool_session.js");
const {
  submitClarificationTool,
  submitAssistantReplyTool,
  submitNotificationReportTool,
  parseSubmitNotificationReportArgs,
  parseSubmitClarificationArgs,
  parseSubmitAssistantReplyArgs,
} = require("./agent_tool_terminal.js");

const agentToolTokenKey = Symbol("httpapi.agentToolTokenKey");

/**
 * 会话级内部 MCP 网关处理器（对应 Go `agentToolGateway` 结构体）。
 */
class agentToolGateway {
  /**
   * 创建工具网关处理器实例。
   *
   * @param {Partial<agentToolGateway>} [init={}] 可选初始字段值（包含 `deps`）。
   * @returns {agentToolGateway} 新的 `agentToolGateway` 实例。
   */
  constructor(init = {}) {
    this.deps = init.deps ?? null;
    if (this.deps) {
      Object.assign(this, this.deps);
    }
  }

  /**
   * 处理 `/internal/agent-tools/:token/mcp` 的 HTTP 请求（支持 POST JSON-RPC 与 DELETE 注销会话）。
   *
   * @param {Object} c Gin 请求上下文。
   * @returns {void} 无返回值。
   */
  ServeHTTP(c) {
    const token = (c.Param("token") ?? "").trim();
    const [session, ok] = agentToolSessions.get(token);
    if (!ok) {
      c.JSON(401, { error: "invalid agent tool session" });
      return;
    }
    if (c.Request.Method === "DELETE") {
      agentToolSessions.delete(token);
      c.Status(204);
      return;
    }
    if (c.Request.Method !== "POST") {
      c.Header("Allow", "POST, DELETE");
      c.JSON(405, { error: "stateless Streamable HTTP accepts JSON-RPC POST requests" });
      return;
    }
    let parsed;
    try {
      const raw = Buffer.isBuffer(c.Request.Body)
        ? c.Request.Body.subarray(0, 4 << 20).toString("utf8")
        : String(c.Request.Body ?? "");
      parsed = JSON.parse(raw);
    } catch (err) {
      c.JSON(
        400,
        new agentToolRPCResponse({
          JSONRPC: "2.0",
          Error: new agentToolRPCError({ Code: -32700, Message: "parse error", Data: err.message }),
        })
      );
      return;
    }
    const request = new agentToolRPCRequest(parsed);
    const response = this.handleRPC(withAgentToolToken(c.Request.Context(), token), session, request);
    if (response == null) {
      c.Status(202);
      return;
    }
    c.JSON(200, response);
  }

  /**
   * 分发单条会话 MCP JSON-RPC 请求。
   *
   * @param {Object} ctx 请求上下文（附带令牌）。
   * @param {AgentToolSession} session 当前工具会话。
   * @param {agentToolRPCRequest} request JSON-RPC 请求对象。
   * @returns {agentToolRPCResponse | null} 响应对象；通知类消息返回 `null`。
   */
  handleRPC(ctx, session, request) {
    const { agentToolSessionInstructions } = require("./assistant_workspace_mode.js"); // 尚未转写
    if (request.Method !== "tools/call" && !validAgentToolToken(ctx, session)) {
      return new agentToolRPCResponse({
        JSONRPC: "2.0",
        ID: request.ID,
        Error: new agentToolRPCError({ Code: -32602, Message: errAgentToolInvalidSession.message }),
      });
    }
    if (request.Method === "notifications/cancelled") {
      session.cancelToolCall(cancelledRequestID(request.Params));
      return null;
    }
    if ((request.Method ?? "").startsWith("notifications/")) {
      return null;
    }
    switch (request.Method) {
      case "initialize": {
        const diag = session.diagnostics();
        if (diag) {
          diag.platform("mcp.gateway_initialized", "CLI 已连接平台会话 MCP 网关", session.User);
        }
        return new agentToolRPCResponse({
          JSONRPC: "2.0",
          ID: request.ID,
          Result: {
            protocolVersion: agentToolProtocolVersion(request.Params),
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: agentToolSessionMCPName, version: "1.0.0" },
            instructions: agentToolSessionInstructions(session),
          },
        });
      }
      case "ping":
        return new agentToolRPCResponse({ JSONRPC: "2.0", ID: request.ID, Result: {} });
      case "tools/list": {
        const started = Date.now();
        const tools = this.toolList(ctx, session);
        const diag = session.diagnostics();
        if (diag) {
          diag.platform(
            "mcp.tools_listed",
            `平台网关返回 ${tools.length} 个工具（耗时 ${Date.now() - started}ms）`,
            session.User
          );
        }
        return new agentToolRPCResponse({ JSONRPC: "2.0", ID: request.ID, Result: { tools } });
      }
      case "agentflow/nativeApproval":
        return new agentToolRPCResponse({
          JSONRPC: "2.0",
          ID: request.ID,
          Result: this.approveNativeTool(ctx, session, request.Params),
        });
      case agentGitCredentialMethod:
        return new agentToolRPCResponse({
          JSONRPC: "2.0",
          ID: request.ID,
          Result: this.gitCredential(ctx, session, request.Params),
        });
      case "tools/call": {
        const [callCtx, done] = session.trackToolCall(ctx, request.ID);
        try {
          const result = this.callTool(callCtx, session, request.Params);
          return new agentToolRPCResponse({ JSONRPC: "2.0", ID: request.ID, Result: result });
        } catch (err) {
          return new agentToolRPCResponse({
            JSONRPC: "2.0",
            ID: request.ID,
            Error: new agentToolRPCError({ Code: -32602, Message: err.message }),
          });
        } finally {
          done();
        }
      }
      default:
        return new agentToolRPCResponse({
          JSONRPC: "2.0",
          ID: request.ID,
          Error: new agentToolRPCError({ Code: -32601, Message: "method not found", Data: request.Method }),
        });
    }
  }

  /**
   * 构造 `tools/list` 响应所需的工具数组（附带 `inputSchema`/`outputSchema`/`annotations`）。
   *
   * @param {Object} ctx 请求上下文。
   * @param {AgentToolSession} session 当前工具会话。
   * @returns {Array<Record<string, any>>} MCP 工具描述数组。
   */
  toolList(ctx, session) {
    const catalog = this.buildCatalog(ctx, session);
    const out = [];
    for (const tool of catalog ?? []) {
      const item = {
        name: tool.Name,
        description: tool.Description,
        inputSchema: JSON.parse(defaultToolSchema(tool.InputSchema).toString("utf8")),
      };
      if (tool.OutputSchema && tool.OutputSchema.length > 0 && String(tool.OutputSchema) !== "null") {
        item.outputSchema = JSON.parse(
          Buffer.isBuffer(tool.OutputSchema) ? tool.OutputSchema.toString("utf8") : String(tool.OutputSchema)
        );
      }
      if (tool.Annotations && tool.Annotations.length > 0 && String(tool.Annotations) !== "null") {
        item.annotations = JSON.parse(
          Buffer.isBuffer(tool.Annotations) ? tool.Annotations.toString("utf8") : String(tool.Annotations)
        );
      }
      out.push(item);
    }
    return out;
  }

  /**
   * 执行单次 `tools/call`：校验会话终态/令牌/模式白名单，记录诊断事件，并分发到终态、工作台、浏览器或业务工具。
   *
   * @param {Object} ctx 调用上下文。
   * @param {AgentToolSession} session 当前工具会话。
   * @param {any} raw JSON-RPC `params` 载荷。
   * @returns {Record<string, any>} MCP 工具结果对象。
   */
  callTool(ctx, session, raw) {
    const { truncateRunes } = require("./assistant.js");
    const { diagnosticErrorText } = require("./assistant_diagnostics.js"); // 尚未转写
    const { assistantHandoffNotice } = require("./assistant_workspace_mode.js"); // 尚未转写
    const { assistantPublicOperations } = require("./assistant_write.js"); // 尚未转写

    if (session.finished()) {
      throw errAgentToolTerminalCommitted;
    }
    if (!validAgentToolToken(ctx, session)) {
      throw errAgentToolInvalidSession;
    }
    const params =
      typeof raw === "string" || Buffer.isBuffer(raw)
        ? JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw)
        : raw ?? {};
    const name = stripAgentToolServerPrefix(params.name ?? "");
    const diag = session.diagnostics();
    const attemptID = diag ? diag.currentAttemptID() : "";
    const diagToolID = diag ? diag.toolStart("gateway", "", name, "", attemptID, session.User) : "";
    let res = null;
    let retErr = null;
    try {
      if (session.requestedMode() !== "") {
        res = mcpToolTextResult(assistantHandoffNotice, true);
        return res;
      }
      if (session.RuntimeMode === AssistantModeWorkspace) {
        const [, found] = lookupAgentTool(this.buildCatalog(ctx, session), name);
        if (!found) {
          throw new Error(`${errAgentToolForbidden.message}: ${name}`);
        }
      }
      let rawArgs = params.arguments;
      if (typeof rawArgs === "string") {
        const trimmed = rawArgs.trim();
        if (!trimmed.startsWith("{")) {
          throw new Error("tool arguments must be a JSON object");
        }
        rawArgs = JSON.parse(trimmed);
      }
      logAgentToolEvent("call-start", "mode=" + session.Mode, "tool=" + name);
      if (
        name === submitClarificationTool ||
        name === submitAssistantReplyTool ||
        name === submitNotificationReportTool
      ) {
        res = this.callTerminal(session, name, Buffer.from(JSON.stringify(rawArgs ?? {}), "utf8"));
        return res;
      }
      if (session.terminalToolsOnly()) {
        throw errAgentToolForbidden;
      }
      if (session.sopDesigner()) {
        const [, found] = lookupAgentTool(this.buildCatalog(ctx, session), name);
        if (!found) {
          throw new Error(`${errAgentToolForbidden.message}: ${name}`);
        }
      }
      if (name === "workbench_tool_schema" && session.Mode === AgentToolAssistant) {
        const toolName = ((rawArgs && rawArgs.name) ?? "").replace(/^agentflow__/, "");
        const op = assistantPublicOperations[toolName];
        if (!op) {
          throw errAgentToolUnknown;
        }
        const body = JSON.stringify({
          name: op.Name,
          description: op.Description,
          inputSchema: ToolInputSchema(op),
        });
        res = { content: [{ type: "text", text: body }] };
        return res;
      }
      if (name === "workbench_publish_artifact") {
        res = this.publishArtifact(ctx, session, Buffer.from(JSON.stringify(rawArgs ?? {}), "utf8"));
        return res;
      }
      const catalog = this.buildCatalog(ctx, session);
      let [tool, ok] = lookupAgentTool(catalog, name);
      if (!ok) {
        const [kind, upstream, parsed] = parseNamespacedAgentTool(name);
        if (!parsed || !agentToolNameAllowed(session.Mode, kind, upstream)) {
          throw new Error(`${errAgentToolUnknown.message}: ${name}`);
        }
        tool = new agentToolDescriptor({
          Name: name,
          Kind: kind,
          UpstreamName: upstream,
          ServerID: this.serverIDForKind(session, kind),
        });
      }
      const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
      if (tool.Kind === "browser") {
        res = this.callMainBotBrowser(ctx, session, tool.Name, args);
        logAgentToolEvent("call", "mode=" + session.Mode, "tool=" + tool.Name, `ok=${res && res.isError !== true}`);
        return res;
      }
      try {
        const text = this.dispatch(ctx, session, tool, args);
        logAgentToolEvent("call", "mode=" + session.Mode, "tool=" + tool.Name, "ok=1");
        res = mcpToolTextResult(text, false);
        return res;
      } catch (err) {
        logAgentToolEvent("call-error", "mode=" + session.Mode, "tool=" + tool.Name, "err=" + truncateRunes(err.message, 160));
        res = mcpToolTextResult(err.message, true);
        return res;
      }
    } catch (err) {
      retErr = err;
      throw err;
    } finally {
      if (diag && diagToolID !== "") {
        const failed = retErr != null || (res != null && res.isError === true);
        let errMsg = "";
        if (retErr != null) {
          errMsg = retErr.message;
        } else if (failed) {
          try {
            errMsg = diagnosticErrorText(Buffer.from(JSON.stringify(res.content), "utf8"));
          } catch (_ignore) {
            errMsg = "";
          }
        }
        diag.toolEnd("gateway", diagToolID, attemptID, errMsg, failed, null, session.User);
      }
    }
  }

  /**
   * 处理三大终态提交工具（`submit_notification_report`/`submit_clarification`/`submit_assistant_reply`），
   * 校验通过后写入 `session.Final` 并结束当前轮次。
   *
   * @param {AgentToolSession} session 当前工具会话。
   * @param {string} name 终态工具名。
   * @param {Buffer} raw 原始 JSON 参数字节。
   * @returns {Record<string, any>} MCP 工具响应对象。
   */
  callTerminal(session, name, raw) {
    const { truncateRunes } = require("./assistant.js");
    const { validateScheduledRunDrafts } = require("./assistant_schedule_assets.js"); // 尚未转写
    const { expandSOPDesignerReply, vetSOPDesignerReply } = require("./assistant_sop_designer_ops.js"); // 尚未转写

    if (name === submitNotificationReportTool && session.Mode === AgentToolReport) {
      let report;
      try {
        report = parseSubmitNotificationReportArgs(raw);
      } catch (err) {
        return mcpToolTextResult(err.message, true);
      }
      session.commitFinal(new AgentTerminalResult({ Kind: AgentTerminalReport, Report: report }));
      return mcpToolTextResult("报告提交成功，本轮结束。", false);
    }
    if (name === submitClarificationTool && session.Mode === AgentToolClarify) {
      let result;
      try {
        result = parseSubmitClarificationArgs(raw);
      } catch (err) {
        logAgentToolEvent("terminal-invalid", "mode=" + session.Mode, "tool=" + name, "err=" + truncateRunes(err.message, 160));
        return mcpToolTextResult(err.message, true);
      }
      session.commitFinal(new AgentTerminalResult({ Kind: AgentTerminalClarification, Clarification: result }));
      return mcpToolTextResult("提交成功，本轮结束。", false);
    }
    if (name === submitAssistantReplyTool && session.Mode === AgentToolAssistant) {
      if (session.ExecMode && session.ExecMode.ReviewWrites && !session.sopDesigner()) {
        return mcpToolTextResult(
          "当前为「帮我批准」模式，不需要人工审批草稿。请直接调用对应的平台写入工具（由 AI 独立审查并直接决定放行或拒绝），或用自然语言直接回复用户说明执行结果或被拒原因。",
          true
        );
      }
      if (session.sopDesigner()) {
        try {
          raw = expandSOPDesignerReply(raw, session.DesignerCanvas);
        } catch (err) {
          logAgentToolEvent("terminal-invalid", "mode=" + session.Mode, "tool=" + name, "err=" + truncateRunes(err.message, 160));
          return mcpToolTextResult("草稿未提交，本轮继续；请修正后重新提交：" + err.message, true);
        }
      }
      let reply;
      try {
        reply = parseSubmitAssistantReplyArgs(raw, session.ProjectID);
      } catch (err) {
        logAgentToolEvent("terminal-invalid", "mode=" + session.Mode, "tool=" + name, "err=" + truncateRunes(err.message, 160));
        return mcpToolTextResult(
          "草稿参数校验失败，本轮继续；请按以下错误修正后重新提交，不代表工具不可用：" + err.message,
          true
        );
      }
      try {
        validateScheduledRunDrafts(session.ctx, reply.Drafts);
      } catch (err) {
        return mcpToolTextResult(err.message, true);
      }
      if (session.sopDesigner()) {
        try {
          vetSOPDesignerReply(reply);
        } catch (err) {
          logAgentToolEvent("terminal-invalid", "mode=" + session.Mode, "tool=" + name, "err=" + truncateRunes(err.message, 160));
          return mcpToolTextResult("草稿未提交，本轮继续：" + err.message, true);
        }
      }
      if (this.deps != null && this.repo != null) {
        try {
          this.assistant().vetProposalDrafts(session, reply);
        } catch (err) {
          logAgentToolEvent("terminal-invalid", "mode=" + session.Mode, "tool=" + name, "err=" + truncateRunes(err.message, 160));
          return mcpToolTextResult("派发建议未提交，本轮继续：" + err.message, true);
        }
      }
      if (!reply.Drafts || reply.Drafts.length === 0) {
        return mcpToolTextResult(
          "未提交草稿，本轮继续。submit_assistant_reply 仅用于提交待确认写入草稿；进度说明请用普通文本并继续执行工具查询。请完成用户请求或说明具体阻塞原因后，以自然语言结束；不要提交占位回复。",
          true
        );
      }
      session.commitFinal(new AgentTerminalResult({ Kind: AgentTerminalAssistant, Assistant: reply }));
      return mcpToolTextResult("提交成功，本轮结束。", false);
    }
    throw errAgentToolForbidden;
  }

  /**
   * 按工具类别分发非终态工具调用：澄清源码、工作区控制、平台 `agentflow` API 或外部 MCP（含写操作审批审查）。
   *
   * @param {Object} ctx 执行上下文。
   * @param {AgentToolSession} session 当前工具会话。
   * @param {agentToolDescriptor} tool 工具描述符。
   * @param {Record<string, any>} args 工具参数对象。
   * @returns {string} 脱敏后的工具返回文本。
   */
  dispatch(ctx, session, tool, args) {
    const {
      withAssistantApprovalReviewer,
      withApprovalActionSource,
      approvalSourceExternalMCP,
      reviewAssistantAction,
      assistantReviewRefusal,
    } = require("./assistant_approval_review.js");
    const { errMCPApprovalExpired } = require("./assistant_mcp_approval.js"); // 尚未转写
    const {
      assistantMCPCall,
      assistantMCPCallArguments,
      stringifyTAPDIDs,
    } = require("./assistant_mcp.js"); // 尚未转写
    const {
      withAssistantExecMode,
      assistantControlScopeKey,
      assistantAssetObserverKey,
      assistantToolInput,
      assistantPlatformResultForModel,
    } = require("./assistant_write.js"); // 尚未转写
    const { scheduledAssetsFrom, scheduledAssetsKey } = require("./assistant_schedule_assets.js"); // 尚未转写
    const { withConversationSession } = require("./assistant_workspace.js"); // 尚未转写
    const { readClarifySource } = require("./clarify_source.js"); // 尚未转写
    const { classifyClarifyMCP, wrapClarifyTAPDCall, clarifyMCPCallWrite } = require("./clarify_mcp.js"); // 尚未转写
    const { streamHandlers } = require("./stream.js"); // 尚未转写

    if (session.Mode === AgentToolAssistant && session.ExecMode && session.ExecMode.ReviewWrites) {
      ctx = withAssistantApprovalReviewer(ctx, session.approvalReviewer);
    }
    if (tool.Kind === "clarify-source") {
      return readClarifySource(session, tool.Name, args);
    }
    if (tool.Kind === "workspace") {
      return this.callMainBotWorkspace(ctx, session, tool.Name, args);
    }
    if (tool.Kind === "agentflow") {
      if (session.Mode === AgentToolClarify && !agentToolNameAllowed(AgentToolClarify, "agentflow", tool.UpstreamName)) {
        throw errAgentToolForbidden;
      }
      if (session.Mode === AgentToolAssistant) {
        if (!assistantPlatformToolAllowed(session.ExecMode, tool.UpstreamName)) {
          throw new Error(
            `${tool.UpstreamName} 不可在当前审批模式下直接调用：请把该操作连同完整参数放入 drafts（每轮 1 个，删除类需先自查引用并携带目标 id）供用户确认后执行`
          );
        }
        ctx = withAssistantExecMode(ctx, session.ExecMode);
      } else if (!agentToolNameAllowed(session.Mode, "agentflow", tool.UpstreamName)) {
        throw errAgentToolForbidden;
      }
      if (session.Mode === AgentToolScheduled) {
        ctx = withAssistantExecMode(ctx, session.ExecMode);
      }
      const scope = scheduledAssetsFrom(session.ctx);
      if (scope && scope.Version && scope.Version.ID !== "") {
        ctx = Object.assign(Object.create(ctx ?? null), { [scheduledAssetsKey]: scope });
      }
      const call = new assistantMCPCall({ Server: "agentflow", Tool: tool.UpstreamName, Arguments: args });
      if (session.canOpenConversationWorkspace()) {
        ctx = withConversationSession(ctx, session.ChatSessionID);
      }
      ctx = Object.assign(Object.create(ctx ?? null), {
        [assistantControlScopeKey]: session.ControlScope,
        [assistantAssetObserverKey]: (asset) => {
          for (let i = 0; i < session.assets.length; i++) {
            if (session.assets[i].Kind === asset.Kind && session.assets[i].ID === asset.ID) {
              session.assets[i] = asset;
              return;
            }
          }
          session.assets.push(asset);
          if (asset.Kind === "run") {
            session.runIDs.push(asset.ID);
          }
        },
      });
      if (
        session.WorkspaceToken !== "" &&
        session.RunID !== "" &&
        tool.UpstreamName.startsWith("runs_") &&
        assistantToolInput(call).Path.id === session.RunID
      ) {
        ctx = WithConversationWorkspaceToken(ctx, session.WorkspaceToken, session.RunID);
      }
      let releaseTurn = null;
      if (session.workspaceTurn != null && tool.UpstreamName.startsWith("runs_") && tool.UpstreamName !== "runs_wait") {
        releaseTurn = session.workspaceTurn.lockOperation();
        ctx = session.workspaceTurn.withLease(ctx, assistantToolInput(call).Path.id);
      }
      try {
        const asst = this.assistant();
        const text = asst.callAssistantPlatform(ctx, session.User, session.ProjectID, call);
        return assistantPlatformResultForModel(tool.UpstreamName, redactAgentToolResult(text, session.User));
      } finally {
        if (typeof releaseTurn === "function") {
          releaseTurn();
        }
      }
    }
    let call = new assistantMCPCall({
      Server: tool.ServerID,
      Tool: tool.UpstreamName,
      Arguments: stringifyTAPDIDs(args),
    });
    if (call.Server === "") {
      call.Server = this.serverIDForKind(session, tool.Kind);
    }
    let kind = tool.Kind;
    if (kind === "") {
      const [server, ok] = this.lookupServer(session, call.Server);
      if (ok) {
        kind = classifyClarifyMCP(server);
      }
    }
    if (kind === "tapd") {
      call = wrapClarifyTAPDCall(call);
      const inner = String(assistantMCPCallArguments(call).tool_name ?? "").trim();
      if (call.Tool === "proxy_execute_tool" && inner !== "" && !tapdInnerToolAllowed(session.Mode, inner)) {
        throw new Error(`${errAgentToolForbidden.message}: ${inner}`);
      }
    }
    if (
      !agentToolNameAllowed(session.Mode, kind, tool.UpstreamName) &&
      !(kind === "tapd" && tool.UpstreamName === "proxy_execute_tool")
    ) {
      throw errAgentToolForbidden;
    }
    if (session.Mode === AgentToolAssistant && mcpCallMayWrite(kind, call)) {
      const name = mcpCallName(kind, call);
      if (!session.ExecMode || !session.ExecMode.AutoWrite) {
        this.waitForMCPWriteApproval(ctx, session, name, call);
        if (!this.nativeToolTurnActive(ctx, session)) {
          throw errMCPApprovalExpired;
        }
      } else if (session.ExecMode.ReviewWrites) {
        const review = reviewAssistantAction(
          withApprovalActionSource(ctx, approvalSourceExternalMCP),
          name,
          mcpServerName(this, session, call.Server) + " MCP 写入外部系统",
          { server: call.Server, tool: call.Tool, arguments: call.Arguments }
        );
        if (!review.allows()) {
          throw assistantReviewRefusal(name, review);
        }
      }
    } else if (session.Mode !== AgentToolScheduled && clarifyMCPCallWrite(kind, call)) {
      let name = (call.Tool ?? "").trim();
      if (kind === "tapd") {
        const inner = String(assistantMCPCallArguments(call).tool_name ?? "").trim();
        if (inner !== "") {
          name = inner;
        }
      }
      throw new Error(`只允许只读 MCP，拒绝 ${name}`);
    }
    const asst = this.assistant();
    if (session.Mode === AgentToolClarify) {
      const stream = new streamHandlers({ deps: this.deps });
      const text = stream.dispatchClarifyMCPCall(asst, session.User, session.ProjectID, call, null);
      return redactAgentToolResult(text, session.User);
    }
    const text = asst.callAssistantMCPContext(ctx, session.User, session.ProjectID, call);
    return redactAgentToolResult(text, session.User);
  }

  /**
   * 按 MCP 分类查找会话中首个匹配的服务器 ID。
   *
   * @param {AgentToolSession} session 当前工具会话。
   * @param {string} kind 工具分类。
   * @returns {string} 匹配的服务器 ID 或空字符串。
   */
  serverIDForKind(session, kind) {
    const { classifyClarifyMCP } = require("./clarify_mcp.js"); // 尚未转写
    for (const server of session.MCPServers ?? []) {
      if (classifyClarifyMCP(server) === kind) {
        return server.ID;
      }
    }
    return "";
  }

  /**
   * 按 ID、名称或 MarketID 在会话 MCP 列表中查找服务器定义。
   *
   * @param {AgentToolSession} session 当前工具会话。
   * @param {string} ref 服务器引用标识。
   * @returns {[MCPServerDefinition, boolean]} `[server, found]` 元组。
   */
  lookupServer(session, ref) {
    ref = (ref ?? "").trim();
    const lower = ref.toLowerCase();
    for (const server of session.MCPServers ?? []) {
      if (
        server.ID === ref ||
        (server.Name ?? "").toLowerCase() === lower ||
        (server.MarketID ?? "").toLowerCase() === lower
      ) {
        return [server, true];
      }
    }
    return [new MCPServerDefinition(), false];
  }

  /**
   * 构造共享底层依赖的 `assistantHandlers` 临时处理器。
   *
   * @returns {Object} `assistantHandlers` 实例。
   */
  assistant() {
    const { assistantHandlers } = require("./assistant.js");
    return new assistantHandlers({ deps: this.deps, api: this.api });
  }

  /**
   * 解析需求澄清场景下调用项目级 MCP 所使用的用户身份。
   *
   * @param {Object} issue 需求对象（`domain.Issue`）。
   * @param {Object} user 当前用户对象（`domain.User`）。
   * @returns {Object} 生效的调用用户对象。
   */
  clarifyMCPUser(issue, user) {
    const { streamHandlers } = require("./stream.js"); // 尚未转写
    return new streamHandlers({ deps: this.deps }).clarifyMCPUser(issue, user);
  }
}

attachAgentToolCatalogMethods(agentToolGateway);
attachAgentToolGitCredentialMethods(agentToolGateway, AgentToolSession);

/**
 * 将请求路径中的会话令牌附加到上下文，用于在锁内二次校验令牌是否已轮换失效。
 *
 * @param {Object | null} ctx 父上下文。
 * @param {string} token 会话令牌。
 * @returns {Object} 附加令牌后的上下文。
 */
function withAgentToolToken(ctx, token) {
  const child = Object.create(ctx ?? null);
  child[agentToolTokenKey] = token;
  return child;
}

/**
 * 校验上下文中的令牌与会话当前令牌一致且会话未关闭、未过期。
 *
 * @param {Object | null} ctx 请求上下文。
 * @param {AgentToolSession} session 会话对象。
 * @returns {boolean} 令牌是否依然有效。
 */
function validAgentToolToken(ctx, session) {
  const token = (ctx && ctx[agentToolTokenKey]) ?? "";
  return (token === "" || token === session.Token) && !session.closed && !session.expired(new Date());
}

/**
 * 会话 MCP JSON-RPC 请求结构（对应 Go `agentToolRPCRequest` 结构体）。
 */
class agentToolRPCRequest {
  /**
   * 创建请求对象，按 Go 零值初始化字段。
   *
   * @param {Partial<agentToolRPCRequest>} [init={}] 可选初始字段值。
   * @returns {agentToolRPCRequest} 新的 `agentToolRPCRequest` 实例。
   */
  constructor(init = {}) {
    this.JSONRPC = init.JSONRPC ?? init.jsonrpc ?? "";
    this.ID = init.ID ?? init.id ?? null;
    this.Method = init.Method ?? init.method ?? "";
    this.Params = init.Params ?? init.params ?? null;
  }
}

/**
 * 会话 MCP JSON-RPC 响应结构（对应 Go `agentToolRPCResponse` 结构体）。
 */
class agentToolRPCResponse {
  /**
   * 创建响应对象，按 Go 零值初始化字段。
   *
   * @param {Partial<agentToolRPCResponse>} [init={}] 可选初始字段值。
   * @returns {agentToolRPCResponse} 新的 `agentToolRPCResponse` 实例。
   */
  constructor(init = {}) {
    this.jsonrpc = init.JSONRPC ?? init.jsonrpc ?? "2.0";
    this.id = init.ID ?? init.id ?? null;
    if (init.Result !== undefined || init.result !== undefined) {
      this.result = init.Result ?? init.result;
    }
    if (init.Error != null || init.error != null) {
      this.error = init.Error ?? init.error;
    }
  }
}

/**
 * 会话 MCP JSON-RPC 错误结构（对应 Go `agentToolRPCError` 结构体）。
 */
class agentToolRPCError {
  /**
   * 创建错误对象，按 Go 零值初始化字段。
   *
   * @param {Partial<agentToolRPCError>} [init={}] 可选初始字段值。
   * @returns {agentToolRPCError} 新的 `agentToolRPCError` 实例。
   */
  constructor(init = {}) {
    this.code = init.Code ?? init.code ?? 0;
    this.message = init.Message ?? init.message ?? "";
    if (init.Data !== undefined || init.data !== undefined) {
      this.data = init.Data ?? init.data;
    }
  }
}

/**
 * `Server.prototype.handleAgentToolMCP` 入口：将请求委托给 `agentToolGateway.ServeHTTP`。
 *
 * @param {Object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function handleAgentToolMCP(c) {
  new agentToolGateway({ deps: this.deps }).ServeHTTP(c);
}

/**
 * 协商会话 MCP 协议版本，默认 `2025-06-18`。
 *
 * @param {any} params `initialize` 参数载荷。
 * @returns {string} 协商后的协议版本。
 */
function agentToolProtocolVersion(params) {
  let payload = {};
  try {
    payload = typeof params === "string" || Buffer.isBuffer(params) ? JSON.parse(String(params)) : params ?? {};
  } catch (_err) {
    payload = {};
  }
  switch (payload.protocolVersion) {
    case "2024-11-05":
    case "2025-03-26":
    case "2025-06-18":
      return payload.protocolVersion;
    default:
      return "2025-06-18";
  }
}

/**
 * 返回不同会话模式对应的 MCP 网关 `instructions` 提示文案。
 *
 * @param {string} mode 会话工具模式。
 * @returns {string} 网关说明文本。
 */
function agentToolInstructions(mode) {
  switch (mode) {
    case AgentToolReport:
      return "只能基于提供的资料汇总本次 SOP，完成后调用 submit_notification_report。普通文本不算提交。";
    case AgentToolClarify:
      return "只读查询 LoopForge 及当前项目已安装的外部 MCP。本轮结束时调用 submit_clarification。";
    case AgentToolAssistant:
      return "查询平台和当前项目已安装的外部 MCP。平台写入可通过 submit_assistant_reply 提交草稿。外部 MCP 写入直接调用，由网关按本轮审批模式处理。普通问答和只读查询直接用自然语言回复，无需调用提交工具。";
    case AgentToolScheduled:
      return "使用当前项目和个人已安装的 MCP 以及 agentflow__* 直接读写，写入立即生效。完成后用自然语言汇报。";
    default:
      return "LoopForge session MCP";
  }
}

/**
 * 解析 MCP 服务器展示名称；找不到时回退原始引用 ID。
 *
 * @param {agentToolGateway} h 网关处理器实例。
 * @param {AgentToolSession} session 当前工具会话。
 * @param {string} ref 服务器引用。
 * @returns {string} 服务器展示名。
 */
function mcpServerName(h, session, ref) {
  const [item, ok] = h.lookupServer(session, ref);
  if (ok && (item.Name ?? "").trim() !== "") {
    return item.Name;
  }
  return ref;
}

/**
 * 提取一次 MCP 调用实际执行的工具名（TAPD 代理调用时取内部 `tool_name`）。
 *
 * @param {string} kind MCP 分类。
 * @param {Object} call MCP 调用对象。
 * @returns {string} 实际工具名。
 */
function mcpCallName(kind, call) {
  const { assistantMCPCallArguments } = require("./assistant_mcp.js"); // 尚未转写
  if (kind === "tapd") {
    const inner = String(assistantMCPCallArguments(call).tool_name ?? "").trim();
    if (inner !== "" && inner !== "<nil>") {
      return inner;
    }
  }
  return (call.Tool ?? "").trim();
}

const mcpWriteVerbs = [
  "add",
  "merge",
  "upload",
  "transition",
  "close",
  "reopen",
  "approve",
  "assign",
  "set",
  "remove",
  "publish",
  "send",
  "post",
  "submit",
  "comment",
];

const mcpReadWords = [
  "get",
  "list",
  "search",
  "query",
  "count",
  "lookup",
  "read",
  "fetch",
  "describe",
  "show",
  "info",
  "detail",
  "tree",
  "blame",
  "compare",
  "schema",
  "reference",
  "find",
  "view",
];

/**
 * 判断一次外部 MCP 调用是否可能产生写入副作用（默认保守：除非名称明确呈现只读特征，否则视为写入并进入审批）。
 *
 * @param {string} kind MCP 分类。
 * @param {Object} call MCP 调用对象。
 * @returns {boolean} 是否可能产生写入。
 */
function mcpCallMayWrite(kind, call) {
  const { clarifyMCPWriteName } = require("./clarify_mcp.js"); // 尚未转写
  const name = mcpCallName(kind, call).toLowerCase();
  if (name === "" || clarifyMCPWriteName(name)) {
    return name !== "";
  }
  const parts = name.split(/[_.-]+/).filter(Boolean);
  if (parts.some((part) => mcpWriteVerbs.includes(part))) {
    return true;
  }
  return !mcpReadWords.some((word) => name.includes(word));
}

module.exports = {
  agentToolGateway,
  withAgentToolToken,
  validAgentToolToken,
  agentToolRPCRequest,
  agentToolRPCResponse,
  agentToolRPCError,
  handleAgentToolMCP,
  agentToolProtocolVersion,
  agentToolInstructions,
  mcpServerName,
  mcpCallName,
  mcpWriteVerbs,
  mcpReadWords,
  mcpCallMayWrite,
};
