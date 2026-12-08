// agent_tool_catalog.js —— 对应 Go 文件：internal/httpapi/agent_tool_catalog.go
//
// 文件作用与职责边界：
// 管理会话级 MCP 网关的工具目录构建、命名空间规范化、上游 MCP 工具列表 60 秒缓存与输出脱敏：
// 按会话模式（`clarify`/`assistant`/`scheduled`/`report`、工作区模式、SOP 设计器模式）与审批策略
// 决定暴露给模型的外部 MCP 工具、平台 `agentflow__*` 只读/写入工具、工作台工具与终态提交工具。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Mutex` 在单线程 JS 中直接略去；
// - Go 的 `(h *agentToolGateway)` 跨文件方法通过 `attachAgentToolCatalogMethods` 挂载到 `agentToolGateway.prototype`；
// - 尚未转写的同包文件以延迟 `require("./xxx.js")` 引用并标注。

"use strict";

const { PublicOperations } = require("../application/operations.js");
const { AssistantModeWorkspace } = require("../domain/assistant.js");
const { Issue } = require("../domain/issue.js");
const mcpclient = require("../mcpclient/client.js");
const { ToolInputSchema } = require("../mcpserver/schema.js");

const agentToolCatalogTTL = 60 * 1000;
const agentToolSessionMCPName = "agentflow_session";

const errAgentToolInvalidSession = new Error("invalid agent tool session");
const errAgentToolTerminalCommitted = new Error("终态已提交，本轮不能再次调用");
const errAgentToolUnknown = new Error("unknown tool");
const errAgentToolForbidden = new Error("该工具不在当前场景的允许列表中");

/**
 * 会话工具目录中的单个工具描述符（对应 Go `agentToolDescriptor` 结构体）。
 */
class agentToolDescriptor {
  /**
   * 创建工具描述符对象，按 Go 零值初始化字段。
   *
   * @param {Partial<agentToolDescriptor>} [init={}] 可选初始字段值。
   * @returns {agentToolDescriptor} 新的 `agentToolDescriptor` 实例。
   */
  constructor(init = {}) {
    this.Name = init.Name ?? "";
    this.Description = init.Description ?? "";
    this.InputSchema = init.InputSchema ?? null;
    this.OutputSchema = init.OutputSchema ?? null;
    this.Annotations = init.Annotations ?? null;
    this.Kind = init.Kind ?? "";
    this.ServerID = init.ServerID ?? "";
    this.UpstreamName = init.UpstreamName ?? "";
    this.Terminal = init.Terminal ?? false;
  }
}

/**
 * 上游 MCP 工具列表缓存条目（对应 Go `agentToolCatalogCacheEntry` 结构体）。
 */
class agentToolCatalogCacheEntry {
  /**
   * 创建缓存条目对象，按 Go 零值初始化字段。
   *
   * @param {Partial<agentToolCatalogCacheEntry>} [init={}] 可选初始字段值。
   * @returns {agentToolCatalogCacheEntry} 新的 `agentToolCatalogCacheEntry` 实例。
   */
  constructor(init = {}) {
    this.tools = init.tools ?? [];
    this.expiresAt = init.expiresAt ?? 0;
  }
}

/**
 * 上游 MCP 工具目录内存缓存（对应 Go `agentToolCatalogCache` 结构体）。
 */
class agentToolCatalogCache {
  /**
   * 创建工具目录缓存实例。
   *
   * @param {Partial<agentToolCatalogCache>} [init={}] 可选初始字段值。
   * @returns {agentToolCatalogCache} 新的 `agentToolCatalogCache` 实例。
   */
  constructor(init = {}) {
    this.items = init.items ?? {};
  }

  /**
   * 按键读取尚未过期的缓存工具列表。
   *
   * @param {string} key 缓存键（`serverID|serverURL`）。
   * @returns {[Array<Object> | null, boolean]} `[tools, ok]` 元组。
   */
  get(key) {
    const item = this.items[key];
    if (!item || Date.now() > item.expiresAt) {
      return [null, false];
    }
    return [item.tools, true];
  }

  /**
   * 写入上游工具列表并设置 60 秒过期时间。
   *
   * @param {string} key 缓存键。
   * @param {Array<Object>} tools 工具列表。
   * @returns {void} 无返回值。
   */
  put(key, tools) {
    if (this.items == null) {
      this.items = {};
    }
    this.items[key] = new agentToolCatalogCacheEntry({
      tools,
      expiresAt: Date.now() + agentToolCatalogTTL,
    });
  }
}

let agentToolUpstreamCache = new agentToolCatalogCache({ items: {} });

/**
 * 重置上游 MCP 工具缓存（供测试调用）。
 *
 * @returns {void} 无返回值。
 */
function resetAgentToolCatalogCacheForTest() {
  agentToolUpstreamCache = new agentToolCatalogCache({ items: {} });
}

/**
 * 为工具名拼接 `<kind>__<name>` 命名空间前缀。
 *
 * @param {string} kind 工具分类前缀。
 * @param {string} name 原始工具名。
 * @returns {string} 带命名空间的工具名。
 */
function namespaceAgentTool(kind, name) {
  kind = (kind ?? "").trim();
  name = (name ?? "").trim();
  if (kind === "") {
    return name;
  }
  return kind + "__" + name;
}

/**
 * 将自定义 MCP 服务器的 ID 或名称规整为安全的字母数字下划线命名空间；与保留名冲突时回退 `"mcp"`。
 *
 * @param {string} id MCP 服务器 ID。
 * @param {string} name MCP 服务器名称。
 * @returns {string} 规范化命名空间前缀。
 */
function sanitizeAgentToolNamespace(id, name) {
  let raw = (id ?? "").trim().toLowerCase();
  if (raw === "") {
    raw = (name ?? "").trim().toLowerCase();
  }
  let out = raw.replace(/[^a-z0-9]/g, "_").replace(/^_+|_+$/g, "");
  while (out.includes("__")) {
    out = out.replaceAll("__", "_");
  }
  if (out === "" || out === "tapd" || out === "gongfeng" || out === "agentflow") {
    return "mcp";
  }
  return out;
}

/**
 * 去除模型调用工具名中可能携带的 `mcp__agentflow_session__` 或 `agentflow_session__` 前缀。
 *
 * @param {string} name 原始工具名。
 * @returns {string} 剥离前缀后的工具名。
 */
function stripAgentToolServerPrefix(name) {
  name = (name ?? "").trim();
  for (const prefix of ["mcp__" + agentToolSessionMCPName + "__", agentToolSessionMCPName + "__"]) {
    if (name.startsWith(prefix)) {
      name = name.slice(prefix.length);
    }
  }
  return name;
}

/**
 * 拆分带命名空间的工具名为 `[kind, tool, ok]`。
 *
 * @param {string} name 工具名。
 * @returns {[string, string, boolean]} `[kind, tool, ok]` 元组。
 */
function parseNamespacedAgentTool(name) {
  name = stripAgentToolServerPrefix(name);
  if (name === "") {
    return ["", "", false];
  }
  const idx = name.indexOf("__");
  if (idx < 0) {
    return ["", name, false];
  }
  const kind = name.slice(0, idx);
  const tool = name.slice(idx + 2);
  if (kind.trim() === "" || tool.trim() === "") {
    return ["", name, false];
  }
  return [kind, tool, true];
}

/**
 * 将指定模式与工具分类的白名单数组转换为查询映射表。
 *
 * @param {string} mode 会话工具模式（`AgentToolMode`）。
 * @param {string} kind 工具分类。
 * @returns {Record<string, boolean>} 工具名白名单映射。
 */
function agentToolKindAllowlist(mode, kind) {
  const out = {};
  for (const name of agentToolKindAllowlistNames(mode, kind) ?? []) {
    out[name] = true;
  }
  return out;
}

/**
 * 返回指定模式与工具分类下允许暴露的工具名列表。
 *
 * @param {string} mode 会话工具模式。
 * @param {string} kind 工具分类（`tapd`/`gongfeng`/`agentflow`）。
 * @returns {string[] | null} 允许的工具名数组或 `null`。
 */
function agentToolKindAllowlistNames(mode, kind) {
  const { AgentToolClarify, AgentToolAssistant, AgentToolScheduled } = require("./agent_tool_session.js");
  if (mode === AgentToolScheduled && kind !== "agentflow") {
    return null;
  }
  switch (kind) {
    case "tapd":
      return [
        "lookup_tapd_tool",
        "lookup_tool_param_schema",
        "tql_syntax_reference",
        "proxy_execute_tool",
        "stories_get",
        "stories_list",
        "bugs_get",
        "bugs_list",
        "tasks_get",
        "tasks_list",
        "comments_get",
        "comments_list",
      ];
    case "gongfeng": {
      const names = ["get_issue_detail", "get_issue_notes"];
      if (agentToolAllowsAssistantReads(mode)) {
        names.push(
          "get_commit_info",
          "get_commits_list",
          "get_project_detail",
          "get_repository_tree",
          "get_blob_content",
          "get_file_base64_content",
          "search_project_code",
          "search_project_issues",
          "search_merge_request",
          "get_merge_request_changes",
          "compare",
          "get_file_blame",
          "get_tag_list",
          "get_branch_list"
        );
      }
      return names;
    }
    case "agentflow":
      if (mode === AgentToolClarify) {
        return ["issues_get", "issues_list", "repositories_get", "projects_get"];
      }
      if (mode === AgentToolAssistant) {
        return agentflowAssistantReadToolNames();
      }
      if (mode === AgentToolScheduled) {
        return agentflowScheduledToolNames();
      }
      return null;
    default:
      return null;
  }
}

/**
 * 判断平台公开操作是否属于噪音或不应在 Agent 工具目录中暴露的端点。
 *
 * @param {string} name 平台操作名。
 * @returns {boolean} 是否应过滤。
 */
function agentflowNoisyTool(name) {
  switch (name) {
    case "health_get":
    case "capabilities_get":
    case "openapi_get":
    case "bootstrap_get":
    case "observability_spec_get":
    case "analytics_get":
    case "workflow_metrics_get":
    case "issues_chat_clarify_stream":
    case "runs_logs_download":
    case "issues_chat_clarify":
    case "issues_chat_clarify_cancel":
    case "clarification_chat":
    case "clarification_cancel":
      return true;
    default:
      return false;
  }
}

/**
 * 返回 AI 助手可调用的全部平台只读操作名列表。
 *
 * @returns {string[]} 平台只读工具名数组。
 */
function agentflowAssistantReadToolNames() {
  const names = [];
  for (const op of PublicOperations()) {
    if (!op.ReadOnly || agentflowNoisyTool(op.Name)) {
      continue;
    }
    names.push(op.Name);
  }
  return names;
}

/**
 * 返回当前审批模式放行直连调用的平台写入工具名列表（`assisted` 含审查，`auto` 直通）。
 *
 * @param {Object} exec 执行模式对象（`assistantExecMode`）。
 * @returns {string[] | null} 允许直连的平台写入工具名数组或 `null`。
 */
function agentflowAssistantWriteToolNames(exec) {
  if (!exec || !exec.AutoWrite) {
    return null;
  }
  const { assistantRiskyToolName } = require("./assistant_write.js"); // 尚未转写
  const names = [];
  for (const op of PublicOperations()) {
    if (op.ReadOnly || agentflowNoisyTool(op.Name)) {
      continue;
    }
    if (exec.ConfirmDangerous && assistantRiskyToolName(op.Name)) {
      continue;
    }
    names.push(op.Name);
  }
  return names;
}

/**
 * 校验 assistant 会话是否允许直接调用指定平台操作（只读始终放行，写入按审批模式判定）。
 *
 * @param {Object} exec 执行模式对象（`assistantExecMode`）。
 * @param {string} name 平台操作名。
 * @returns {boolean} 是否允许直接调用。
 */
function assistantPlatformToolAllowed(exec, name) {
  const { assistantPublicOperations, assistantRiskyToolName } = require("./assistant_write.js"); // 尚未转写
  const op = assistantPublicOperations[name];
  if (!op || agentflowNoisyTool(name)) {
    return false;
  }
  if (op.ReadOnly) {
    return true;
  }
  if (!exec || !exec.AutoWrite) {
    return false;
  }
  return !exec.ConfirmDangerous || !assistantRiskyToolName(name);
}

/**
 * 返回定时任务模式下允许调用的全部非噪音平台操作名列表。
 *
 * @returns {string[]} 平台操作名数组。
 */
function agentflowScheduledToolNames() {
  const names = [];
  for (const op of PublicOperations()) {
    if (agentflowNoisyTool(op.Name)) {
      continue;
    }
    names.push(op.Name);
  }
  return names;
}

/**
 * 判断模式是否允许使用助手级只读扩展工具（如工蜂代码检索与 MR 变更查看）。
 *
 * @param {string} mode 会话工具模式。
 * @returns {boolean} 是否允许。
 */
function agentToolAllowsAssistantReads(mode) {
  const { AgentToolAssistant, AgentToolScheduled } = require("./agent_tool_session.js");
  return mode === AgentToolAssistant || mode === AgentToolScheduled;
}

/**
 * 判断某分类下的指定工具名在当前会话模式下是否允许调用。
 *
 * @param {string} mode 会话工具模式。
 * @param {string} kind 工具分类。
 * @param {string} tool 工具原名。
 * @returns {boolean} 是否允许。
 */
function agentToolNameAllowed(mode, kind, tool) {
  const { AgentToolAssistant, AgentToolScheduled, AgentToolReport } = require("./agent_tool_session.js");
  const { clarifyMCPWriteName } = require("./clarify_mcp.js"); // 尚未转写
  tool = (tool ?? "").trim();
  if (mode === AgentToolReport || tool === "") {
    return false;
  }
  if ((mode === AgentToolScheduled || mode === AgentToolAssistant) && kind !== "agentflow") {
    return true;
  }
  const allowed = agentToolKindAllowlist(mode, kind);
  if (Object.keys(allowed).length > 0) {
    return Boolean(allowed[tool]);
  }
  if (kind === "other") {
    return !clarifyMCPWriteName(tool);
  }
  return false;
}

/**
 * 校验 TAPD `proxy_execute_tool` 内部调用的目标工具名是否允许执行。
 *
 * @param {string} mode 会话工具模式。
 * @param {string} name 内部 TAPD 工具名。
 * @returns {boolean} 是否允许。
 */
function tapdInnerToolAllowed(mode, name) {
  const { AgentToolAssistant, AgentToolScheduled } = require("./agent_tool_session.js");
  const { normalizeClarifyTAPDTool, clarifyMCPWriteName } = require("./clarify_mcp.js"); // 尚未转写
  name = normalizeClarifyTAPDTool((name ?? "").trim());
  if (name === "" || name === "proxy_execute_tool") {
    return false;
  }
  if (mode === AgentToolScheduled || mode === AgentToolAssistant) {
    return true;
  }
  if (!agentToolNameAllowed(mode, "tapd", name)) {
    return false;
  }
  return !clarifyMCPWriteName(name);
}

/**
 * 为当前工具会话构建完整且缓存化的工具目录（区分工作区模式、SOP 设计器模式、仅终态模式与普通平台模式）。
 *
 * @param {AbortSignal} ctx 调用取消信号。
 * @param {Object | null} session 会话对象（`AgentToolSession`）。
 * @returns {agentToolDescriptor[] | null} 工具描述符数组。
 */
function buildCatalog(ctx, session) {
  const {
    AgentToolClarify,
    AgentToolAssistant,
    AgentToolScheduled,
    AgentToolReport,
    logAgentToolEvent,
  } = require("./agent_tool_session.js");
  const { terminalToolDescriptors } = require("./agent_tool_terminal.js");
  const { mainBotBrowserTools } = require("./assistant_browser.js");
  const { workspaceIntegrationCatalog, mainBotWorkspaceTools } = require("./assistant_workspace.js"); // 尚未转写
  const { classifyClarifyMCP } = require("./clarify_mcp.js"); // 尚未转写
  const { clarifySourceTools } = require("./clarify_source.js"); // 尚未转写
  const { assistantPublicOperations, assistantDeferredSOPTool } = require("./assistant_write.js"); // 尚未转写
  const { publishArtifactDescriptor } = require("./space_artifacts.js"); // 尚未转写
  const { truncateRunes } = require("./assistant.js");

  if (session != null && session.RuntimeMode === AssistantModeWorkspace) {
    const out = workspaceIntegrationCatalog(session);
    for (let i = 0; i < out.length; i++) {
      if (out[i].Name === "workbench_workspace_open") {
        out[i] = this.workspaceOpenDescriptorFor(session);
      }
    }
    for (const server of session.MCPServers ?? []) {
      if (!session.SelectedMCPIDs || !session.SelectedMCPIDs[server.ID]) {
        continue;
      }
      const kind = classifyClarifyMCP(server);
      if (kind === "agentflow") {
        continue;
      }
      const prefix = kind === "other" ? sanitizeAgentToolNamespace(server.ID, server.Name) : kind;
      let tools;
      try {
        tools = this.listUpstreamTools(ctx, session, server);
      } catch (_err) {
        continue;
      }
      for (const tool of tools ?? []) {
        out.push(
          new agentToolDescriptor({
            Name: namespaceAgentTool(prefix, tool.Name),
            Description: tool.Description,
            InputSchema: defaultToolSchema(tool.InputSchema),
            OutputSchema: tool.OutputSchema,
            Annotations: tool.Annotations,
            Kind: kind,
            ServerID: server.ID,
            UpstreamName: tool.Name,
          })
        );
      }
    }
    return out;
  }
  if (session == null) {
    return null;
  }
  if (session.sopDesigner()) {
    return sopDesignerCatalog(session);
  }
  if (session.terminalOnly || session.Mode === AgentToolReport) {
    return terminalToolDescriptors(session.Mode, session.ExecMode);
  }
  if (session.catalog && session.catalog.length > 0) {
    return session.catalog.slice();
  }
  const clarifyRepos = session.clarifyRepos && Object.keys(session.clarifyRepos).length > 0;
  const out = [];
  if (session.Mode === AgentToolClarify && clarifyRepos) {
    out.push(...clarifySourceTools);
  }
  const seen = {};
  for (const server of session.MCPServers ?? []) {
    const kind = classifyClarifyMCP(server);
    const prefix = kind === "other" ? sanitizeAgentToolNamespace(server.ID, server.Name) : kind;
    let tools;
    try {
      tools = this.listUpstreamTools(ctx, session, server);
    } catch (err) {
      logAgentToolEvent("catalog-hide", "mode=" + session.Mode, "kind=" + kind, "err=" + truncateRunes(err.message, 120));
      const diag = session.diagnostics();
      if (diag) {
        diag.platform(
          "mcp.upstream_catalog_failed",
          `外部 MCP 服务 ${server.Name}（${kind}）拉取工具列表失败：${err.message}`,
          session.User
        );
      }
      continue;
    }
    for (const tool of tools ?? []) {
      if (!agentToolNameAllowed(session.Mode, kind, tool.Name)) {
        continue;
      }
      const name = namespaceAgentTool(prefix, tool.Name);
      if (seen[name]) {
        continue;
      }
      seen[name] = true;
      const desc = (tool.Description ?? "").trim() || `${server.Name} ${tool.Name}`;
      out.push(
        new agentToolDescriptor({
          Name: name,
          Description: desc,
          InputSchema: defaultToolSchema(tool.InputSchema),
          OutputSchema: tool.OutputSchema,
          Annotations: tool.Annotations,
          Kind: kind,
          ServerID: server.ID,
          UpstreamName: tool.Name,
        })
      );
    }
  }
  if (
    session.Mode === AgentToolAssistant ||
    session.Mode === AgentToolClarify ||
    session.Mode === AgentToolScheduled
  ) {
    for (const name of agentToolKindAllowlistNames(session.Mode, "agentflow") ?? []) {
      if (session.Mode === AgentToolScheduled && session.ExecMode && session.ExecMode.DeferSOP && assistantDeferredSOPTool(name)) {
        continue;
      }
      const ns = namespaceAgentTool("agentflow", name);
      if (seen[ns]) {
        continue;
      }
      seen[ns] = true;
      const op = assistantPublicOperations[name];
      if (!op) {
        continue;
      }
      out.push(
        new agentToolDescriptor({
          Name: ns,
          Description: `${op.Description} (${op.Method} ${op.Path})`,
          InputSchema: Buffer.from(JSON.stringify(platformToolInputSchema(op)), "utf8"),
          Kind: "agentflow",
          UpstreamName: name,
        })
      );
    }
  }
  if (session.Mode === AgentToolAssistant) {
    for (const name of agentflowAssistantWriteToolNames(session.ExecMode) ?? []) {
      const ns = namespaceAgentTool("agentflow", name);
      if (seen[ns]) {
        continue;
      }
      seen[ns] = true;
      const op = assistantPublicOperations[name];
      if (!op) {
        continue;
      }
      const writePolicy =
        session.ExecMode && session.ExecMode.ReviewWrites
          ? "平台写入工具（执行前由独立 AI 审查并直接决定放行或拒绝，无需人工确认）："
          : "平台写入工具（已授权直接执行）：";
      out.push(
        new agentToolDescriptor({
          Name: ns,
          Description: `${writePolicy}${op.Description} (${op.Method} ${op.Path})`,
          InputSchema: Buffer.from(JSON.stringify(platformToolInputSchema(op)), "utf8"),
          Kind: "agentflow",
          UpstreamName: name,
        })
      );
    }
    out.push(
      new agentToolDescriptor({
        Name: "workbench_tool_schema",
        Description: "读取平台工具的准确参数契约。提交写入草稿前先读取对应工具 schema；不要猜字段、路径或参数包装。",
        InputSchema: Buffer.from(
          '{"type":"object","properties":{"name":{"type":"string"}},"required":["name"],"additionalProperties":false}',
          "utf8"
        ),
        Kind: "workbench",
      })
    );
    if ((session.SpaceID ?? "").trim() !== "") {
      out.push(publishArtifactDescriptor(session, false));
    }
  }
  if ((mainBotWorkspaceTools(session) ?? []).length > 0) {
    out.push(this.workspaceOpenDescriptorFor(session));
  }
  out.push(...(mainBotBrowserTools(session) ?? []));
  out.push(...(terminalToolDescriptors(session.Mode, session.ExecMode) ?? []));
  session.catalog = out.slice();
  return out;
}

/**
 * 拉取并缓存单个上游 MCP 服务器的工具列表（命中 60 秒缓存时直接返回）。
 *
 * @param {AbortSignal} ctx 调用取消信号。
 * @param {Object} session 会话对象（`AgentToolSession`）。
 * @param {Object} server MCP 服务器定义（`domain.MCPServerDefinition`）。
 * @returns {Array<Object>} 上游工具列表（`mcpclient.Tool[]`）。
 */
function listUpstreamTools(ctx, session, server) {
  const { AgentToolClarify } = require("./agent_tool_session.js");
  const { bindAssistantMCP } = require("./assistant_mcp.js"); // 尚未转写
  const key = (server.ID ?? "").trim() + "|" + (server.URL ?? "").trim();
  const [cached, ok] = agentToolUpstreamCache.get(key);
  if (ok) {
    return cached;
  }
  let caller = session.User;
  if (server.Scope !== "personal" && session.Mode === AgentToolClarify) {
    caller = this.clarifyMCPUser(new Issue({ ProjectID: session.ProjectID }), session.User);
  }
  const bound = bindAssistantMCP(this.repo, server, caller);
  const client = mcpclient.New(bound.URL, bound.Headers).WithTimeout(20 * 1000);
  const tools = client.ListToolsContext(ctx);
  agentToolUpstreamCache.put(key, tools);
  return tools;
}

/**
 * 兜底返回有效的默认工具 `inputSchema`（空或 `null` 时返回 `{"type":"object"}`）。
 *
 * @param {Buffer | string | null} raw 原始 Schema。
 * @returns {Buffer} 合法的 JSON Schema 字节缓冲区。
 */
function defaultToolSchema(raw) {
  if (!raw || raw.length === 0 || String(raw) === "null") {
    return Buffer.from('{"type":"object"}', "utf8");
  }
  return Buffer.isBuffer(raw) ? raw : Buffer.from(typeof raw === "string" ? raw : JSON.stringify(raw), "utf8");
}

/**
 * 为平台操作生成 MCP 输入 JSON Schema。
 *
 * @param {Object} op 平台操作定义（`application.Operation`）。
 * @returns {Record<string, any>} JSON Schema 对象。
 */
function platformToolInputSchema(op) {
  return ToolInputSchema(op);
}

/**
 * 在已构建的工具目录中按去前缀名称查找工具描述符。
 *
 * @param {agentToolDescriptor[]} catalog 工具目录数组。
 * @param {string} name 工具名。
 * @returns {[agentToolDescriptor, boolean]} `[descriptor, found]` 元组。
 */
function lookupAgentTool(catalog, name) {
  name = stripAgentToolServerPrefix(name);
  for (const item of catalog ?? []) {
    if (item.Name === name) {
      return [item, true];
    }
  }
  return [new agentToolDescriptor(), false];
}

/**
 * 对工具返回文本执行用户密钥脱敏与 `Authorization` 请求头值脱敏。
 *
 * @param {string} text 原始工具返回文本。
 * @param {Object} user 当前用户对象（`domain.User`）。
 * @returns {string} 脱敏后的文本。
 */
function redactAgentToolResult(text, user) {
  const { redactAssistantSecrets } = require("./assistant_secret_stream.js"); // 尚未转写
  return redactAuthorizationValues(redactAssistantSecrets((text ?? "").trim(), user));
}

/**
 * 将文本中出现的 `authorization: ...` 或 `authorization=...` 凭据值替换为 `[redacted]`。
 *
 * @param {string} text 原始文本。
 * @returns {string} 脱敏后的文本。
 */
function redactAuthorizationValues(text) {
  if (!text) {
    return text;
  }
  let out = "";
  const lower = text.toLowerCase();
  let start = 0;
  while (true) {
    const relIdx = lower.indexOf("authorization", start);
    if (relIdx < 0) {
      out += text.slice(start);
      break;
    }
    const idx = relIdx;
    out += text.slice(start, idx);
    const rest = text.slice(idx);
    const colon = rest.search(/[:=]/);
    if (colon < 0 || colon > 24) {
      out += "authorization";
      start = idx + "authorization".length;
      continue;
    }
    out += rest.slice(0, colon + 1);
    let cursor = colon + 1;
    while (cursor < rest.length && (rest[cursor] === " " || rest[cursor] === '"' || rest[cursor] === "'")) {
      out += rest[cursor];
      cursor++;
    }
    out += "[redacted]";
    while (
      cursor < rest.length &&
      rest[cursor] !== '"' &&
      rest[cursor] !== "'" &&
      rest[cursor] !== "," &&
      rest[cursor] !== "}" &&
      rest[cursor] !== "\n" &&
      rest[cursor] !== "\r"
    ) {
      cursor++;
    }
    start = idx + cursor;
    if (start > text.length) {
      break;
    }
  }
  return out;
}

/**
 * 将文本包装为标准 MCP 工具调用响应对象（自动补齐尾部换行）。
 *
 * @param {string} text 返回文本。
 * @param {boolean} isError 是否标记为错误。
 * @returns {Record<string, any>} MCP 工具结果对象。
 */
function mcpToolTextResult(text, isError) {
  if (!text.endsWith("\n")) {
    text += "\n";
  }
  return {
    content: [{ type: "text", text }],
    isError: Boolean(isError),
  };
}

/**
 * 构建 SOP 设计器会话的受限工具目录：仅包含指定只读平台工具、Schema 查询工具与终态草稿提交工具。
 *
 * @param {Object} session 会话对象（`AgentToolSession`）。
 * @returns {agentToolDescriptor[]} SOP 设计器工具目录。
 */
function sopDesignerCatalog(session) {
  const { terminalToolDescriptors } = require("./agent_tool_terminal.js");
  const { sopDesignerReadTools } = require("./assistant_sop_designer.js"); // 尚未转写
  const { assistantPublicOperations } = require("./assistant_write.js"); // 尚未转写
  if (session.terminalOnly) {
    return terminalToolDescriptors(session.Mode, session.ExecMode);
  }
  const out = [];
  for (const name of sopDesignerReadTools ?? []) {
    const op = assistantPublicOperations[name];
    if (!op || !op.ReadOnly) {
      continue;
    }
    out.push(
      new agentToolDescriptor({
        Name: namespaceAgentTool("agentflow", name),
        Description: `${op.Description} (${op.Method} ${op.Path})`,
        InputSchema: Buffer.from(JSON.stringify(platformToolInputSchema(op)), "utf8"),
        Kind: "agentflow",
        UpstreamName: name,
      })
    );
  }
  out.push(
    new agentToolDescriptor({
      Name: "workbench_tool_schema",
      Description: "读取平台工具的准确参数契约。提交 workflows_save 草稿前先读取它的 schema；不要猜字段或参数包装。",
      InputSchema: Buffer.from(
        '{"type":"object","properties":{"name":{"type":"string"}},"required":["name"],"additionalProperties":false}',
        "utf8"
      ),
      Kind: "workbench",
    })
  );
  out.push(...(terminalToolDescriptors(session.Mode, session.ExecMode) ?? []));
  return out;
}

/**
 * 将本文件的跨文件方法挂载到 `agentToolGateway.prototype`。
 *
 * @param {Function} GatewayClass `agentToolGateway` 构造函数。
 * @returns {void} 无返回值。
 */
function attachAgentToolCatalogMethods(GatewayClass) {
  GatewayClass.prototype.buildCatalog = buildCatalog;
  GatewayClass.prototype.listUpstreamTools = listUpstreamTools;
}

module.exports = {
  agentToolCatalogTTL,
  agentToolSessionMCPName,
  errAgentToolInvalidSession,
  errAgentToolTerminalCommitted,
  errAgentToolUnknown,
  errAgentToolForbidden,
  agentToolDescriptor,
  agentToolCatalogCache,
  agentToolCatalogCacheEntry,
  agentToolUpstreamCache,
  resetAgentToolCatalogCacheForTest,
  namespaceAgentTool,
  sanitizeAgentToolNamespace,
  stripAgentToolServerPrefix,
  parseNamespacedAgentTool,
  agentToolKindAllowlist,
  agentToolKindAllowlistNames,
  agentflowNoisyTool,
  agentflowAssistantReadToolNames,
  agentflowAssistantWriteToolNames,
  assistantPlatformToolAllowed,
  agentflowScheduledToolNames,
  agentToolAllowsAssistantReads,
  agentToolNameAllowed,
  tapdInnerToolAllowed,
  defaultToolSchema,
  platformToolInputSchema,
  lookupAgentTool,
  redactAgentToolResult,
  redactAuthorizationValues,
  mcpToolTextResult,
  sopDesignerCatalog,
  attachAgentToolCatalogMethods,
};
