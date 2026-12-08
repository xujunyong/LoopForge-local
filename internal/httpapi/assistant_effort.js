"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_effort.go
 * 职责边界：解析各引擎与模型支持的思考强度（effort）档位列表、校验用户选择的思考强度，
 * 并在执行机器本机登录场景下将 Antigravity 模型的思考强度映射到实际变体模型 ID。
 */

const { ExecutorEffortLevels } = require("../domain/agent.js");
const {
  AgentCLICursor,
  AgentCLIAntigravity,
  AgentCLIKimi,
  AgentCLIDeepSeek,
  IsAgentCLI,
} = require("../runtime/agent_cli.js");
const { CursorModelEfforts } = require("../runtime/cursor_models.js");
const { AgyModelEfforts } = require("../runtime/provider_agentcli.js");
const { AgyAccountModelEfforts, SplitAgyModelEffort } = require("../runtime/agy_models.js");

const assistantRunnerTurnModelKey = Symbol("assistantRunnerTurnModelKey");

/**
 * 记录已校验通过的执行机器本轮模型与思考强度映射结果。
 */
class assistantRunnerTurnModel {
  /**
   * 构造轮次模型映射对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.runnerID = init.runnerID || "";
    this.model = init.model || "";
    this.effort = init.effort || "";
    this.resolved = init.resolved || "";
  }
}

/**
 * 解析指定模型在当前用户配置与网关发现目录下的可用思考强度列表。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} user 当前用户对象（domain.User）。
 * @param {string} model 模型 ID（可含引擎前缀）。
 * @returns {string[]|null} 支持的思考强度列表。
 */
function assistantModelEfforts(ctx, user, model) {
  const {
    assistantModelEngine,
    assistantEngineCodeBuddy,
    assistantEngineCustomModels,
    assistantEngineCredential,
    assistantDiscoveredModelsFor,
  } = require("./assistant_engines.js");
  const { cliModelsOf } = require("./assistant_models.js"); // 尚未转写的同包文件，保留未来路径

  const [engine] = assistantModelEngine(model);
  if (engine === assistantEngineCodeBuddy || engine === AgentCLICursor) {
    return assistantModelEffortsIn(model, assistantEngineCustomModels(user, engine));
  }
  const [, baseURL] = assistantEngineCredential(user, engine);
  if (engine === AgentCLIKimi && baseURL !== "") {
    return null;
  }
  const [models] = assistantDiscoveredModelsFor(ctx, user, engine);
  return assistantModelEffortsIn(model, cliModelsOf(models));
}

/**
 * 结合自定义 BaseURL 判断模型支持的思考强度列表（Kimi 自定义网关不透传思考强度）。
 * @param {string} model 模型 ID。
 * @param {object[]} catalog 模型目录（domain.CLIModel[]）。
 * @param {string} baseURL 自定义网关地址。
 * @returns {string[]|null} 支持的思考强度列表。
 */
function assistantModelEffortsForBaseURL(model, catalog, baseURL) {
  if (baseURL !== "" && (model || "").trim().startsWith(AgentCLIKimi + ":")) {
    return null;
  }
  return assistantModelEffortsIn(model, catalog);
}

/**
 * 根据已配置、已发现或内置的模型能力，解析指定模型支持的思考强度列表。
 * @param {string} model 模型 ID。
 * @param {object[]} catalog 模型目录（domain.CLIModel[]）。
 * @returns {string[]|null} 支持的思考强度列表。
 */
function assistantModelEffortsIn(model, catalog) {
  return assistantModelEffortsInCatalog(model, catalog, false);
}

/**
 * 在指定模型目录与登录模式下解析模型支持的思考强度列表。
 * @param {string} model 模型 ID。
 * @param {object[]} catalog 模型目录（domain.CLIModel[]）。
 * @param {boolean} runnerLogin 是否使用执行机器本机登录。
 * @returns {string[]|null} 支持的思考强度列表。
 */
function assistantModelEffortsInCatalog(model, catalog, runnerLogin) {
  const { assistantModelEngine, assistantEngineCodex } = require("./assistant_engines.js");
  const { builtinExecutorModels } = require("./executor_models.js"); // 尚未转写的同包文件，保留未来路径

  const [engine, id] = assistantModelEngine(model);
  let supported = ExecutorEffortLevels[engine] || null;
  const builtins = (builtinExecutorModels && builtinExecutorModels[engine]) || [];
  const builtin = builtins.findIndex((m) => m.id === id);

  if (engine === AgentCLICursor) {
    supported = CursorModelEfforts(id, catalog);
  } else if (engine === AgentCLIAntigravity) {
    supported = AgyModelEfforts(id);
  } else if (engine === AgentCLIKimi && builtin >= 0) {
    supported = builtins[builtin].efforts;
  }

  for (const item of catalog || []) {
    if (item.ID !== id) {
      continue;
    }
    let configured = item.ReasoningEfforts;
    if (configured === null || configured === undefined) {
      configured = item.DiscoveredReasoningEfforts;
    }
    if (runnerLogin && engine === AgentCLIAntigravity && item.Efforts && Object.keys(item.Efforts).length > 0) {
      supported = [];
      for (const level of AgyAccountModelEfforts(id)) {
        if (item.Efforts[level]) {
          supported.push(level);
        }
      }
      if (configured === null || configured === undefined) {
        return supported;
      }
    }
    if (configured === null || configured === undefined) {
      continue;
    }
    let advertised = [...configured];
    if (engine === AgentCLIKimi || engine === AgentCLIDeepSeek) {
      advertised = advertised.map((level) => {
        if (level === "off") return "none";
        if (level === "on") return "thinking";
        return level;
      });
    }
    const levels = [];
    for (const level of supported || []) {
      if (advertised.includes(level)) {
        levels.push(level);
      }
    }
    return levels;
  }

  if (builtin >= 0) {
    return builtins[builtin].efforts;
  }
  if (IsAgentCLI(engine)) {
    if (builtins.length > 0) {
      return null;
    }
    return supported;
  }
  if (engine === assistantEngineCodex) {
    return ["low", "medium", "high"];
  }
  // 保留 CodeBuddy 与自定义 Claude 网关的兼容兜底列表。
  switch (id) {
    case "hy4std":
    case "hy4-preview-ioa":
      return ["high"];
    case "glm-5.3-ioa":
    case "glm-5.3-flash-ioa":
    case "glm-5.3-flashx":
    case "kimi-k3.1-pro":
    case "kimi-k2.8-preview":
      return ["low", "high", "max"];
    case "deepseek-v4.1-flash":
    case "gpt-6-astra":
    case "gpt-5.6-sol":
    case "gpt-5.6-terra":
    case "gpt-5.6-luna":
    case "claude-sonnet-5":
    case "claude-sonnet-5-1m":
    case "claude-opus-5":
    case "claude-opus-5.5":
    case "claude-haiku-5.5":
    case "minimax-m3.1-flash":
      return ["low", "medium", "high", "xhigh", "max"];
    case "gpt-6.1-sol":
    case "gpt-6-sol":
    case "gpt-6-luna":
      return ["low", "medium", "high", "xhigh"];
    default:
      return ["low", "medium", "high"];
  }
}

/**
 * 校验用户为模型指定的思考强度是否有效（空值表示默认，直接放行）。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} user 当前用户对象。
 * @param {string} model 模型 ID。
 * @param {string} effort 思考强度标识。
 * @returns {void} 无返回值；不合法时抛出错误。
 */
function validateAssistantEffort(ctx, user, model, effort) {
  if (effort === "") {
    return;
  }
  validateAssistantModelEffort(model, effort, assistantModelEfforts(ctx, user, model));
}

/**
 * 校验单次对话的模型与思考强度；在 Antigravity 执行机器本机登录场景下解析到实际变体模型 ID。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} user 当前用户对象。
 * @param {string} model 请求的模型 ID。
 * @param {string} effort 请求的思考强度。
 * @param {object} runner 目标执行机器对象（domain.Runner）。
 * @returns {string} 解析后的模型 ID；校验失败时抛出错误。
 */
function resolveAssistantTurnModel(ctx, user, model, effort, runner) {
  const { assistantModelEngine, assistantEngineCustomModels } = require("./assistant_engines.js");
  const { runnerLoginModelCatalog } = require("./runner_login_models.js"); // 尚未转写的同包文件，保留未来路径
  const { firstNonEmpty } = require("./assistant_tasks.js"); // 尚未转写的同包文件，保留未来路径

  const [engine, id] = assistantModelEngine(model);
  if (!runner || runner.ID === "" || engine !== AgentCLIAntigravity) {
    validateAssistantEffort(ctx, user, model, effort);
    return model;
  }
  // 历史会话可能仅在模型 ID 中携带变体后缀。
  const [, variantEffort] = SplitAgyModelEffort(id);
  if (effort === "" && variantEffort === "") {
    return model;
  }
  const admitted = ctx && (typeof ctx.Value === "function" ? ctx.Value(assistantRunnerTurnModelKey) : ctx[assistantRunnerTurnModelKey]);
  if (admitted && admitted.runnerID === runner.ID && admitted.model === model && admitted.effort === effort) {
    return admitted.resolved;
  }
  const [, catalog] = runnerLoginModelCatalog(ctx, this.runnerControls, runner, engine, assistantEngineCustomModels(user, engine));
  if (catalog.Error !== "") {
    throw new Error(`无法验证模型 ${model} 的思考强度：${catalog.Error}`);
  }
  for (const item of catalog.Models || []) {
    if (item.ID !== id && (variantEffort === "" || !item.Efforts || item.Efforts[variantEffort] !== id)) {
      continue;
    }
    if (effort === "") {
      return model;
    }
    const efforts = assistantModelEffortsInCatalog(engine + ":" + item.ID, catalog.Models, true);
    validateAssistantModelEffort(model, effort, efforts);
    return engine + ":" + firstNonEmpty(item.Efforts && item.Efforts[effort], id);
  }
  throw new Error(`模型 ${model} 已不在该执行机器的账号目录，请重新选择模型`);
}

/**
 * 校验思考强度是否在模型允许的档位列表中。
 * @param {string} model 模型 ID。
 * @param {string} effort 请求的思考强度。
 * @param {string[]|null} efforts 模型支持的思考强度列表。
 * @returns {void} 无返回值；不支持时抛出错误。
 */
function validateAssistantModelEffort(model, effort, efforts) {
  if (!Array.isArray(efforts) || !efforts.includes(effort)) {
    if (!efforts || efforts.length === 0) {
      throw new Error(`模型 ${model} 仅支持默认思考强度`);
    }
    throw new Error(`模型 ${model} 不支持思考强度 ${JSON.stringify(effort)}，可选：默认、${efforts.join("、")}`);
  }
}

/**
 * 返回用户已保存的 Cursor 模型目录。
 * @param {object} user 用户对象（domain.User）。
 * @returns {object[]} Cursor 模型列表。
 */
function assistantCursorCatalog(user) {
  const cred = user && user.AgentCLICredentials && user.AgentCLICredentials[AgentCLICursor];
  return (cred && cred.Models) || [];
}

/**
 * 将本文件的轮次模型解析方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantEffortMethods(HandlersClass) {
  HandlersClass.prototype.resolveAssistantTurnModel = resolveAssistantTurnModel;
}

module.exports = {
  assistantRunnerTurnModelKey,
  assistantRunnerTurnModel,
  assistantModelEfforts,
  assistantModelEffortsForBaseURL,
  assistantModelEffortsIn,
  assistantModelEffortsInCatalog,
  validateAssistantEffort,
  validateAssistantModelEffort,
  assistantCursorCatalog,
  attachAssistantEffortMethods,
};
