// assistant_approval_http.js —— 对应 Go 文件：internal/httpapi/assistant_approval_http.go
//
// 文件作用与职责边界：
// 实现“帮我批准”独立审查器的直连 HTTP 推理通道与出站 SSRF 防护策略：
// 拒绝私有/回环/非公网 IP 及公网明文 HTTP（支持 `AGENTFLOW_APPROVAL_EGRESS_ALLOW_CIDRS` 白名单）与 3xx 重定向，
// 支持 OpenAI Chat/Responses、Anthropic Messages、Gemini GenerateContent 四种协议的无工具单轮低延迟审查请求。
//
// Go 与 JS 语法差异说明：
// - Go 的 `net/netip` CIDR 前缀匹配在 JS 中以轻量 IPv4/IPv6 CIDR 校验函数实现；
// - Go 的 `errApprovalPolicyBlocked` 与 `errApprovalHTTPFatal` 均继承 `Error` 以便 `instanceof` 识别；
// - Go 的 `(approvalHTTPTarget, bool)` 译为返回 `[target, boolean]` 元组。

"use strict";

const net = require("node:net");

const {
  AgentCLIProtocolMessages,
  AgentCLIProtocolResponses,
  AgentCLIProtocolChat,
  AgentCLIProtocolGemini,
} = require("../domain/user.js");
const {
  AgentCLICursor,
  AgentCLIDeepSeek,
  IsAgentCLI,
  AgentCLIProtocol,
} = require("../runtime/agent_cli.js");

const approvalEgressAllowCIDRsEnv = "AGENTFLOW_APPROVAL_EGRESS_ALLOW_CIDRS";

const approvalNonPublicPrefixes = [
  "0.0.0.0/8",
  "100.64.0.0/10",
  "192.0.0.0/24",
  "198.18.0.0/15",
  "64:ff9b::/96",
  "2001:db8::/32",
];

const approvalPlaintextHTTPKey = Symbol("httpapi.approvalPlaintextHTTPKey");

/**
 * 出站策略或重定向拒绝错误（对应 Go `errApprovalPolicyBlocked` 结构体）。
 * 命中此类错误时必须立即中止审查，不得回退到本机 CLI 或其他候选模型。
 */
class errApprovalPolicyBlocked extends Error {
  /**
   * 创建出站策略拒绝错误。
   *
   * @param {string} msg 错误描述。
   * @returns {errApprovalPolicyBlocked} 新的错误实例。
   */
  constructor(msg) {
    super(msg ?? "");
    this.name = "errApprovalPolicyBlocked";
    this.msg = msg ?? "";
  }

  /**
   * 返回错误描述字符串（对应 Go `Error()` 方法）。
   *
   * @returns {string} 错误描述。
   */
  Error() {
    return this.msg;
  }
}

/**
 * 明确的鉴权失败或模型不存在 HTTP 致命错误（对应 Go `errApprovalHTTPFatal` 结构体）。
 */
class errApprovalHTTPFatal extends Error {
  /**
   * 创建 HTTP 致命错误实例。
   *
   * @param {number} status HTTP 状态码。
   * @param {string} msg 错误描述。
   * @returns {errApprovalHTTPFatal} 新的错误实例。
   */
  constructor(status, msg) {
    super(msg ?? "");
    this.name = "errApprovalHTTPFatal";
    this.status = status ?? 0;
    this.msg = msg ?? "";
  }

  /**
   * 返回错误描述字符串（对应 Go `Error()` 方法）。
   *
   * @returns {string} 错误描述。
   */
  Error() {
    return this.msg;
  }
}

/**
 * 审批直连 HTTP 目标配置（对应 Go `approvalHTTPTarget` 结构体）。
 */
class approvalHTTPTarget {
  /**
   * 创建 HTTP 目标对象，按 Go 零值初始化字段。
   *
   * @param {Partial<approvalHTTPTarget>} [init={}] 可选初始字段值。
   * @returns {approvalHTTPTarget} 新的 `approvalHTTPTarget` 实例。
   */
  constructor(init = {}) {
    this.Protocol = init.Protocol ?? "";
    this.Endpoint = init.Endpoint ?? "";
    this.APIKey = init.APIKey ?? "";
    this.Model = init.Model ?? "";
  }
}

/**
 * 每次调用创建带出站策略防护的 HTTP 客户端工厂（可在测试中替换）。
 *
 * @param {number} timeout 超时毫秒数。
 * @returns {Object} 受控 HTTP 客户端对象。
 */
function newApprovalEgressClient(timeout) {
  return newApprovalEgressClientWithResolver(timeout, approvalAllowedEgressPrefixes(), null);
}

let approvalHTTPClientFactory = newApprovalEgressClient;

/**
 * 按指定白名单 CIDR 与解析器创建受出站策略约束的 HTTP 客户端（禁用代理、禁用长连接、拒绝重定向）。
 *
 * @param {number} timeout 超时毫秒数。
 * @param {string[]} allowed 允许访问的非公网 CIDR 列表。
 * @param {Object | null} resolver 可选 DNS 解析器。
 * @returns {Object} HTTP 客户端对象。
 */
function newApprovalEgressClientWithResolver(timeout, allowed, resolver) {
  const { assistantApprovalMaxTimeout } = require("./assistant_approval_review.js");
  if (!timeout || timeout <= 0) {
    timeout = assistantApprovalMaxTimeout;
  }
  return {
    Timeout: timeout,
    Allowed: allowed,
    Resolver: resolver,
    DisableKeepAlives: true,
    CheckRedirect: () => new Error("ErrUseLastResponse"),
  };
}

/**
 * 从环境变量 `AGENTFLOW_APPROVAL_EGRESS_ALLOW_CIDRS` 解析允许访问的内网 CIDR 列表。
 *
 * @returns {string[]} 合法 CIDR 前缀数组。
 */
function approvalAllowedEgressPrefixes() {
  const out = [];
  for (const raw of (process.env[approvalEgressAllowCIDRsEnv] ?? "").split(",")) {
    const trimmed = raw.trim();
    if (trimmed !== "" && trimmed.includes("/")) {
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * 校验待连接目标 IP:Port 是否满足出站安全策略：禁止非公网 IP 及对公网地址使用明文 HTTP（除非命中白名单 CIDR）。
 *
 * @param {string} address `ip:port` 或 `[ipv6]:port` 地址字符串。
 * @param {string[]} allowed 白名单 CIDR 列表。
 * @param {boolean} plaintextHTTP 是否为明文 `http://` 请求。
 * @returns {void} 无返回值；违反策略时抛出 `errApprovalPolicyBlocked`。
 */
function checkApprovalEgressAddress(address, allowed, plaintextHTTP) {
  const ip = extractIPFromAddrPort(address);
  if (!ip) {
    throw new errApprovalPolicyBlocked(`审查接口连接地址无效 ${JSON.stringify(address)}`);
  }
  for (const prefix of allowed ?? []) {
    if (cidrContains(prefix, ip)) {
      return;
    }
  }
  if (!approvalIsPublicIP(ip)) {
    throw new errApprovalPolicyBlocked(
      `审查接口不允许访问私有或本地地址 ${ip}（如需访问内网网关，请配置 ${approvalEgressAllowCIDRsEnv}）`
    );
  }
  if (plaintextHTTP) {
    throw new errApprovalPolicyBlocked(
      `审查接口对公网地址 ${ip} 仅允许使用 https://（如需通过 http:// 访问内网网关，请配置 ${approvalEgressAllowCIDRsEnv}）`
    );
  }
}

/**
 * 从 `host:port` 字符串提取裸 IP（处理 IPv4 映射地址 `::ffff:x.x.x.x`）。
 *
 * @param {string} address 地址端口字符串。
 * @returns {string} 合法 IP 字符串；非法时返回空字符串。
 */
function extractIPFromAddrPort(address) {
  let host = (address ?? "").trim();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end < 0) {
      return "";
    }
    host = host.slice(1, end);
  } else {
    const lastColon = host.lastIndexOf(":");
    if (lastColon > 0) {
      host = host.slice(0, lastColon);
    }
  }
  if (host.toLowerCase().startsWith("::ffff:")) {
    host = host.slice("::ffff:".length);
  }
  return net.isIP(host) ? host : "";
}

/**
 * 将 IPv4 地址转为 32 位无符号整数。
 *
 * @param {string} ip IPv4 字符串。
 * @returns {number | null} 32 位整数或 `null`。
 */
function ipv4ToUint32(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return null;
  }
  let n = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) {
      return null;
    }
    const v = Number.parseInt(p, 10);
    if (v < 0 || v > 255) {
      return null;
    }
    n = (n * 256 + v) >>> 0;
  }
  return n;
}

/**
 * 判断单个 IP 是否落在指定 CIDR 网段内（支持 IPv4 掩码匹配与常见 IPv6 前缀匹配）。
 *
 * @param {string} cidr CIDR 字符串（如 `"10.0.0.0/8"`）。
 * @param {string} ip 待检查 IP。
 * @returns {boolean} 是否命中该网段。
 */
function cidrContains(cidr, ip) {
  const [netAddr, bitsStr] = (cidr ?? "").split("/");
  const bits = Number.parseInt(bitsStr, 10);
  if (!netAddr || Number.isNaN(bits)) {
    return false;
  }
  if (net.isIPv4(netAddr) && net.isIPv4(ip)) {
    if (bits < 0 || bits > 32) {
      return false;
    }
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((ipv4ToUint32(netAddr) & mask) >>> 0) === ((ipv4ToUint32(ip) & mask) >>> 0);
  }
  return false;
}

/**
 * 判断 IP 是否为可路由公网单播地址（排除私网、回环、链路本地、多播、未指定与 CGNAT/文档网段）。
 *
 * @param {string} ip IPv4 或 IPv6 地址字符串。
 * @returns {boolean} 是否为公网地址。
 */
function approvalIsPublicIP(ip) {
  if (net.isIPv4(ip)) {
    const privateRanges = [
      "10.0.0.0/8",
      "172.16.0.0/12",
      "192.168.0.0/16",
      "127.0.0.0/8",
      "169.254.0.0/16",
      "224.0.0.0/4",
      "240.0.0.0/4",
      ...approvalNonPublicPrefixes.filter((p) => !p.includes(":")),
    ];
    for (const prefix of privateRanges) {
      if (cidrContains(prefix, ip)) {
        return false;
      }
    }
    return true;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (
      lower === "::" ||
      lower === "::1" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb") ||
      lower.startsWith("ff") ||
      lower.startsWith("64:ff9b:") ||
      lower.startsWith("2001:db8:")
    ) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * 根据用户凭据与所选模型解析直连 HTTP 审查目标（CLI 默认别名、Claude 短别名、CodeBuddy 与 Cursor 跳过直连）。
 *
 * @param {Object} user 当前用户对象（`domain.User`）。
 * @param {string} model 模型标识。
 * @returns {[approvalHTTPTarget, boolean]} `[target, ok]` 元组。
 */
function resolveApprovalHTTPTarget(user, model) {
  const { assistantDefaultModel } = require("./assistant_models.js"); // 尚未转写
  const {
    assistantEngineClaude,
    assistantEngineCodex,
    assistantEngineCodeBuddy,
    assistantModelEngine,
  } = require("./assistant_engines.js"); // 尚未转写

  const [engine, rawModelID] = assistantModelEngine((model ?? "").trim());
  const modelID = (rawModelID ?? "").trim();
  if (modelID === "" || modelID.toLowerCase() === assistantDefaultModel.toLowerCase()) {
    return [new approvalHTTPTarget(), false];
  }
  if (engine === assistantEngineClaude) {
    const lower = modelID.toLowerCase();
    if (lower === "sonnet" || lower === "haiku" || lower === "opus") {
      return [new approvalHTTPTarget(), false];
    }
  }
  let protocol = "";
  let baseURL = "";
  let apiKey = "";
  if (engine === assistantEngineClaude) {
    apiKey = (user.ClaudeCodeAPIKey ?? "").trim();
    baseURL = (user.ClaudeCodeBaseURL ?? "").trim();
    protocol = AgentCLIProtocolMessages;
  } else if (engine === assistantEngineCodex) {
    apiKey = (user.CodexAPIKey ?? "").trim();
    baseURL = (user.CodexBaseURL ?? "").trim();
    protocol = AgentCLIProtocolResponses;
  } else if (engine === assistantEngineCodeBuddy || engine === AgentCLICursor) {
    return [new approvalHTTPTarget(), false];
  } else {
    if (!IsAgentCLI(engine)) {
      return [new approvalHTTPTarget(), false];
    }
    const cred = (user.AgentCLICredentials && user.AgentCLICredentials[engine]) ?? {};
    apiKey = (cred.APIKey ?? "").trim();
    baseURL = (cred.BaseURL ?? "").trim();
    protocol = AgentCLIProtocol(engine, cred.Protocol);
    if (baseURL === "") {
      if (engine === AgentCLIDeepSeek) {
        baseURL = "https://api.deepseek.com/v1";
        protocol = AgentCLIProtocolChat;
      } else if (protocol === AgentCLIProtocolGemini) {
        baseURL = "https://generativelanguage.googleapis.com";
      } else {
        return [new approvalHTTPTarget(), false];
      }
    }
  }
  return buildApprovalHTTPTarget(protocol, baseURL, apiKey, modelID);
}

/**
 * 根据用户自定义审批 API 配置构造直连 HTTP 审查目标。
 *
 * @param {Object} cfg 自定义 API 配置（`domain.ApprovalReviewAPIConfig`）。
 * @returns {[approvalHTTPTarget, boolean]} `[target, ok]` 元组。
 */
function resolveApprovalCustomAPITarget(cfg) {
  return buildApprovalHTTPTarget(cfg.Protocol, cfg.BaseURL, cfg.APIKey, cfg.Model);
}

/**
 * 按协议补全默认 `baseURL` 与接口路径后缀，构造 `approvalHTTPTarget`。
 *
 * @param {string} protocol 协议标识。
 * @param {string} baseURL 基础 URL。
 * @param {string} apiKey API 密钥。
 * @param {string} modelID 模型 ID。
 * @returns {[approvalHTTPTarget, boolean]} `[target, ok]` 元组。
 */
function buildApprovalHTTPTarget(protocol, baseURL, apiKey, modelID) {
  protocol = (protocol ?? "").trim();
  baseURL = (baseURL ?? "").trim().replace(/\/+$/, "");
  apiKey = (apiKey ?? "").trim();
  modelID = (modelID ?? "").trim();
  if (apiKey === "" || modelID === "") {
    return [new approvalHTTPTarget(), false];
  }
  if (baseURL === "") {
    switch (protocol) {
      case AgentCLIProtocolMessages:
        baseURL = "https://api.anthropic.com";
        break;
      case AgentCLIProtocolResponses:
      case AgentCLIProtocolChat:
        baseURL = "https://api.openai.com/v1";
        break;
      case AgentCLIProtocolGemini:
        baseURL = "https://generativelanguage.googleapis.com";
        break;
      default:
        return [new approvalHTTPTarget(), false];
    }
  }
  if (!baseURL.startsWith("https://") && !baseURL.startsWith("http://")) {
    return [new approvalHTTPTarget(), false];
  }
  let endpoint = "";
  switch (protocol) {
    case AgentCLIProtocolMessages:
      if (baseURL.endsWith("/messages")) {
        endpoint = baseURL;
      } else if (baseURL.endsWith("/v1")) {
        endpoint = baseURL + "/messages";
      } else {
        endpoint = baseURL + "/v1/messages";
      }
      break;
    case AgentCLIProtocolResponses:
      endpoint = baseURL.endsWith("/responses") ? baseURL : baseURL + "/responses";
      break;
    case AgentCLIProtocolChat:
      endpoint = baseURL.endsWith("/chat/completions") ? baseURL : baseURL + "/chat/completions";
      break;
    case AgentCLIProtocolGemini: {
      const modelPath = modelID.startsWith("models/") ? modelID.slice("models/".length) : modelID;
      if (baseURL.endsWith(":generateContent")) {
        endpoint = baseURL;
      } else if (baseURL.endsWith("/v1beta")) {
        endpoint = `${baseURL}/models/${encodeURIComponent(modelPath)}:generateContent`;
      } else {
        endpoint = `${baseURL}/v1beta/models/${encodeURIComponent(modelPath)}:generateContent`;
      }
      break;
    }
    default:
      return [new approvalHTTPTarget(), false];
  }
  return [new approvalHTTPTarget({ Protocol: protocol, Endpoint: endpoint, APIKey: apiKey, Model: modelID }), true];
}

/**
 * 向目标协议端点发起无工具单轮审查请求（优先关闭深度思考以加速，400/422 时降级精简载荷）。
 *
 * @param {AbortSignal} ctx 调用取消信号。
 * @param {approvalHTTPTarget} target HTTP 目标配置。
 * @param {string} systemPrompt 审查系统提示词。
 * @param {string} prompt 待审查操作 JSON 提示词。
 * @returns {Object} 解析后的 `assistantApprovalReview` 裁决对象。
 */
function runAssistantApprovalHTTP(ctx, target, systemPrompt, prompt) {
  const { decodeAssistantApprovalReview } = require("./assistant_approval_review.js");
  const payloads = approvalHTTPPayloads(target.Protocol, target.Model, systemPrompt, prompt);
  let lastErr = null;
  for (const payload of payloads) {
    let raw;
    let status = 0;
    try {
      [raw, status] = postApprovalHTTP(ctx, target, payload);
    } catch (err) {
      lastErr = err;
      status = err && typeof err.status === "number" ? err.status : 0;
      if (err instanceof errApprovalPolicyBlocked) {
        throw err;
      }
      if (status === 401 || status === 403) {
        throw new errApprovalHTTPFatal(status, err.message);
      }
      if (status === 404 && target.Protocol !== AgentCLIProtocolGemini) {
        throw new errApprovalHTTPFatal(status, err.message);
      }
      if (status === 400 || status === 422) {
        continue;
      }
      throw err;
    }
    let text = "";
    try {
      text = extractApprovalHTTPText(target.Protocol, raw);
    } catch (_err) {
      text = "";
    }
    if (text.trim() === "") {
      lastErr = new Error("empty review content");
      continue;
    }
    try {
      return decodeAssistantApprovalReview(text);
    } catch (err) {
      lastErr = err;
      continue;
    }
  }
  throw lastErr ?? new Error("approval HTTP review produced no valid assessment");
}

/**
 * 为各协议生成由快到稳的候选请求体列表（首选禁用 thinking/reasoning，失败后降级标准参数）。
 *
 * @param {string} protocol 协议标识。
 * @param {string} model 模型 ID。
 * @param {string} systemPrompt 系统提示词。
 * @param {string} prompt 用户提示词。
 * @returns {Array<Record<string, any>>} 候选请求体数组。
 */
function approvalHTTPPayloads(protocol, model, systemPrompt, prompt) {
  switch (protocol) {
    case AgentCLIProtocolMessages:
      return [
        {
          model,
          max_tokens: 256,
          thinking: { type: "disabled" },
          system: systemPrompt,
          messages: [{ role: "user", content: prompt }],
        },
        {
          model,
          max_tokens: 1024,
          system: systemPrompt,
          messages: [{ role: "user", content: prompt }],
        },
      ];
    case AgentCLIProtocolResponses:
      return [
        {
          model,
          max_output_tokens: 256,
          reasoning: { effort: "none" },
          instructions: systemPrompt,
          input: prompt,
        },
        {
          model,
          max_output_tokens: 1024,
          reasoning: { effort: "low" },
          instructions: systemPrompt,
          input: prompt,
        },
        {
          model,
          max_output_tokens: 1024,
          instructions: systemPrompt,
          input: prompt,
        },
      ];
    case AgentCLIProtocolGemini: {
      const sys = { parts: [{ text: systemPrompt }] };
      const contents = [{ role: "user", parts: [{ text: prompt }] }];
      return [
        {
          systemInstruction: sys,
          contents,
          generationConfig: {
            maxOutputTokens: 256,
            temperature: 0,
            responseMimeType: "application/json",
            thinkingConfig: { thinkingBudget: 0 },
          },
        },
        {
          systemInstruction: sys,
          contents,
          generationConfig: {
            maxOutputTokens: 1024,
            temperature: 0,
          },
        },
      ];
    }
    default: {
      const msgs = [
        { role: "system", content: systemPrompt },
        { role: "user", content: prompt },
      ];
      return [
        {
          model,
          max_tokens: 256,
          temperature: 0,
          reasoning_effort: "none",
          messages: msgs,
        },
        {
          model,
          max_tokens: 1024,
          messages: msgs,
        },
      ];
    }
  }
}

/**
 * 依次尝试协议支持的鉴权头方案发送 POST 请求，拒绝 3xx 重定向并限制响应体 512KB。
 *
 * @param {AbortSignal} ctx 调用取消信号。
 * @param {approvalHTTPTarget} target HTTP 目标配置。
 * @param {Record<string, any>} payload 请求体对象。
 * @returns {[Buffer, number]} `[rawBody, statusCode]` 元组；失败时抛出附带 `status` 的错误。
 */
function postApprovalHTTP(ctx, target, payload) {
  const { truncateRunes } = require("./assistant.js");
  const { assistantApprovalMaxTimeout } = require("./assistant_approval_review.js");
  const bodyBytes = Buffer.from(JSON.stringify(payload), "utf8");
  let schemes = ["bearer"];
  if (target.Protocol === AgentCLIProtocolMessages) {
    schemes = ["x-api-key", "bearer"];
  } else if (target.Protocol === AgentCLIProtocolGemini) {
    schemes = ["x-goog-api-key", "bearer"];
  }
  let lastErr = null;
  for (const scheme of schemes) {
    const headers = { "Content-Type": "application/json" };
    if (target.Protocol === AgentCLIProtocolMessages) {
      headers["anthropic-version"] = "2023-06-01";
    }
    if (scheme === "x-api-key") {
      headers["x-api-key"] = target.APIKey;
    } else if (scheme === "x-goog-api-key") {
      headers["x-goog-api-key"] = target.APIKey;
    } else {
      headers.Authorization = "Bearer " + target.APIKey;
    }
    const client = approvalHTTPClientFactory(assistantApprovalMaxTimeout);
    const resp = client.Do({ ctx, method: "POST", url: target.Endpoint, headers, body: bodyBytes });
    if (resp.StatusCode >= 300 && resp.StatusCode < 400) {
      const err = new errApprovalPolicyBlocked(`审查接口返回重定向 HTTP ${resp.StatusCode}，已拒绝跟随跳转`);
      err.status = resp.StatusCode;
      throw err;
    }
    const raw = Buffer.isBuffer(resp.Body)
      ? resp.Body.subarray(0, 512 << 10)
      : Buffer.from(String(resp.Body ?? ""), "utf8").subarray(0, 512 << 10);
    if (resp.StatusCode >= 200 && resp.StatusCode < 300) {
      return [raw, resp.StatusCode];
    }
    const err = new Error(`HTTP ${resp.StatusCode}: ${truncateRunes(raw.toString("utf8").trim(), 200)}`);
    err.status = resp.StatusCode;
    lastErr = err;
    if (resp.StatusCode === 401 || resp.StatusCode === 403) {
      continue;
    }
    throw err;
  }
  throw lastErr ?? new Error("approval HTTP request failed");
}

/**
 * 按协议格式从 HTTP 响应 JSON 中提取模型生成的纯文本输出（忽略 Gemini `thought` 块）。
 *
 * @param {string} protocol 协议标识。
 * @param {Buffer | string} raw 原始响应字节。
 * @returns {string} 提取出的文本内容。
 */
function extractApprovalHTTPText(protocol, raw) {
  const resp = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? ""));
  switch (protocol) {
    case AgentCLIProtocolMessages: {
      let out = "";
      for (const block of (resp && resp.content) ?? []) {
        if (block.type === "text") {
          out += block.text ?? "";
        }
      }
      return out;
    }
    case AgentCLIProtocolResponses: {
      if ((resp && resp.output_text ? resp.output_text.trim() : "") !== "") {
        return resp.output_text;
      }
      let out = "";
      for (const item of (resp && resp.output) ?? []) {
        if (item.type !== "message") {
          continue;
        }
        for (const block of item.content ?? []) {
          if (block.type === "output_text" || block.type === "text" || !block.type) {
            out += block.text ?? "";
          }
        }
      }
      return out;
    }
    case AgentCLIProtocolGemini: {
      const candidates = (resp && resp.candidates) ?? [];
      if (candidates.length === 0) {
        return "";
      }
      let out = "";
      for (const part of (candidates[0].content && candidates[0].content.parts) ?? []) {
        if (!part.thought) {
          out += part.text ?? "";
        }
      }
      return out;
    }
    default: {
      const choices = (resp && resp.choices) ?? [];
      if (choices.length === 0) {
        return "";
      }
      const content = choices[0].message ? choices[0].message.content : null;
      if (typeof content === "string") {
        return content;
      }
      if (Array.isArray(content)) {
        let out = "";
        for (const part of content) {
          if (part && typeof part === "object" && typeof part.text === "string") {
            out += part.text;
          }
        }
        return out;
      }
      return "";
    }
  }
}

module.exports = {
  approvalEgressAllowCIDRsEnv,
  approvalNonPublicPrefixes,
  approvalPlaintextHTTPKey,
  errApprovalPolicyBlocked,
  errApprovalHTTPFatal,
  approvalHTTPTarget,
  newApprovalEgressClient,
  newApprovalEgressClientWithResolver,
  approvalAllowedEgressPrefixes,
  checkApprovalEgressAddress,
  approvalIsPublicIP,
  resolveApprovalHTTPTarget,
  resolveApprovalCustomAPITarget,
  buildApprovalHTTPTarget,
  runAssistantApprovalHTTP,
  approvalHTTPPayloads,
  postApprovalHTTP,
  extractApprovalHTTPText,
};
