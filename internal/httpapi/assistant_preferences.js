"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_preferences.go
 * 职责边界：提供用户 AI 助手个人偏好设置（自定义规则、工作区驱动倾向、审批复核模式与自定义 API）的
 * 读取/保存 HTTP 处理器，自定义审查模型探测处理器，以及跨源密钥保护与字段校验函数。
 */

const {
  AssistantPreferences,
  ApprovalReviewAPIConfig,
  AssistantPreferencesInstructionsMax,
  ValidAssistantWorkspaceDriver,
  ApprovalReviewModeFollow,
  ApprovalReviewModeCLI,
  ApprovalReviewModeAPI,
} = require("../domain/assistant_preferences.js");
const {
  AgentCLIProtocolChat,
  AgentCLIProtocolResponses,
  AgentCLIProtocolMessages,
  AgentCLIProtocolGemini,
} = require("../runtime/agent_cli.js");
const {
  approvalAllowedEgressPrefixes,
  approvalEgressAllowCIDRsEnv,
} = require("./assistant_approval_http.js");
const {
  assistantEngineCodeBuddy,
  assistantModelEngine,
  assistantModelHasEnginePrefix,
  assistantValidEngineModel,
  discoverApprovalReviewAPIModels,
} = require("./assistant_engines.js");

/**
 * 处理 GET/PUT `/api/assistant/preferences`：读取或保存登录用户的 AI 助手偏好设置。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function preferences(c) {
  const [user, ok] = this.requestUser(c.Request, true);
  if (!ok || user.ID <= 0) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  if (c.Request.Method === "GET") {
    c.JSON(200, this.repo.AssistantPreferences(user.ID).Sanitized());
    return;
  }
  const request = {};
  try {
    c.ShouldBindJSON(request);
  } catch (_) {
    c.JSON(400, { error: "设置格式不正确" });
    return;
  }
  const body = new AssistantPreferences(request);
  if ([...(body.Instructions || "")].length > AssistantPreferencesInstructionsMax) {
    c.JSON(400, { error: `自定义规则最多 ${AssistantPreferencesInstructionsMax} 字` });
    return;
  }
  const existing = this.repo.AssistantPreferences(user.ID);
  body.WorkspaceDriver = existing.WorkspaceDriver;
  if (request.workspaceDriver !== undefined && request.workspaceDriver !== null) {
    body.WorkspaceDriver = String(request.workspaceDriver).trim();
    if (!ValidAssistantWorkspaceDriver(body.WorkspaceDriver)) {
      c.JSON(400, { error: "对话工作区倾向只能是 docker、native 或留空" });
      return;
    }
  }
  let normalized;
  try {
    normalized = normalizeAndValidateAssistantPreferences(body, existing);
  } catch (err) {
    c.JSON(400, { error: err.message });
    return;
  }
  let saved;
  try {
    saved = this.repo.PutAssistantPreferences(user.ID, normalized);
  } catch (_) {
    c.JSON(500, { error: "保存设置失败，请重试" });
    return;
  }
  c.JSON(200, saved.Sanitized());
}

/**
 * 探测“帮我批准审查模型 → 自定义 API 和模型”的远程可用模型列表（不持久化任何未保存字段）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function probeApprovalReviewModels(c) {
  const { decode } = require("./gin_helpers.js"); // 尚未转写的同包文件，保留未来路径
  const { cliModelProbeResult, cliModelsOf } = require("./cli_models_probe.js"); // 尚未转写的同包文件，保留未来路径
  const [user, ok] = this.requestUser(c.Request, true);
  if (!ok || user.ID <= 0) {
    c.JSON(401, new cliModelProbeResult({ Error: "请先登录" }));
    return;
  }
  const req = { protocol: "", baseUrl: null, apiKey: "", apiKeyClear: false };
  if (!decode(c, req)) {
    return;
  }
  const protocol = (req.protocol || "").trim();
  if (
    protocol !== AgentCLIProtocolChat &&
    protocol !== AgentCLIProtocolResponses &&
    protocol !== AgentCLIProtocolMessages &&
    protocol !== AgentCLIProtocolGemini
  ) {
    c.JSON(200, new cliModelProbeResult({ Error: "请选择支持的接口协议（Chat Completions / Responses / Messages / Gemini）" }));
    return;
  }
  const existingAPI = this.repo ? this.repo.AssistantPreferences(user.ID).ApprovalReviewAPI : null;
  let baseURL = existingAPI ? (existingAPI.BaseURL || "").trim() : "";
  if (req.baseUrl !== null && req.baseUrl !== undefined) {
    baseURL = String(req.baseUrl).trim();
  }
  if (baseURL !== "") {
    try {
      validateApprovalReviewBaseURL(baseURL);
    } catch (err) {
      c.JSON(200, new cliModelProbeResult({ Error: err.message }));
      return;
    }
  }
  let apiKey = (req.apiKey || "").trim();
  if (apiKey === "" && !req.apiKeyClear && existingAPI && (existingAPI.APIKey || "").trim() !== "") {
    if (approvalReviewSameOrigin(existingAPI.Protocol, existingAPI.BaseURL, protocol, baseURL)) {
      apiKey = existingAPI.APIKey.trim();
    } else {
      c.JSON(200, new cliModelProbeResult({ Error: "API 地址已跨源变更，请重新填写自定义审查 API Key" }));
      return;
    }
  }
  if (apiKey === "") {
    c.JSON(200, new cliModelProbeResult({ Error: "请先填写自定义审查 API Key" }));
    return;
  }
  let models;
  try {
    models = discoverApprovalReviewAPIModels(c.Request.Context(), protocol, apiKey, baseURL);
  } catch (err) {
    c.JSON(200, new cliModelProbeResult({ Error: "获取模型列表失败：" + err.message }));
    return;
  }
  if (!models || models.length === 0) {
    c.JSON(200, new cliModelProbeResult({ Error: "服务没有返回可用模型，可以手动填写模型 ID" }));
    return;
  }
  c.JSON(200, new cliModelProbeResult({ Models: cliModelsOf(models), Source: "remote" }));
}

/**
 * 计算自定义审查 API 配置对应的规范化源（scheme://host:port），防止已保存密钥被跨源复用。
 * @param {string} protocol 接口协议。
 * @param {string} rawBaseURL 原始 BaseURL（为空时按协议映射至官方端点）。
 * @returns {string} 规范化源字符串；解析失败返回空字符串。
 */
function approvalReviewEffectiveOrigin(protocol, rawBaseURL) {
  const { assistantAnthropicAPIBase } = require("./cli_models_probe.js"); // 尚未转写的同包文件，保留未来路径
  let baseURL = (rawBaseURL || "").trim();
  if (baseURL === "") {
    switch ((protocol || "").trim()) {
      case AgentCLIProtocolMessages:
        baseURL = assistantAnthropicAPIBase;
        break;
      case AgentCLIProtocolChat:
      case AgentCLIProtocolResponses:
        baseURL = "https://api.openai.com/v1";
        break;
      case AgentCLIProtocolGemini:
        baseURL = "https://generativelanguage.googleapis.com";
        break;
      default:
        return "";
    }
  }
  let u;
  try {
    u = new URL(baseURL);
  } catch (_) {
    return "";
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.host) {
    return "";
  }
  const scheme = u.protocol.slice(0, -1).toLowerCase();
  const host = u.hostname.toLowerCase();
  const port = u.port || (scheme === "https" ? "443" : "80");
  return `${scheme}://${host}:${port}`;
}

/**
 * 判断两组协议与 BaseURL 是否指向同一个规范化源。
 * @param {string} protoA 协议 A。
 * @param {string} baseA 地址 A。
 * @param {string} protoB 协议 B。
 * @param {string} baseB 地址 B。
 * @returns {boolean} 是否同源。
 */
function approvalReviewSameOrigin(protoA, baseA, protoB, baseB) {
  const originA = approvalReviewEffectiveOrigin(protoA, baseA);
  const originB = approvalReviewEffectiveOrigin(protoB, baseB);
  return originA !== "" && originA === originB;
}

/**
 * 规范化并校验助手偏好设置（审批审查模式、CLI 审查模型、自定义审查 API 及跨源密钥保护）。
 * @param {AssistantPreferences} body 待保存偏好设置。
 * @param {AssistantPreferences} existing 已存在偏好设置。
 * @returns {AssistantPreferences} 规范化后的偏好设置；校验失败时抛出错误。
 */
function normalizeAndValidateAssistantPreferences(body, existing) {
  const out = new AssistantPreferences({ ...body });
  const rawMode = (body.ApprovalReviewMode || "").trim();
  const modeExplicit = rawMode !== "";
  let mode = rawMode;
  if (mode === "") {
    if (
      body.ApprovalReviewAPI &&
      ((body.ApprovalReviewAPI.Model || "").trim() !== "" ||
        (body.ApprovalReviewAPI.APIKey || "").trim() !== "" ||
        (body.ApprovalReviewAPI.BaseURL || "").trim() !== "")
    ) {
      mode = ApprovalReviewModeAPI;
    } else if ((body.ApprovalReviewModel || "").trim() !== "") {
      mode = ApprovalReviewModeCLI;
    } else {
      mode = existing.EffectiveApprovalReviewMode();
    }
  }
  if (mode !== ApprovalReviewModeFollow && mode !== ApprovalReviewModeCLI && mode !== ApprovalReviewModeAPI) {
    throw new Error("审查模式不受支持");
  }
  out.ApprovalReviewMode = mode;

  if ((body.ApprovalReviewModel || "").trim() !== "") {
    out.ApprovalReviewModel = validateApprovalReviewModel(body.ApprovalReviewModel);
  } else if (modeExplicit && mode === ApprovalReviewModeCLI) {
    throw new Error("请选择或填写自定义审查模型 ID");
  } else {
    out.ApprovalReviewModel = existing.ApprovalReviewModel;
  }

  let originChangedWithoutKey = false;
  if (body.ApprovalReviewAPI) {
    const cfg = new ApprovalReviewAPIConfig({
      Protocol: (body.ApprovalReviewAPI.Protocol || "").trim(),
      BaseURL: (body.ApprovalReviewAPI.BaseURL || "").trim(),
      Model: (body.ApprovalReviewAPI.Model || "").trim(),
    });
    if (body.ApprovalReviewAPI.APIKeyClear) {
      cfg.APIKey = "";
    } else if ((body.ApprovalReviewAPI.APIKey || "").trim() !== "") {
      cfg.APIKey = body.ApprovalReviewAPI.APIKey.trim();
    } else if (existing.ApprovalReviewAPI && (existing.ApprovalReviewAPI.APIKey || "").trim() !== "") {
      if (approvalReviewSameOrigin(existing.ApprovalReviewAPI.Protocol, existing.ApprovalReviewAPI.BaseURL, cfg.Protocol, cfg.BaseURL)) {
        cfg.APIKey = existing.ApprovalReviewAPI.APIKey.trim();
      } else {
        originChangedWithoutKey = true;
      }
    }
    if (cfg.Protocol === "" && cfg.BaseURL === "" && cfg.Model === "" && cfg.APIKey === "") {
      out.ApprovalReviewAPI = null;
    } else {
      out.ApprovalReviewAPI = cfg;
    }
  } else {
    out.ApprovalReviewAPI = existing.ApprovalReviewAPI;
  }

  if (mode === ApprovalReviewModeAPI) {
    validateApprovalReviewAPIShape(out.ApprovalReviewAPI);
    if (originChangedWithoutKey) {
      throw new Error("API 地址已跨源变更，请重新填写自定义审查 API Key");
    }
    validateApprovalReviewAPIKey(out.ApprovalReviewAPI);
  } else if (out.ApprovalReviewAPI && out.ApprovalReviewAPI.BaseURL !== "") {
    validateApprovalReviewBaseURL(out.ApprovalReviewAPI.BaseURL);
  }
  return out;
}

/**
 * 校验自定义审查 API 的协议、BaseURL 与模型 ID 结构。
 * @param {ApprovalReviewAPIConfig|null} cfg 自定义审查 API 配置。
 * @returns {void} 无返回值；不合法时抛出错误。
 */
function validateApprovalReviewAPIShape(cfg) {
  if (!cfg) {
    throw new Error("请填写自定义审查 API 配置");
  }
  if (
    cfg.Protocol !== AgentCLIProtocolChat &&
    cfg.Protocol !== AgentCLIProtocolResponses &&
    cfg.Protocol !== AgentCLIProtocolMessages &&
    cfg.Protocol !== AgentCLIProtocolGemini
  ) {
    throw new Error("请选择支持的接口协议（Chat Completions / Responses / Messages / Gemini）");
  }
  if (cfg.BaseURL !== "") {
    validateApprovalReviewBaseURL(cfg.BaseURL);
  }
  if (cfg.Model === "") {
    throw new Error("请填写自定义审查模型 ID");
  }
  if (cfg.Model.length > 160 || !assistantValidEngineModel(cfg.Model)) {
    throw new Error("自定义审查模型 ID 格式不正确");
  }
}

/**
 * 校验自定义审查 API Key 非空且不含换行或超长。
 * @param {ApprovalReviewAPIConfig|null} cfg 自定义审查 API 配置。
 * @returns {void} 无返回值；不合法时抛出错误。
 */
function validateApprovalReviewAPIKey(cfg) {
  if (!cfg || cfg.APIKey === "") {
    throw new Error("请填写自定义审查 API Key");
  }
  if (cfg.APIKey.length > 512 || /[\r\n]/.test(cfg.APIKey)) {
    throw new Error("自定义审查 API Key 格式不正确");
  }
}

/**
 * 校验自定义审查 BaseURL 的协议、格式与 HTTP 出站白名单限制。
 * @param {string} raw 原始 BaseURL 字符串。
 * @returns {void} 无返回值；不合法时抛出错误。
 */
function validateApprovalReviewBaseURL(raw) {
  if (raw.length > 512 || /[ \t\r\n]/.test(raw)) {
    throw new Error("Base URL 格式不正确");
  }
  let u;
  try {
    u = new URL(raw);
  } catch (_) {
    throw new Error("Base URL 必须以 https:// 开头");
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname || u.username || u.password) {
    throw new Error("Base URL 必须以 https:// 开头");
  }
  if (u.protocol === "http:" && approvalAllowedEgressPrefixes().length === 0) {
    throw new Error(`自定义审查 Base URL 仅支持 https://（如需通过 http:// 访问内网网关，请配置 ${approvalEgressAllowCIDRsEnv}）`);
  }
}

/**
 * 校验并规范化自定义 CLI 审查模型 ID。
 * @param {string} raw 原始模型 ID。
 * @returns {string} 规范化后的模型 ID；不合法时抛出错误。
 */
function validateApprovalReviewModel(raw) {
  let value = (raw || "").trim();
  if (value === "") {
    return "";
  }
  if (value.startsWith(assistantEngineCodeBuddy + ":")) {
    value = value.slice(assistantEngineCodeBuddy.length + 1).trim();
    if (value === "") {
      throw new Error("审查模型 ID 不能为空");
    }
  }
  if (value.length > 160) {
    throw new Error("审查模型 ID 过长");
  }
  if (value.includes(":") && !assistantModelHasEnginePrefix(value)) {
    throw new Error("审查模型 CLI 前缀不受支持，请从已配置模型选择或使用 <CLI>:<模型ID> 格式");
  }
  const [, modelID] = assistantModelEngine(value);
  if (!assistantValidEngineModel(modelID)) {
    throw new Error("审查模型 ID 格式不正确");
  }
  return value;
}

/**
 * 将偏好设置与审查模型探测处理器挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantPreferencesMethods(HandlersClass) {
  HandlersClass.prototype.preferences = preferences;
  HandlersClass.prototype.probeApprovalReviewModels = probeApprovalReviewModels;
}

module.exports = {
  approvalReviewEffectiveOrigin,
  approvalReviewSameOrigin,
  normalizeAndValidateAssistantPreferences,
  validateApprovalReviewAPIShape,
  validateApprovalReviewAPIKey,
  validateApprovalReviewBaseURL,
  validateApprovalReviewModel,
  attachAssistantPreferencesMethods,
};
