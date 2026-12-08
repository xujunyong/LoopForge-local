"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_models.go
 * 职责边界：提供助手模型目录结构定义、CodeBuddy `--help` 模型探测与缓存、
 * 个人/共享赞助 Key 目录合并、模型家族分类、可选模型校验及 `/api/assistant/models` HTTP 处理器。
 */

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { User } = require("../domain/user.js");
const { AssistantDefaults } = require("../domain/assistant_preferences.js");
const { AgentCLIKimi, AgentCLIAntigravity, AgentCLICursor } = require("../runtime/agent_cli.js");
const { OnDemandInstallable } = require("../runtime/cli_ondemand.js");
const { assistantModelEffortsIn } = require("./assistant_effort.js");
const { resolveAssistantEngineBin, errAssistantCLIMissing } = require("./assistant_engine_cli.js");
const {
  assistantEngineCodeBuddy,
  assistantEngineClaude,
  assistantEngineCredential,
  antigravityUsesCustomEndpoint,
  assistantEngineOptions,
  assistantEngineModels,
  assistantDiscoveredModelsFor,
  invalidateAssistantEngineDiscoveryCache,
} = require("./assistant_engines.js");

const assistantDefaultModel = "default";
const cliModelPattern = /Currently supported: \(([^)]*)\)/;
const cliModelTTL = 60 * 60 * 1000;

/**
 * CodeBuddy 模型探测结果缓存表（cacheKey -> cliModelEntry）。
 */
const cliModelCache = {};

/**
 * 单个可选模型条目。
 */
class assistantModel {
  /**
   * 构造模型条目对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.ID = init.ID || "";
    this.Name = init.Name || "";
    this.Family = init.Family || "";
    this.Credits = init.Credits || "";
    this.Efforts = Array.isArray(init.Efforts) ? init.Efforts : null;
    this.Engine = init.Engine || "";
  }
}

/**
 * 返回给前端的助手模型目录与可用引擎清单。
 */
class assistantModelCatalog {
  /**
   * 构造模型目录对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.Default = init.Default || "";
    this.DefaultEfforts = Array.isArray(init.DefaultEfforts) ? init.DefaultEfforts : null;
    this.Models = Array.isArray(init.Models) ? init.Models : [];
    this.SponsoredModel = init.SponsoredModel || "";
    this.SponsoredModels = Array.isArray(init.SponsoredModels) ? init.SponsoredModels : null;
    this.Engines = Array.isArray(init.Engines) ? init.Engines : null;
    this.Preferences = init.Preferences || null;
    this.CursorModelsPending = Boolean(init.CursorModelsPending);
  }
}

/**
 * CodeBuddy CLI 模型探测缓存条目。
 */
class cliModelEntry {
  /**
   * 构造探测缓存条目。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.environment = init.environment || "";
    this.models = Array.isArray(init.models) ? init.models : null;
    this.at = init.at || null;
  }
}

/**
 * 预热占位函数（保持与 Go 源码一致的空实现）。
 * @returns {void} 无返回值。
 */
function prefetchAssistantModels() {}

/**
 * 按网络环境与 API Key 哈希构造 CodeBuddy 模型探测缓存键，避免不同账号混淆权限模型。
 * @param {string} environment CodeBuddy 网络环境标识。
 * @param {string} apiKey CodeBuddy API Key。
 * @returns {string} 缓存键字符串。
 */
function cliModelCacheKey(environment, apiKey) {
  apiKey = (apiKey || "").trim();
  if (apiKey === "") {
    return environment;
  }
  const sum = crypto.createHash("sha256").update(apiKey, "utf8").digest();
  return environment + "|" + sum.subarray(0, 8).toString("hex");
}

/**
 * 执行 `codebuddy --help` 探测当前网络环境与密钥下支持的模型列表。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {string} environment 网络环境标识。
 * @param {string} apiKey API Key。
 * @returns {string[]|null} 模型 ID 列表；失败时返回 null。
 */
function discoverCodeBuddyModels(ctx, environment, apiKey) {
  const { resolveCodeBuddyBin } = require("./assistant_cli.js"); // 尚未转写的同包文件，保留未来路径
  let bin;
  try {
    bin = resolveCodeBuddyBin();
  } catch (_) {
    return null;
  }
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-models-"));
  } catch (_) {
    return null;
  }
  try {
    const env = {
      PATH: process.env.PATH || "",
      HOME: dir,
      CODEBUDDY_CONFIG_DIR: dir,
      CODEBUDDY_INTERNET_ENVIRONMENT: environment || "",
    };
    const key = (apiKey || "").trim();
    if (key !== "") {
      env.CODEBUDDY_API_KEY = key;
    }
    const out = execFileSync(bin, ["--help"], { cwd: dir, env, timeout: 20 * 1000, encoding: "utf8" });
    return parseCodeBuddyModels(out);
  } catch (_) {
    return null;
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {}
  }
}

let discoverCLIModels = discoverCodeBuddyModels;

/**
 * 从 `codebuddy --help` 输出文本中解析 `Currently supported: (...)` 模型列表。
 * @param {string} help 帮助输出文本。
 * @returns {string[]|null} 解析出的模型 ID 列表。
 */
function parseCodeBuddyModels(help) {
  const m = cliModelPattern.exec(help || "");
  if (!m) {
    return null;
  }
  const models = [];
  for (const raw of m[1].split(",")) {
    const id = raw.trim();
    if (id === "" || id === "echo" || id.includes(":")) {
      continue;
    }
    models.push(id);
  }
  return models;
}

/**
 * 当缓存缺失或过期时刷新 CodeBuddy CLI 模型列表。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {string} environment 网络环境标识。
 * @param {string} apiKey API Key。
 * @returns {void} 无返回值。
 */
function refreshCLIModels(ctx, environment, apiKey) {
  environment = (environment || "").trim();
  const cacheKey = cliModelCacheKey(environment, apiKey);
  const entry = cliModelCache[cacheKey];
  if (entry && entry.at && Date.now() - entry.at.getTime() < cliModelTTL) {
    return;
  }
  const models = discoverCLIModels(ctx, environment, apiKey);
  if (models !== null || !entry) {
    cliModelCache[cacheKey] = new cliModelEntry({ environment, models, at: new Date() });
  }
}

/**
 * 若用户使用官方 CodeBuddy 端点且配置了 Key，则按需刷新其模型列表。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} user 用户对象。
 * @returns {void} 无返回值。
 */
function refreshOfficialCodeBuddyModels(ctx, user) {
  if (user && user.CodeBuddyBaseURL === "" && (user.CodeBuddyAPIKey || "").trim() !== "") {
    refreshCLIModels(ctx, user.CodeBuddyInternetEnvironment, user.CodeBuddyAPIKey);
  }
}

/**
 * 返回跨环境汇总的已知模型目录（用于角色、通知机器人等非单用户设置校验）。
 * @returns {assistantModelCatalog} 已知模型目录。
 */
function assistantKnownCatalog() {
  const catalog = assistantFixedCatalog();
  const seen = {};
  for (const model of catalog.Models) {
    seen[model.ID] = true;
  }
  for (const entry of Object.values(cliModelCache)) {
    for (const id of entry.models || []) {
      if (!seen[id]) {
        catalog.Models.push(assistantListedModel(id, id, ""));
        seen[id] = true;
      }
    }
  }
  return catalog;
}

/**
 * 读取缓存中指定环境与 Key 对应的模型 ID 列表。
 * @param {string} environment 网络环境标识。
 * @param {string} apiKey API Key。
 * @returns {string[]|null} 模型 ID 列表。
 */
function cachedCLIModels(environment, apiKey) {
  const cacheKey = cliModelCacheKey((environment || "").trim(), apiKey);
  return cliModelCache[cacheKey] ? cliModelCache[cacheKey].models : null;
}

/**
 * 返回当前用户可用的 CLI 引擎与模型目录（支持按 executor 查询内置执行器目录或全量聊天目录）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function models(c) {
  const { assistantExecutor } = require("./assistant_provider.js"); // 尚未转写的同包文件，保留未来路径
  const { executorModelCatalogs } = require("./executor_models.js"); // 尚未转写的同包文件，保留未来路径
  const { restrictAssistantCatalog } = require("./assistant_sponsor.js"); // 尚未转写的同包文件，保留未来路径
  const { scheduleLoginRunner } = require("./assistant_schedule.js"); // 尚未转写的同包文件，保留未来路径

  const rawExecutor = (c.Query("executor") || "").trim();
  if (rawExecutor !== "" && assistantExecutor(rawExecutor) !== "codebuddy") {
    let engine = assistantExecutor(rawExecutor);
    let id = engine;
    if (engine === assistantEngineClaude) {
      id = "claude";
    } else if (id === "claude") {
      engine = assistantEngineClaude;
    }
    let user = new User();
    if (this.repo && (engine === AgentCLIKimi || engine === AgentCLIAntigravity)) {
      const [current, signedIn] = this.requestUser(c.Request, true);
      if (signedIn) {
        [user] = this.repo.User(current.ID);
      }
    }
    const [, kimiBaseURL] = assistantEngineCredential(user, AgentCLIKimi);
    const catalogs = executorModelCatalogs(kimiBaseURL, assistantFixedCatalog());
    const catalog = catalogs && catalogs[id];
    if (!catalog) {
      c.JSON(400, { error: "不支持的执行器" });
      return;
    }
    const result = new assistantModelCatalog({ Models: [] });
    if (engine === AgentCLIAntigravity && antigravityUsesCustomEndpoint(user)) {
      c.Header("Cache-Control", "private, no-store");
      c.JSON(200, result);
      return;
    }
    for (const item of catalog.Models || []) {
      const levels = (item.Efforts || []).map((option) => option.Value);
      result.Models.push(new assistantModel({ ID: item.ID, Name: item.Name, Family: item.Family, Engine: engine, Efforts: levels }));
    }
    if (result.Models.length > 0) {
      result.Default = result.Models[0].ID;
    }
    c.JSON(200, result);
    return;
  }

  let catalog = new assistantModelCatalog();
  const [key, shared] = this.assistantSharedKey();
  let user = new User();
  let signedIn = false;
  const [current, ok] = this.requestUser(c.Request, true);
  if (ok) {
    [user, signedIn] = this.repo.User(current.ID);
  }
  const usingSharedKey = signedIn && shared && (user.CodeBuddyAPIKey || "").trim() === "";
  if (usingSharedKey) {
    refreshCLIModels(c.Request.Context(), key.InternetEnvironment, key.APIKey);
    catalog = restrictAssistantCatalog(assistantChatCatalog(key.InternetEnvironment, key.APIKey, key.Models), key.Models);
  } else if (signedIn && (user.CodeBuddyAPIKey || "").trim() !== "") {
    catalog = personalCodeBuddyCatalog(c.Request.Context(), user);
  } else if (signedIn) {
    catalog.Default = assistantDefaultModel;
  } else {
    catalog = assistantChatCatalog("", "", null);
  }
  if (catalog.Default === assistantDefaultModel) {
    const cbModels = usingSharedKey ? null : user.CodeBuddyModels;
    catalog.DefaultEfforts = assistantModelEffortsIn(catalog.Default, cbModels);
  }
  catalog.Models = selectableCodeBuddyModels(catalog.Models);
  if (shared) {
    catalog.SponsoredModel = key.Models[0];
    catalog.SponsoredModels = key.Models;
  }
  if (signedIn) {
    c.Header("Cache-Control", "private, no-store");
    const emptyDefaults = new AssistantDefaults();
    if (user.AssistantDefaults && JSON.stringify(user.AssistantDefaults) !== JSON.stringify(emptyDefaults)) {
      catalog.Preferences = user.AssistantDefaults;
    }
    if ((c.Query("refresh") || "").trim() === "1") {
      invalidateAssistantEngineDiscoveryCache(user);
    }
    catalog.Engines = assistantEngineOptions(user, usingSharedKey);
    let cloudPool = false;
    if (this.engine) {
      [cloudPool] = this.engine.CloudPoolStatus();
    }
    if (!cloudPool) {
      for (const option of catalog.Engines) {
        try {
          resolveAssistantEngineBin(option.ID);
        } catch (err) {
          if (err === errAssistantCLIMissing || (err && typeof err.Is === "function" && err.Is(errAssistantCLIMissing))) {
            option.ServerMissing = true;
            option.ServerInstallable = OnDemandInstallable(option.ID);
          }
        }
      }
    }
    let runnerLogin = null;
    if (c.Query("schedule") === "1") {
      runnerLogin = {};
      for (const option of catalog.Engines) {
        if (scheduleLoginRunner(this.repo, user.ID, option.ID).ID !== "") {
          runnerLogin[option.ID] = true;
          option.Configured = true;
        }
      }
    }
    const [engineModels, pending] = assistantEngineModels(c.Request.Context(), user, runnerLogin);
    catalog.Models.push(...engineModels);
    catalog.CursorModelsPending = pending;
    this.saveCursorCatalog(user);
  }
  c.JSON(200, catalog);
}

/**
 * 构建用户自有 CodeBuddy Key 对应的个人模型目录。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} user 用户对象。
 * @returns {assistantModelCatalog} 个人 CodeBuddy 目录。
 */
function personalCodeBuddyCatalog(ctx, user) {
  if (!user || (user.CodeBuddyAPIKey || "").trim() === "") {
    return new assistantModelCatalog({ Default: assistantDefaultModel });
  }
  refreshOfficialCodeBuddyModels(ctx, user);
  const catalog = assistantChatCatalog(user.CodeBuddyInternetEnvironment, user.CodeBuddyAPIKey, null);
  const personal = codeBuddyPersonalModels(ctx, user);
  if (personal && personal.length > 0) {
    catalog.Default = personal[0].ID;
    const listed = selectableCodeBuddyModels(personal);
    if (listed.length > 0) {
      catalog.Models = listed;
    }
  }
  return catalog;
}

/**
 * 过滤掉默认占位模型 ID，仅保留具体可选模型供前端选择器展示。
 * @param {assistantModel[]} list 原始模型列表。
 * @returns {assistantModel[]} 过滤后的模型列表。
 */
function selectableCodeBuddyModels(list) {
  return (list || []).filter((model) => !codeBuddyIsDefaultModel(model.ID));
}

/**
 * 判断模型 ID 是否为 CodeBuddy 默认模型占位符。
 * @param {string} id 模型 ID。
 * @returns {boolean} 是否为默认占位符。
 */
function codeBuddyIsDefaultModel(id) {
  return id === assistantDefaultModel || id === "default-model";
}

/**
 * 将用户个人 CodeBuddy 模型追加到目录中并将首个个人模型设为默认。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {assistantModelCatalog} catalog 基础目录。
 * @param {object} user 用户对象。
 * @returns {assistantModelCatalog} 合并后的目录。
 */
function withCodeBuddyPersonalModels(ctx, catalog, user) {
  const personal = codeBuddyPersonalModels(ctx, user);
  if (!personal || personal.length === 0) {
    return catalog;
  }
  catalog.Models = [...(catalog.Models || []), ...personal];
  catalog.Default = personal[0].ID;
  return catalog;
}

/**
 * 获取用户个人 CodeBuddy 自定义或网关发现的模型列表。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} user 用户对象。
 * @returns {assistantModel[]|null} 模型数组。
 */
function codeBuddyPersonalModels(ctx, user) {
  if (!user || (user.CodeBuddyAPIKey || "").trim() === "") {
    return null;
  }
  const out = [];
  const [personal] = assistantDiscoveredModelsFor(ctx, user, assistantEngineCodeBuddy);
  for (const item of personal || []) {
    const name = item.Name || item.ID;
    const model = assistantListedModel(item.ID, name, "");
    model.Efforts = assistantModelEffortsIn(item.ID, user.CodeBuddyModels);
    out.push(model);
  }
  return out;
}

/**
 * 构建对话场景使用的 CodeBuddy 模型目录（在共享 Key 模式下合并赞助模型并设为默认）。
 * @param {string} environment 网络环境标识。
 * @param {string} apiKey API Key。
 * @param {string[]|null} shared 共享赞助模型列表。
 * @returns {assistantModelCatalog} 模型目录。
 */
function assistantChatCatalog(environment, apiKey, shared) {
  const { assistantSponsoredModel } = require("./assistant_sponsor.js"); // 尚未转写的同包文件，保留未来路径
  const catalog = loadAssistantModels(environment, apiKey);
  if (!shared || shared.length === 0) {
    return catalog;
  }
  const listed = {};
  for (const model of catalog.Models) {
    listed[model.ID] = true;
  }
  for (const id of shared) {
    if (!listed[id]) {
      const name = id === assistantSponsoredModel ? "Deepseek-V4.1-Flash" : id;
      catalog.Models.push(assistantListedModel(id, name, ""));
      listed[id] = true;
    }
  }
  catalog.Default = shared[0];
  return catalog;
}

/**
 * 非阻塞加载固定目录与本地缓存的 CodeBuddy 模型列表。
 * @param {string} environment 网络环境标识。
 * @param {string} apiKey API Key。
 * @returns {assistantModelCatalog} 模型目录。
 */
function loadAssistantModels(environment, apiKey) {
  const catalog = assistantFixedCatalog();
  const seen = {};
  for (const model of catalog.Models) {
    seen[model.ID] = true;
  }
  for (const id of cachedCLIModels(environment, apiKey) || []) {
    if (!seen[id]) {
      catalog.Models.push(assistantListedModel(id, id, ""));
      seen[id] = true;
    }
  }
  return catalog;
}

/**
 * 为单次请求查找模型目录；若目标模型未在当前缓存中列出，则触发一次官方模型刷新后重试。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} user 用户对象。
 * @param {string} model 目标模型 ID。
 * @returns {assistantModelCatalog} 模型目录。
 */
function assistantModelsForRequest(ctx, user, model) {
  const { assistantCatalogLists } = require("./assistant_sponsor.js"); // 尚未转写的同包文件，保留未来路径
  const environment = user.CodeBuddyInternetEnvironment;
  const key = user.CodeBuddyAPIKey;
  let catalog = withCodeBuddyPersonalModels(ctx, loadAssistantModels(environment, key), user);
  if (model !== "" && !assistantCatalogLists(catalog, model)) {
    refreshOfficialCodeBuddyModels(ctx, user);
    catalog = withCodeBuddyPersonalModels(ctx, loadAssistantModels(environment, key), user);
  }
  return catalog;
}

/**
 * 返回基于环境变量配置的静态兜底模型目录。
 * @returns {assistantModelCatalog} 固定模型目录。
 */
function assistantFixedCatalog() {
  let defaultID = (process.env.AGENTFLOW_ASSISTANT_MODEL || "").trim();
  if (defaultID === "") {
    defaultID = assistantDefaultModel;
  }
  const defaultName = defaultID === assistantDefaultModel ? "CLI 默认模型" : defaultID;
  const list = [assistantListedModel(defaultID, defaultName, "")];
  const seen = { [defaultID]: true };
  for (const raw of (process.env.AGENTFLOW_ASSISTANT_MODELS || "").split(",")) {
    const id = raw.trim();
    if (id !== "" && !seen[id]) {
      list.push(assistantListedModel(id, id, ""));
      seen[id] = true;
    }
  }
  return new assistantModelCatalog({ Default: defaultID, Models: list });
}

/**
 * 构造一条带家族归属与默认思考强度能力的 CodeBuddy 模型条目。
 * @param {string} id 模型 ID。
 * @param {string} name 展示名称。
 * @param {string} credits 积分说明。
 * @returns {assistantModel} 模型条目对象。
 */
function assistantListedModel(id, name, credits) {
  return new assistantModel({
    ID: id,
    Name: name,
    Family: assistantModelFamily(id, assistantEngineCodeBuddy),
    Credits: credits,
    Efforts: assistantModelEffortsIn(id, null),
  });
}

/**
 * 根据模型 ID 与所属引擎推断前端分组用的模型家族名称。
 * @param {string} id 模型 ID。
 * @param {string} engine 引擎标识。
 * @returns {string} 模型家族标识（如 claude / gpt / glm / gemini / deepseek / other）。
 */
function assistantModelFamily(id, engine) {
  id = (id || "").trim().toLowerCase();
  if (engine === assistantEngineCodeBuddy) {
    if (id === "fast-model" || id === "balanced-model" || id === "primary-model" || id === "deep-model") {
      return "codebuddy";
    }
  }
  id = id.slice(id.lastIndexOf("/") + 1);
  if (id.startsWith("claude")) return "claude";
  if (id.startsWith("gpt") || id.includes("codex")) return "gpt";
  if (id.startsWith("glm")) return "glm";
  if (id.startsWith("gemini")) return "gemini";
  if (id === "grok" || id.startsWith("grok-") || id.startsWith("cursor-grok-")) return "grok";
  if (id === "muse" || id.startsWith("muse-")) return "muse";
  if (id === "composer" || id.startsWith("composer-") || (engine === AgentCLICursor && (id === "auto" || id === "auto-smart"))) return "cursor";
  if (id.startsWith("kimi") || id === "k3" || id.startsWith("k3-") || id.startsWith("k3.")) return "kimi";
  if (id.startsWith("moonshot")) return "moonshot";
  if (id.startsWith("qwen") || id.startsWith("qvq")) return "qwen";
  if (id.startsWith("doubao") || id.startsWith("seed-") || id.startsWith("seedream")) return "doubao";
  if (id.startsWith("ernie") || id.startsWith("wenxin") || id.startsWith("qianfan")) return "qianfan";
  if (id.startsWith("deepseek")) return "deepseek";
  if (id.startsWith("minimax")) return "minimax";
  if (id.startsWith("hy") || id.includes("hunyuan")) return "hunyuan";
  if (id.startsWith("mimo")) return "mimo";
  return "other";
}

/**
 * 校验模型 ID 是否在目录中存在，不存在或为空时回退到目录默认模型。
 * @param {string} id 请求的模型 ID。
 * @param {assistantModelCatalog} catalog 模型目录。
 * @returns {string} 生效模型 ID。
 */
function assistantAllowedModel(id, catalog) {
  id = (id || "").trim();
  if (id === "") {
    return catalog.Default;
  }
  for (const model of catalog.Models || []) {
    if (model.ID === id) {
      return id;
    }
  }
  return catalog.Default;
}

/**
 * 将模型目录查询 HTTP 处理器挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantModelsMethods(HandlersClass) {
  HandlersClass.prototype.models = models;
}

module.exports = {
  assistantDefaultModel,
  assistantModel,
  assistantModelCatalog,
  cliModelPattern,
  cliModelCache,
  cliModelTTL,
  cliModelEntry,
  prefetchAssistantModels,
  cliModelCacheKey,
  discoverCodeBuddyModels,
  parseCodeBuddyModels,
  refreshCLIModels,
  refreshOfficialCodeBuddyModels,
  assistantKnownCatalog,
  cachedCLIModels,
  personalCodeBuddyCatalog,
  selectableCodeBuddyModels,
  codeBuddyIsDefaultModel,
  withCodeBuddyPersonalModels,
  codeBuddyPersonalModels,
  assistantChatCatalog,
  loadAssistantModels,
  assistantModelsForRequest,
  assistantFixedCatalog,
  assistantListedModel,
  assistantModelFamily,
  assistantAllowedModel,
  attachAssistantModelsMethods,
};
