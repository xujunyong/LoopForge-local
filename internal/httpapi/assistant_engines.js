"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_engines.go
 * 职责边界：管理助手支持的 CLI 引擎枚举、模型前缀解析、用户凭据读取、远程网关模型自动发现与缓存、
 * Cursor 自动模型目录持久化、引擎锁定校验，以及会话引擎状态文件（engine.json）读写。
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { AgentCLIExecutorKinds } = require("../domain/agent.js");
const { UserCredentialUpdate, AgentCLICredentialUpdate } = require("../repo/users.js");
const {
  AgentCLIKinds,
  AgentCLILabel,
  IsAgentCLI,
  AgentCLICursor,
  AgentCLIAntigravity,
  AgentCLIProtocol,
  AgentCLIProtocolMessages,
  AgentCLIProtocolChat,
  AgentCLIProtocolResponses,
  AgentCLIProtocolGemini,
} = require("../runtime/agent_cli.js");
const { assistantModelEffortsForBaseURL, assistantCursorCatalog } = require("./assistant_effort.js");

const assistantEngineCodeBuddy = "codebuddy";
const assistantEngineCodex = "codex";
const assistantEngineClaude = "claude-code";

const assistantDiscoveryTTL = 10 * 60 * 1000;
const assistantDiscoveryFailureTTL = 60 * 1000;
const assistantDiscoveryTimeout = 4 * 1000;
const assistantDiscoveryMaxModels = 100;

/**
 * 远程网关模型发现缓存（对应 Go sync.Map，key -> assistantDiscoveryEntry）。
 */
const assistantDiscoveryCache = new Map();

/**
 * Cursor 自动模型目录缓存（对应 Go sync.Map）。
 */
const assistantCursorModelsCache = new Map();

/**
 * Cursor 模型目录后台刷新去重表（对应 Go sync.Map）。
 */
const assistantCursorModelsInflight = new Map();

/**
 * 对话输入框 CLI 切换器的单个选项。
 */
class assistantEngineOption {
  /**
   * 构造 CLI 引擎选项。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.ID = init.ID || "";
    this.Name = init.Name || "";
    this.Configured = Boolean(init.Configured);
    this.Personal = Boolean(init.Personal);
    this.Credential = init.Credential || "";
    this.ServerMissing = Boolean(init.ServerMissing);
    this.ServerInstallable = Boolean(init.ServerInstallable);
  }
}

/**
 * 已发现或已保存的模型条目。
 */
class assistantDiscoveredModel {
  /**
   * 构造模型条目对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.ID = init.ID || "";
    this.Name = init.Name || "";
    this.Efforts = init.Efforts || null;
    this.DefaultEffort = init.DefaultEffort || "";
    this.ReasoningEfforts = init.ReasoningEfforts !== undefined ? init.ReasoningEfforts : null;
    this.DiscoveredReasoningEfforts = init.DiscoveredReasoningEfforts !== undefined ? init.DiscoveredReasoningEfforts : null;
  }
}

/**
 * 模型发现缓存条目。
 */
class assistantDiscoveryEntry {
  /**
   * 构造缓存条目。
   * @param {object} [init={}] 初始字段（models、expires）。
   */
  constructor(init = {}) {
    this.models = Array.isArray(init.models) ? init.models : null;
    this.expires = init.expires || null;
  }
}

/**
 * 记录个人对话当前原生转录归属的 CLI 引擎与修订状态（持久化至 engine.json）。
 */
class assistantEngineState {
  /**
   * 构造引擎状态对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.HistoryRevision = init.HistoryRevision || 0;
    this.Engine = init.Engine || "";
    this.SessionID = init.SessionID || "";
    this.Unstarted = Boolean(init.Unstarted);
    this.WorkspaceRepositoryHash = init.WorkspaceRepositoryHash || "";
  }
}

/**
 * 返回除 CodeBuddy 之外的所有 CLI 引擎列表（按切换器展示顺序）。
 * @returns {string[]} 引擎标识数组。
 */
function assistantCLIEngines() {
  return [assistantEngineCodex, assistantEngineClaude, ...(AgentCLIKinds || [])];
}

/**
 * 从可能带引擎前缀的模型 ID 中拆出引擎名与裸模型 ID；无前缀的历史 ID 默认归属 CodeBuddy。
 * @param {string} id 模型 ID。
 * @returns {[string, string]} [引擎标识, 裸模型 ID]。
 */
function assistantModelEngine(id) {
  id = (id || "").trim();
  if (id.startsWith(assistantEngineCodeBuddy + ":")) {
    return [assistantEngineCodeBuddy, id.slice(assistantEngineCodeBuddy.length + 1).trim()];
  }
  for (const engine of assistantCLIEngines()) {
    if (id.startsWith(engine + ":")) {
      return [engine, id.slice(engine.length + 1).trim()];
    }
  }
  return [assistantEngineCodeBuddy, id];
}

/**
 * 返回启用某 CLI 所需的个人配置字段名。
 * @param {string} engine 引擎标识。
 * @returns {string} 个人配置字段名。
 */
function assistantEngineCredentialField(engine) {
  switch (engine) {
    case assistantEngineCodeBuddy:
      return "codeBuddyApiKey";
    case assistantEngineCodex:
      return "codexApiKey";
    case assistantEngineClaude:
      return "claudeCodeApiKey";
    default:
      return "agentCli." + engine;
  }
}

/**
 * 列出所有 CLI 引擎及其配置状态（无论用户是否已配置），供前端切换器渲染。
 * @param {object} user 用户对象（domain.User）。
 * @param {boolean} sponsored 平台是否为 CodeBuddy 提供共享赞助 Key。
 * @returns {assistantEngineOption[]} 引擎选项列表。
 */
function assistantEngineOptions(user, sponsored) {
  const engines = [assistantEngineCodeBuddy, ...assistantCLIEngines()];
  const out = [];
  for (const engine of engines) {
    const [key] = assistantEngineCredential(user, engine);
    out.push(
      new assistantEngineOption({
        ID: engine,
        Name: assistantEngineLabel(engine),
        Configured: key !== "" || (engine === assistantEngineCodeBuddy && sponsored),
        Personal: key !== "",
        Credential: assistantEngineCredentialField(engine),
      })
    );
  }
  return out;
}

/**
 * 返回 CLI 引擎的展示名称。
 * @param {string} engine 引擎标识。
 * @returns {string} 引擎展示名。
 */
function assistantEngineLabel(engine) {
  switch (engine) {
    case assistantEngineCodex:
      return "Codex";
    case assistantEngineClaude:
      return "Claude Code";
    case assistantEngineCodeBuddy:
    case "":
      return "CodeBuddy";
    default:
      return AgentCLILabel(engine);
  }
}

/**
 * 读取用户为指定引擎配置的 API Key 与 Base URL。
 * @param {object} user 用户对象（domain.User）。
 * @param {string} engine 引擎标识。
 * @returns {[string, string]} [apiKey, baseURL]。
 */
function assistantEngineCredential(user, engine) {
  if (!user) {
    return ["", ""];
  }
  switch (engine) {
    case assistantEngineCodex:
      return [(user.CodexAPIKey || "").trim(), (user.CodexBaseURL || "").trim()];
    case assistantEngineClaude:
      return [(user.ClaudeCodeAPIKey || "").trim(), (user.ClaudeCodeBaseURL || "").trim()];
    case assistantEngineCodeBuddy:
      return [(user.CodeBuddyAPIKey || "").trim(), (user.CodeBuddyBaseURL || "").trim()];
  }
  const cred = (user.AgentCLICredentials && user.AgentCLICredentials[engine]) || {};
  let baseURL = "";
  if (IsAgentCLI(engine) && engine !== AgentCLICursor) {
    baseURL = (cred.BaseURL || "").trim();
  }
  return [(cred.APIKey || "").trim(), baseURL];
}

/**
 * 返回第三方 Agent CLI 使用的接口协议；非 Agent CLI 返回空字符串。
 * @param {object} user 用户对象。
 * @param {string} engine 引擎标识。
 * @returns {string} 接口协议标识。
 */
function assistantEngineProtocol(user, engine) {
  if (!IsAgentCLI(engine)) {
    return "";
  }
  const cred = (user && user.AgentCLICredentials && user.AgentCLICredentials[engine]) || {};
  return AgentCLIProtocol(engine, cred.Protocol || "");
}

/**
 * 判断引擎/协议对应的模型列表接口是否采用 Anthropic 规范（{base}/v1/models + x-api-key）。
 * @param {string} engine 引擎标识。
 * @param {string} protocol 接口协议标识。
 * @returns {boolean} 是否为 Anthropic 模型列表接口。
 */
function assistantEngineAnthropicModels(engine, protocol) {
  return engine === assistantEngineClaude || protocol === AgentCLIProtocolMessages;
}

/**
 * 判断用户是否为 Antigravity 配置了自定义端点或 Chat 协议。
 * @param {object} user 用户对象。
 * @returns {boolean} 是否使用自定义端点。
 */
function antigravityUsesCustomEndpoint(user) {
  const [, baseURL] = assistantEngineCredential(user, AgentCLIAntigravity);
  return baseURL !== "" || assistantEngineProtocol(user, AgentCLIAntigravity) === AgentCLIProtocolChat;
}

/**
 * 读取用户为指定引擎保存的自定义模型目录。
 * @param {object} user 用户对象。
 * @param {string} engine 引擎标识。
 * @returns {object[]} 模型列表（domain.CLIModel[]）。
 */
function assistantEngineCustomModels(user, engine) {
  if (!user) {
    return [];
  }
  switch (engine) {
    case assistantEngineCodeBuddy:
      return user.CodeBuddyModels || [];
    case assistantEngineCodex:
      return user.CodexModels || [];
    case assistantEngineClaude:
      return user.ClaudeCodeModels || [];
    default: {
      const cred = (user.AgentCLICredentials && user.AgentCLICredentials[engine]) || {};
      return cred.Models || [];
    }
  }
}

/**
 * 返回指定引擎的内置模型目录（用于官方端点或远程网关未返回模型列表时兜底）。
 * @param {string} engine 引擎标识。
 * @returns {assistantDiscoveredModel[]} 内置模型列表。
 */
function assistantEngineBuiltinModels(engine) {
  const { executorModelCatalogs } = require("./executor_models.js"); // 尚未转写的同包文件，保留未来路径
  const { assistantFixedCatalog } = require("./assistant_models.js"); // 尚未转写的同包文件，保留未来路径
  const catalogKey = engine === assistantEngineClaude ? "claude" : engine;
  const catalogs = executorModelCatalogs("", assistantFixedCatalog());
  const entry = catalogs && catalogs[catalogKey];
  const out = [];
  for (const model of (entry && entry.Models) || []) {
    out.push(new assistantDiscoveredModel({ ID: model.ID, Name: model.Name }));
  }
  return out;
}

/**
 * 校验模型 ID 是否安全合法，避免进入 CLI 参数或 TOML 配置时发生注入。
 * @param {string} model 裸模型 ID。
 * @returns {boolean} 是否合法。
 */
function assistantValidEngineModel(model) {
  if (!model || model.length > 128 || model.startsWith("-")) {
    return false;
  }
  for (const ch of model) {
    const code = ch.codePointAt(0);
    if (code <= 0x20 || code === 0x7f || ch === '"' || ch === "'" || ch === "`" || ch === "\\") {
      return false;
    }
  }
  return true;
}

/**
 * 识别对话中最近一条助手自有回复所使用的 CLI 引擎（角色代理回复不计入）。
 * @param {object[]} messages 对话消息列表。
 * @param {...string} legacyExecutor 历史会话保存的旧版执行器候选值。
 * @returns {string} 锁定的引擎标识；尚无自有回复时返回空字符串。
 */
function assistantConversationEngine(messages, ...legacyExecutor) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.Role !== "assistant" || m.SpeakerAgentID !== "" || (m.Model || "").trim() === "") {
      continue;
    }
    if (assistantModelHasEnginePrefix(m.Model)) {
      const [engine] = assistantModelEngine(m.Model);
      return engine;
    }
    const legacy = assistantLegacyExecutor(...legacyExecutor);
    if (legacy !== "" && legacy !== assistantEngineCodeBuddy) {
      return legacy;
    }
    const [engine] = assistantModelEngine(m.Model);
    return engine;
  }
  return "";
}

/**
 * 判断模型 ID 是否带有显式引擎前缀（如 "codex:"）。
 * @param {string} id 模型 ID。
 * @returns {boolean} 是否带前缀。
 */
function assistantModelHasEnginePrefix(id) {
  id = (id || "").trim();
  for (const engine of [assistantEngineCodeBuddy, ...assistantCLIEngines()]) {
    if (id.startsWith(engine + ":")) {
      return true;
    }
  }
  return false;
}

/**
 * 将历史会话保存的旧版 Executor 字段映射为标准引擎标识；CodeBuddy 或空值保持未设置。
 * @param {...string} candidates 候选旧执行器字段值。
 * @returns {string} 引擎标识或空字符串。
 */
function assistantLegacyExecutor(...candidates) {
  for (const raw of candidates) {
    const id = (raw || "").trim().toLowerCase();
    if (id === assistantEngineCodex) {
      return assistantEngineCodex;
    }
    if (id === "claude" || id === assistantEngineClaude) {
      return assistantEngineClaude;
    }
    if (id === "" || id === assistantEngineCodeBuddy) {
      continue;
    }
    for (const kind of AgentCLIExecutorKinds || []) {
      if (kind.toLowerCase() === id) {
        return kind;
      }
    }
  }
  return "";
}

/**
 * 校验本次请求的模型是否尝试中途切换已锁定对话的 CLI 引擎，若违规则返回中文拒绝说明。
 * @param {string} locked 对话已锁定的引擎标识。
 * @param {string} model 请求的模型 ID。
 * @returns {string} 拒绝原因；允许时返回空字符串。
 */
function assistantEngineSwitchRefusal(locked, model) {
  const [engine] = assistantModelEngine(model);
  if (locked === "" || locked === engine) {
    return "";
  }
  return `这个对话由 ${assistantEngineLabel(locked)} 回复，不能中途切换 CLI；请新建对话后使用 ${assistantEngineLabel(engine)}`;
}

/**
 * 构造缺少指定引擎 API Key 的提示文案。
 * @param {string} engine 引擎标识。
 * @returns {string} 提示文案。
 */
function assistantEngineMissingKey(engine) {
  const label = assistantEngineLabel(engine);
  return `请先在个人配置中配置 ${label} API Key 后再使用 ${label} 模型`;
}

/**
 * 校验本轮对话所使用的用户凭据（或执行机器本机登录），并规范化模型 ID。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} stored 存储的用户对象（domain.User）。
 * @param {string} model 请求的模型 ID。
 * @param {boolean} runnerLogin 是否使用执行机器本机登录。
 * @returns {[object, string, string]} [生效用户对象, 规范化模型 ID, 错误提示文案]。
 */
function assistantTurnUser(stored, model, runnerLogin) {
  const {
    assistantDefaultModel,
    assistantSponsoredModelFor,
    errAssistantSponsoredModel,
  } = require("./assistant_models.js"); // 尚未转写的同包文件，保留未来路径
  const [engine, rawID] = assistantModelEngine(model);
  if (engine !== assistantEngineCodeBuddy) {
    const id = rawID === "" ? assistantDefaultModel : rawID;
    if (!assistantValidEngineModel(id)) {
      return [stored, "", "模型 ID 无效"];
    }
    const [key] = assistantEngineCredential(stored, engine);
    if (!runnerLogin && key === "") {
      return [stored, "", assistantEngineMissingKey(engine)];
    }
    return [stored, engine + ":" + id, ""];
  }
  const [user, shared, ok] = this.assistantChatUser(stored);
  if (!ok) {
    return [stored, "", "请先在个人配置中配置自己的 CodeBuddy API Key"];
  }
  if (shared && shared.length > 0) {
    const [forced, allowed] = assistantSponsoredModelFor(shared, rawID);
    if (!allowed) {
      return [stored, "", errAssistantSponsoredModel(shared)];
    }
    model = forced;
  }
  return [user, model, ""];
}

/**
 * 结合用户个人配置与目录，返回当前允许使用的模型 ID。
 * @param {string} id 请求的模型 ID。
 * @param {object} catalog CodeBuddy 模型目录（assistantModelCatalog）。
 * @param {object} user 用户对象。
 * @returns {string} 允许的模型 ID。
 */
function assistantAllowedUserModel(id, catalog, user) {
  const { assistantAllowedModel } = require("./assistant_models.js"); // 尚未转写的同包文件，保留未来路径
  const [engine, model] = assistantModelEngine(id);
  if (engine === assistantEngineCodeBuddy) {
    return assistantAllowedModel(model, catalog);
  }
  const [key] = assistantEngineCredential(user, engine);
  if (key === "" || !assistantValidEngineModel(model)) {
    return catalog.Default;
  }
  return engine + ":" + model;
}

/**
 * 解析本轮模型；当 exact 为 true 且非默认模型时，要求所选模型仍存在于目录中。
 * @param {string} requested 请求的模型 ID。
 * @param {object} catalog 模型目录。
 * @param {object} user 用户对象。
 * @param {boolean} exact 是否严格校验模型存在性。
 * @returns {string} 生效模型 ID；严格校验不通过时抛出错误。
 */
function assistantTurnCatalogModel(requested, catalog, user, exact) {
  const { assistantDefaultModel, codeBuddyIsDefaultModel } = require("./assistant_models.js"); // 尚未转写的同包文件，保留未来路径
  const model = assistantAllowedUserModel(requested, catalog, user);
  const [engine, id] = assistantModelEngine(requested);
  const useDefault =
    id === "" || id === assistantDefaultModel || (engine === assistantEngineCodeBuddy && codeBuddyIsDefaultModel(id));
  if (exact && !useDefault) {
    const [selectedEngine, selectedID] = assistantModelEngine(model);
    if (selectedEngine !== engine || selectedID !== id) {
      throw new Error(`模型 ${id} 已不在当前目录，请重新选择模型`);
    }
  }
  return model;
}

/**
 * 规范化定时任务中配置的模型 ID，保留合法的引擎前缀选择。
 * @param {string} id 定时任务模型 ID。
 * @param {object} catalog 模型目录。
 * @returns {string} 规范化后的模型 ID。
 */
function assistantScheduledModel(id, catalog) {
  const { assistantDefaultModel, assistantAllowedModel } = require("./assistant_models.js"); // 尚未转写的同包文件，保留未来路径
  const [engine, model] = assistantModelEngine(id);
  if (assistantValidEngineModel(model)) {
    if (engine !== assistantEngineCodeBuddy || (model === assistantDefaultModel && assistantModelHasEnginePrefix(id))) {
      return engine + ":" + model;
    }
    return model;
  }
  return assistantAllowedModel(id, catalog);
}

/**
 * 解析指定引擎的模型列表（优先已保存目录，其次自定义网关发现，Cursor 支持后台自动刷新）。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} user 用户对象。
 * @param {string} engine 引擎标识。
 * @returns {[assistantDiscoveredModel[], boolean]} [模型列表, Cursor 目录是否正在后台刷新]。
 */
function assistantDiscoveredModelsFor(ctx, user, engine) {
  const [key, baseURL] = assistantEngineCredential(user, engine);
  let protocol = assistantEngineProtocol(user, engine);
  let listed = assistantSavedModels(user, engine);
  if (listed.length === 0 && key !== "" && baseURL !== "") {
    if (assistantEngineAnthropicModels(engine, protocol)) {
      protocol = AgentCLIProtocolMessages;
    }
    listed = cachedAssistantEngineDiscovery(ctx, protocol, key, baseURL) || [];
  }
  const cursorCred = (user && user.AgentCLICredentials && user.AgentCLICredentials[engine]) || {};
  if (engine === AgentCLICursor && key !== "" && !cursorCred.ModelsCustomized) {
    const [fresh, pending] = cachedCursorModels(key);
    if (fresh && fresh.length > 0) {
      listed = fresh;
    }
    return [listed, pending];
  }
  return [listed, false];
}

/**
 * 从用户配置中筛选出合法且非默认占位符的已保存模型列表。
 * @param {object} user 用户对象。
 * @param {string} engine 引擎标识。
 * @returns {assistantDiscoveredModel[]} 已保存的模型列表。
 */
function assistantSavedModels(user, engine) {
  const { assistantDefaultModel } = require("./assistant_models.js"); // 尚未转写的同包文件，保留未来路径
  const listed = [];
  for (const model of assistantEngineCustomModels(user, engine)) {
    if (model.ID !== assistantDefaultModel && assistantValidEngineModel(model.ID)) {
      listed.push(
        new assistantDiscoveredModel({
          ID: model.ID,
          Name: model.Name,
          Efforts: model.Efforts,
          DefaultEffort: model.DefaultEffort,
          ReasoningEfforts: model.ReasoningEfforts,
          DiscoveredReasoningEfforts: model.DiscoveredReasoningEfforts,
        })
      );
    }
  }
  return listed;
}

/**
 * 汇总用户所有已配置（或通过执行机器本机登录启用）的非 CodeBuddy 引擎模型列表。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} user 用户对象。
 * @param {object} runnerLogin 各引擎是否使用执行机器本机登录的映射对象。
 * @returns {[object[], boolean]} [assistantModel 数组, Cursor 模型目录是否刷新中]。
 */
function assistantEngineModels(ctx, user, runnerLogin) {
  const {
    assistantDefaultModel,
    assistantModel,
    assistantModelFamily,
    cliModelsOf,
  } = require("./assistant_models.js"); // 尚未转写的同包文件，保留未来路径
  const models = [];
  let cursorModelsPending = false;
  for (const engine of assistantCLIEngines()) {
    const [key, baseURL] = assistantEngineCredential(user, engine);
    let listed = assistantSavedModels(user, engine);
    const usesRunner = Boolean(runnerLogin && runnerLogin[engine]);
    if (key === "" && !usesRunner && listed.length === 0) {
      continue;
    }
    if (!usesRunner) {
      let pending = false;
      [listed, pending] = assistantDiscoveredModelsFor(ctx, user, engine);
      cursorModelsPending = cursorModelsPending || pending;
    }
    if (listed.length === 0 && (engine !== AgentCLIAntigravity || usesRunner || !antigravityUsesCustomEndpoint(user))) {
      listed = assistantEngineBuiltinModels(engine);
    }
    const catalog = cliModelsOf(listed);
    for (const model of listed) {
      if (model.ID === assistantDefaultModel) {
        continue;
      }
      let name = (model.Name || "").trim();
      if (name === "") {
        name = model.ID;
      }
      const id = engine + ":" + model.ID;
      models.push(
        new assistantModel({
          ID: id,
          Name: name,
          Family: assistantModelFamily(model.ID, engine),
          Engine: engine,
          Efforts: assistantModelEffortsForBaseURL(id, catalog, baseURL),
        })
      );
    }
  }
  return [models, cursorModelsPending];
}

/**
 * 计算远程模型发现缓存的 SHA-256 键。
 * @param {string} protocol 接口协议。
 * @param {string} apiKey API 密钥。
 * @param {string} baseURL 网关地址。
 * @returns {string} 十六进制哈希键。
 */
function assistantDiscoveryKey(protocol, apiKey, baseURL) {
  return crypto.createHash("sha256").update(protocol + "\x00" + baseURL + "\x00" + apiKey, "utf8").digest("hex");
}

/**
 * 清除用户全部已配置自定义网关引擎的模型发现缓存。
 * @param {object} user 用户对象。
 * @returns {void} 无返回值。
 */
function invalidateAssistantEngineDiscoveryCache(user) {
  for (const engine of assistantCLIEngines()) {
    const [key, baseURL] = assistantEngineCredential(user, engine);
    if (key === "" || baseURL === "") {
      continue;
    }
    let protocol = assistantEngineProtocol(user, engine);
    if (assistantEngineAnthropicModels(engine, protocol)) {
      protocol = AgentCLIProtocolMessages;
    }
    assistantDiscoveryCache.delete(assistantDiscoveryKey(protocol, key, baseURL));
  }
}

let assistantEngineDiscover = discoverAssistantEngineModels;

/**
 * 带缓存查询自定义网关的模型列表，失败或空结果按较短 TTL 缓存。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {string} protocol 接口协议。
 * @param {string} apiKey API 密钥。
 * @param {string} baseURL 网关地址。
 * @returns {assistantDiscoveredModel[]|null} 模型列表。
 */
function cachedAssistantEngineDiscovery(ctx, protocol, apiKey, baseURL) {
  const { discoverGeminiModels } = require("./assistant_engines_gemini.js"); // 尚未转写的同包文件，保留未来路径
  const cacheKey = assistantDiscoveryKey(protocol, apiKey, baseURL);
  const now = new Date();
  if (assistantDiscoveryCache.has(cacheKey)) {
    const entry = assistantDiscoveryCache.get(cacheKey);
    if (entry.expires && now.getTime() < entry.expires.getTime()) {
      return entry.models;
    }
  }
  let models = null;
  let failed = false;
  try {
    if (protocol === AgentCLIProtocolGemini) {
      models = discoverGeminiModels(ctx, apiKey, baseURL);
    } else {
      models = assistantEngineDiscover(ctx, protocol === AgentCLIProtocolMessages, apiKey, baseURL);
    }
  } catch (_) {
    failed = true;
  }
  let ttl = assistantDiscoveryTTL;
  if (failed || !models || models.length === 0) {
    models = null;
    ttl = assistantDiscoveryFailureTTL;
  }
  assistantDiscoveryCache.set(
    cacheKey,
    new assistantDiscoveryEntry({ models, expires: new Date(now.getTime() + ttl) })
  );
  return models;
}

let assistantCursorModels = (...args) => {
  const { cursorAgentModels } = require("./assistant_cursor_models.js"); // 尚未转写的同包文件，保留未来路径
  return cursorAgentModels(...args);
};

/**
 * 查询 Cursor 账号可用模型目录；缓存未命中时立即返回旧值并在后台异步刷新。
 * @param {string} apiKey Cursor API Key。
 * @returns {[assistantDiscoveredModel[]|null, boolean]} [模型列表, 是否正在后台刷新]。
 */
function cachedCursorModels(apiKey) {
  const cacheKey = crypto.createHash("sha256").update("cursor\x00" + apiKey, "utf8").digest("hex");
  let stale = null;
  if (assistantCursorModelsCache.has(cacheKey)) {
    const entry = assistantCursorModelsCache.get(cacheKey);
    if (entry.expires && Date.now() < entry.expires.getTime()) {
      return [entry.models, false];
    }
    stale = entry.models;
  }
  if (!assistantCursorModelsInflight.has(cacheKey)) {
    assistantCursorModelsInflight.set(cacheKey, true);
    const discover = assistantCursorModels;
    // 对应 Go 后台 goroutine，异步刷新 Cursor 模型列表。
    Promise.resolve()
      .then(() => {
        try {
          const found = discover(null, apiKey) || [];
          const models = [];
          for (const model of found) {
            if (assistantValidEngineModel(model.ID) && models.length < assistantDiscoveryMaxModels) {
              models.push(
                new assistantDiscoveredModel({
                  ID: model.ID,
                  Name: model.Name,
                  Efforts: model.Efforts,
                  DefaultEffort: model.DefaultEffort,
                })
              );
            }
          }
          let ttl = assistantDiscoveryTTL;
          let finalModels = models;
          if (finalModels.length === 0) {
            finalModels = stale;
            ttl = assistantDiscoveryFailureTTL;
          }
          assistantCursorModelsCache.set(
            cacheKey,
            new assistantDiscoveryEntry({ models: finalModels, expires: new Date(Date.now() + ttl) })
          );
        } catch (_) {
          assistantCursorModelsCache.set(
            cacheKey,
            new assistantDiscoveryEntry({ models: stale, expires: new Date(Date.now() + assistantDiscoveryFailureTTL) })
          );
        } finally {
          assistantCursorModelsInflight.delete(cacheKey);
        }
      });
  }
  return [stale, true];
}

/**
 * 将新发现的 Cursor 模型目录（含思考强度映射）持久化到用户的 Cursor 凭据中。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} user 用户对象。
 * @returns {void} 无返回值。
 */
function saveCursorCatalog(user) {
  const { cliModelsOf } = require("./assistant_models.js"); // 尚未转写的同包文件，保留未来路径
  const cursorCred = (user && user.AgentCLICredentials && user.AgentCLICredentials[AgentCLICursor]) || {};
  if (!this || !this.repo || !user || user.ID <= 0 || cursorCred.ModelsCustomized) {
    return;
  }
  const [key] = assistantEngineCredential(user, AgentCLICursor);
  if (key === "") {
    return;
  }
  const [fresh] = cachedCursorModels(key);
  if (!fresh || fresh.length === 0) {
    return;
  }
  const models = cliModelsOf(fresh);
  if (cursorCatalogEqual(models, assistantCursorCatalog(user))) {
    return;
  }
  try {
    this.repo.UpdateUserCredentials(
      user.ID,
      new UserCredentialUpdate({
        AgentCLICredentials: {
          [AgentCLICursor]: new AgentCLICredentialUpdate({ Models: models, DiscoveredForKey: key }),
        },
      })
    );
  } catch (err) {
    console.log(`cursor model catalog save skipped user=${user.ID}: ${err.message}`);
  }
}

/**
 * 比较两份 Cursor 模型目录在 ID、展示名、默认思考强度与思考强度映射上是否等价。
 * @param {object[]} a 模型目录 A。
 * @param {object[]} b 模型目录 B。
 * @returns {boolean} 是否等价。
 */
function cursorCatalogEqual(a, b) {
  const listA = a || [];
  const listB = b || [];
  if (listA.length !== listB.length) {
    return false;
  }
  for (let i = 0; i < listA.length; i++) {
    const x = listA[i];
    const y = listB[i];
    const nameEq = x.Name === y.Name || (x.Name === x.ID && y.Name === "") || (y.Name === y.ID && x.Name === "");
    if (x.ID !== y.ID || !nameEq || x.DefaultEffort !== y.DefaultEffort) {
      return false;
    }
    const ex = x.Efforts || {};
    const ey = y.Efforts || {};
    const kx = Object.keys(ex);
    const ky = Object.keys(ey);
    if (kx.length !== ky.length) {
      return false;
    }
    for (const k of kx) {
      if (ex[k] !== ey[k]) {
        return false;
      }
    }
  }
  return true;
}

/**
 * 使用默认 HTTP 客户端向自定义网关请求 OpenAI / Anthropic 风格的模型列表。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {boolean} anthropic 是否使用 Anthropic 风格路径与鉴权头。
 * @param {string} apiKey API 密钥。
 * @param {string} baseURL 网关地址。
 * @returns {assistantDiscoveredModel[]} 发现的模型列表；请求失败时抛出错误。
 */
function discoverAssistantEngineModels(ctx, anthropic, apiKey, baseURL) {
  return discoverAssistantEngineModelsWithClient(ctx, null, anthropic, apiKey, baseURL);
}

/**
 * 使用指定 HTTP 客户端拉取并解析自定义网关的模型列表（拒绝 3xx 重定向，支持 Bearer 与 x-api-key 回退）。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object|null} client HTTP 客户端对象（提供 Do(req)）。
 * @param {boolean} anthropic 是否采用 Anthropic 规范。
 * @param {string} apiKey API 密钥。
 * @param {string} baseURL 网关基础 URL。
 * @returns {assistantDiscoveredModel[]} 解析后的模型列表；失败时抛出错误。
 */
function discoverAssistantEngineModelsWithClient(ctx, client, anthropic, apiKey, baseURL) {
  const { assistantAnthropicAPIBase } = require("./cli_models_probe.js"); // 尚未转写的同包文件，保留未来路径
  const { truncateRunes } = require("./assistant.js"); // 尚未转写的同包文件，保留未来路径
  let endpoint = (baseURL || "").replace(/\/+$/, "");
  if (anthropic) {
    endpoint += endpoint.endsWith("/v1") ? "/models" : "/v1/models";
  } else {
    endpoint += "/models";
  }
  if (!endpoint.startsWith("https://") && !endpoint.startsWith("http://")) {
    throw new Error("Base URL 必须以 http:// 或 https:// 开头");
  }
  let schemes = ["bearer"];
  if (anthropic) {
    if ((baseURL || "").replace(/\/+$/, "") === assistantAnthropicAPIBase) {
      schemes = ["x-api-key"];
    } else {
      schemes.push("x-api-key");
    }
  }
  let lastErr = null;
  for (const scheme of schemes) {
    const headers = {};
    if (anthropic) {
      headers["anthropic-version"] = "2023-06-01";
    }
    if (scheme === "bearer") {
      headers.Authorization = "Bearer " + apiKey;
    } else {
      headers["x-api-key"] = apiKey;
    }
    let resp;
    try {
      resp = client.Do({ ctx, method: "GET", url: endpoint, headers });
    } catch (err) {
      throw new Error(`无法连接 ${endpoint}：${err.message}`);
    }
    if (resp.StatusCode >= 300 && resp.StatusCode < 400) {
      if (resp.Body && typeof resp.Body.Close === "function") resp.Body.Close();
      throw new Error(`${endpoint} 返回重定向 HTTP ${resp.StatusCode}，已拒绝跟随跳转`);
    }
    const body = resp.ReadBody ? resp.ReadBody(1 << 20) : resp.Body;
    if (resp.Body && typeof resp.Body.Close === "function") resp.Body.Close();
    if (resp.StatusCode === 401 || resp.StatusCode === 403) {
      lastErr = new Error(`${endpoint} 拒绝了 API Key（HTTP ${resp.StatusCode}）`);
      continue;
    }
    if (resp.StatusCode !== 200) {
      throw new Error(`${endpoint} 返回 HTTP ${resp.StatusCode}`);
    }
    let payload;
    try {
      payload = JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body || ""));
    } catch (_) {
      throw new Error(`${endpoint} 返回的不是模型列表`);
    }
    const out = [];
    const seen = {};
    for (const item of (payload && payload.data) || []) {
      const id = (item.id || "").trim();
      if (!assistantValidEngineModel(id) || seen[id]) {
        continue;
      }
      seen[id] = true;
      let name = (item.display_name || "").trim();
      if (name === "") {
        name = (item.name || "").trim();
      }
      const efforts = item.reasoningEfforts !== undefined ? item.reasoningEfforts : item.supported_reasoning_efforts;
      out.push(
        new assistantDiscoveredModel({
          ID: id,
          Name: truncateRunes(name, 64),
          DiscoveredReasoningEfforts: efforts !== undefined ? efforts : null,
        })
      );
      if (out.length === assistantDiscoveryMaxModels) {
        break;
      }
    }
    return out;
  }
  throw lastErr;
}

/**
 * 为审批复核模型配置按协议发现远程 API 可用模型列表。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {string} protocol 接口协议。
 * @param {string} apiKey API 密钥。
 * @param {string} baseURL 网关地址（可为空，按协议使用官方默认地址）。
 * @returns {assistantDiscoveredModel[]} 模型列表；协议不支持或请求失败时抛出错误。
 */
function discoverApprovalReviewAPIModels(ctx, protocol, apiKey, baseURL) {
  const { newApprovalEgressClient } = require("./assistant_approval_http.js");
  const { assistantAnthropicAPIBase } = require("./cli_models_probe.js"); // 尚未转写的同包文件，保留未来路径
  const { discoverGeminiModelsWithClient } = require("./assistant_engines_gemini.js"); // 尚未转写的同包文件，保留未来路径
  baseURL = (baseURL || "").trim();
  const client = newApprovalEgressClient(10 * 1000);
  switch (protocol) {
    case AgentCLIProtocolMessages:
      if (baseURL === "") {
        baseURL = assistantAnthropicAPIBase;
      }
      return discoverAssistantEngineModelsWithClient(ctx, client, true, apiKey, baseURL);
    case AgentCLIProtocolChat:
    case AgentCLIProtocolResponses:
      if (baseURL === "") {
        baseURL = "https://api.openai.com/v1";
      }
      return discoverAssistantEngineModelsWithClient(ctx, client, false, apiKey, baseURL);
    case AgentCLIProtocolGemini:
      if (baseURL === "") {
        baseURL = "https://generativelanguage.googleapis.com";
      }
      return discoverGeminiModelsWithClient(ctx, client, apiKey, baseURL);
    default:
      throw new Error(`不支持的接口协议：${protocol}`);
  }
}

/**
 * 从会话工作根目录读取 engine.json 状态；文件缺失或损坏时回退为默认 CodeBuddy 状态。
 * @param {string} root 会话工作根目录。
 * @returns {assistantEngineState} 会话引擎状态对象。
 */
function readAssistantEngineState(root) {
  try {
    const data = fs.readFileSync(path.join(root, "engine.json"), "utf8");
    const parsed = JSON.parse(data);
    if (parsed && typeof parsed === "object" && parsed.engine) {
      return new assistantEngineState({
        HistoryRevision: parsed.historyRevision || 0,
        Engine: parsed.engine || assistantEngineCodeBuddy,
        SessionID: parsed.sessionId || "",
        Unstarted: Boolean(parsed.unstarted),
        WorkspaceRepositoryHash: parsed.workspaceRepositoryHash || "",
      });
    }
  } catch (_) {
    // 忽略读取或解析错误
  }
  return new assistantEngineState({ Engine: assistantEngineCodeBuddy });
}

/**
 * 将会话引擎状态写入工作根目录下的 engine.json。
 * @param {string} root 会话工作根目录。
 * @param {assistantEngineState} state 引擎状态对象。
 * @returns {void} 无返回值；写入失败时抛出错误。
 */
function writeAssistantEngineState(root, state) {
  const payload = {
    engine: state.Engine,
    sessionId: state.SessionID,
  };
  if (state.HistoryRevision) payload.historyRevision = state.HistoryRevision;
  if (state.Unstarted) payload.unstarted = true;
  if (state.WorkspaceRepositoryHash) payload.workspaceRepositoryHash = state.WorkspaceRepositoryHash;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(root, "engine.json"), JSON.stringify(payload), { mode: 0o600 });
}

/**
 * 解析对话请求最终使用的模型：未显式指定时沿用已有会话模型，否则采用用户默认个人模型或可用特性模型。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} req 请求对象（assistantRequest）。
 * @param {object} saved 已保存会话（domain.AssistantSession）。
 * @param {object} user 用户对象（domain.User）。
 * @returns {string} 解析后的模型 ID（含引擎前缀）。
 */
function assistantChatRequestModel(req, saved, user) {
  const { assistantModelUnspecified, personalDefaultModel, resolveFeatureModel } = require("./assistant_models.js"); // 尚未转写的同包文件，保留未来路径
  if ((req.Executor || "").trim() === "" && assistantModelUnspecified(req.Model)) {
    if (saved.Model !== "" || saved.Executor !== "") {
      return assistantRequestModel(saved.Executor, saved.Model);
    }
    const preferred = personalDefaultModel(user);
    if (preferred !== "") {
      return preferred;
    }
    const [, , codeBuddyAvailable] = this.assistantChatUser(user);
    if (!codeBuddyAvailable) {
      try {
        return resolveFeatureModel(user, "");
      } catch (_) {
        // 无可用特性模型时回退到默认解析
      }
    }
  }
  return assistantRequestModel(req.Executor, req.Model);
}

/**
 * 将旧版 executor 字段与模型名合并为带引擎前缀的标准模型 ID。
 * @param {string} executor 旧版执行器字段。
 * @param {string} model 模型 ID。
 * @returns {string} 规范化后的模型 ID。
 */
function assistantRequestModel(executor, model) {
  const { assistantExecutor } = require("./assistant_provider.js"); // 尚未转写的同包文件，保留未来路径
  model = (model || "").trim();
  if (assistantModelHasEnginePrefix(model)) {
    return model;
  }
  switch (assistantExecutor(executor)) {
    case assistantEngineCodex:
      return assistantEngineCodex + ":" + model;
    case "claude":
    case assistantEngineClaude:
      return assistantEngineClaude + ":" + model;
    default:
      if (IsAgentCLI(executor)) {
        return (executor || "").trim() + ":" + model;
      }
      return model;
  }
}

/**
 * 将本文件的助手引擎相关方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantEngineMethods(HandlersClass) {
  HandlersClass.prototype.assistantTurnUser = assistantTurnUser;
  HandlersClass.prototype.saveCursorCatalog = saveCursorCatalog;
  HandlersClass.prototype.assistantChatRequestModel = assistantChatRequestModel;
}

module.exports = {
  assistantEngineCodeBuddy,
  assistantEngineCodex,
  assistantEngineClaude,
  assistantDiscoveryTTL,
  assistantDiscoveryFailureTTL,
  assistantDiscoveryTimeout,
  assistantDiscoveryMaxModels,
  assistantDiscoveryCache,
  assistantCursorModelsCache,
  assistantCursorModelsInflight,
  assistantEngineOption,
  assistantDiscoveredModel,
  assistantDiscoveryEntry,
  assistantEngineState,
  assistantCLIEngines,
  assistantModelEngine,
  assistantEngineCredentialField,
  assistantEngineOptions,
  assistantEngineLabel,
  assistantEngineCredential,
  assistantEngineProtocol,
  assistantEngineAnthropicModels,
  antigravityUsesCustomEndpoint,
  assistantEngineCustomModels,
  assistantEngineBuiltinModels,
  assistantValidEngineModel,
  assistantConversationEngine,
  assistantModelHasEnginePrefix,
  assistantLegacyExecutor,
  assistantEngineSwitchRefusal,
  assistantEngineMissingKey,
  assistantAllowedUserModel,
  assistantTurnCatalogModel,
  assistantScheduledModel,
  assistantDiscoveredModelsFor,
  assistantSavedModels,
  assistantEngineModels,
  assistantDiscoveryKey,
  invalidateAssistantEngineDiscoveryCache,
  cachedAssistantEngineDiscovery,
  cachedCursorModels,
  cursorCatalogEqual,
  discoverAssistantEngineModels,
  discoverAssistantEngineModelsWithClient,
  discoverApprovalReviewAPIModels,
  readAssistantEngineState,
  writeAssistantEngineState,
  assistantRequestModel,
  attachAssistantEngineMethods,
};
