// token.js —— 对应 Go 文件：internal/knowledge/token.go
//
// 文件作用与职责边界：
// 实现无状态知识库代理令牌（`afkb1.<base64url>.<hmac_sha256>`）的签发（`SignProxyToken`）与校验（`VerifyProxyToken`）：
// 签名密钥由上游知识库 Token 与平台会话密钥联合派生，因此轮换上游 Token 时会自动吊销所有未过期代理令牌。
//
// Go 与 JS 语法差异说明：
// - Go 的 `hmac.Equal` 译为 `crypto.timingSafeEqual`（长度不等时直接判失败）；
// - Go 的 `ProxyTokenTTL` 译为毫秒数（`48 * 60 * 60 * 1000`）。

"use strict";

const crypto = require("node:crypto");

const { ErrNotConfigured } = require("./client.js");

const proxyTokenPrefix = "afkb1.";

// ProxyTokenTTL 限制单次运行知识库代理令牌的有效期（48 小时）。
const ProxyTokenTTL = 48 * 60 * 60 * 1000;

/**
 * 知识库代理令牌声明载荷（对应 Go `ProxyClaims` 结构体）。
 */
class ProxyClaims {
  /**
   * 创建代理令牌声明对象，按 Go 零值初始化字段。
   *
   * @param {Partial<ProxyClaims>} [init={}] 可选初始字段值。
   * @returns {ProxyClaims} 新的 `ProxyClaims` 实例。
   */
  constructor(init = {}) {
    this.ProjectID = init.ProjectID ?? "";
    this.UserID = init.UserID ?? 0;
    this.AgentID = init.AgentID ?? "";
    this.ExpiresAt = init.ExpiresAt ?? 0;
  }
}

const errInvalidProxyToken = new Error("invalid knowledge proxy token");

/**
 * 为指定调用声明签发无状态知识库代理令牌；未设置过期时间时默认赋予 `ProxyTokenTTL`。
 *
 * @param {Object} settings 知识库配置（`domain.KnowledgeSettings`）。
 * @param {ProxyClaims} claims 令牌声明对象。
 * @param {Date} now 当前时间。
 * @returns {string} 签名后的代理令牌字符串。
 */
function SignProxyToken(settings, claims, now) {
  const key = proxyKey(settings);
  if (key == null) {
    throw ErrNotConfigured;
  }
  const expiresAt = claims.ExpiresAt || Math.floor((now.getTime() + ProxyTokenTTL) / 1000);
  const payload = { e: expiresAt };
  if (claims.ProjectID) {
    payload.p = claims.ProjectID;
  }
  if (claims.UserID) {
    payload.u = claims.UserID;
  }
  if (claims.AgentID) {
    payload.a = claims.AgentID;
  }
  const raw = JSON.stringify(payload);
  const body = proxyTokenPrefix + Buffer.from(raw, "utf8").toString("base64url");
  return body + "." + sign(key, body);
}

/**
 * 校验知识库代理令牌的格式、HMAC-SHA256 签名与有效期，并解析出声明对象。
 *
 * @param {Object} settings 知识库配置（`domain.KnowledgeSettings`）。
 * @param {string} token 待校验的代理令牌。
 * @param {Date} now 当前时间。
 * @returns {ProxyClaims} 校验通过后的声明对象。
 */
function VerifyProxyToken(settings, token, now) {
  const key = proxyKey(settings);
  token = (token ?? "").trim();
  if (key == null || !token.startsWith(proxyTokenPrefix)) {
    throw errInvalidProxyToken;
  }
  const dot = token.lastIndexOf(".");
  if (dot <= proxyTokenPrefix.length) {
    throw errInvalidProxyToken;
  }
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(key, body);
  const sigBuf = Buffer.from(sig, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    throw errInvalidProxyToken;
  }
  let raw;
  try {
    raw = Buffer.from(body.slice(proxyTokenPrefix.length), "base64url");
  } catch (_err) {
    throw errInvalidProxyToken;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (_err) {
    throw errInvalidProxyToken;
  }
  const claims = new ProxyClaims({
    ProjectID: parsed.p ?? "",
    UserID: parsed.u ?? 0,
    AgentID: parsed.a ?? "",
    ExpiresAt: parsed.e ?? 0,
  });
  if (claims.ExpiresAt <= Math.floor(now.getTime() / 1000)) {
    throw new Error("knowledge proxy token expired");
  }
  return claims;
}

/**
 * 从上游 Token 与环境变量中的平台会话密钥派生代理签名密钥。
 *
 * @param {Object} settings 知识库配置（`domain.KnowledgeSettings`）。
 * @returns {Buffer | null} 派生出的 HMAC 密钥字节；未配置上游 Token 时返回 `null`。
 */
function proxyKey(settings) {
  const upstream = (settings.Token ?? "").trim();
  if (upstream === "") {
    return null;
  }
  let secret = (process.env.AGENTFLOW_SESSION_SECRET ?? "").trim();
  if (secret === "") {
    secret = (process.env.SESSION_SECRET ?? "").trim();
  }
  return crypto
    .createHmac("sha256", Buffer.from(upstream, "utf8"))
    .update("agentflow-knowledge-proxy|" + secret)
    .digest();
}

/**
 * 计算令牌正文的十六进制 HMAC-SHA256 签名。
 *
 * @param {Buffer} key 签名密钥字节。
 * @param {string} body 待签名令牌正文。
 * @returns {string} 十六进制签名字符串。
 */
function sign(key, body) {
  return crypto.createHmac("sha256", key).update(body).digest("hex");
}

module.exports = {
  ProxyTokenTTL,
  ProxyClaims,
  SignProxyToken,
  VerifyProxyToken,
};
