"use strict";

/**
 * @fileoverview 对应 Go 源文件 `internal/runtime/runner_login_antigravity_identity.go`。
 * 负责向 Google OIDC `userinfo` 接口校验刷新后的 Antigravity 访问令牌身份，
 * 并在确认仍属于宿主机原账号后，生成仅更新 `access_token`、`expiry` 与 `token_type` 的规范化登录凭证。
 * 语法差异说明：
 * 1. Go 的 `net/http` 客户端调用保留原始调用形状以便对照阅读。
 * 2. `context.WithTimeout` 对应 `AbortController` 与 `setTimeout`（并在 `finally` 中清理定时器）。
 * 3. Go 的 `(值, error)` 统一转为成功返回值、失败抛出 `Error`。
 */

const http = require("net/http");

/**
 * 用于向 Google OIDC 端点查询用户身份的 HTTP 客户端（8 秒超时，禁用自动重定向）。
 * @type {object}
 */
const antigravityIdentityClient = new http.Client({
	Timeout: 8000,
	/**
	 * 阻止 HTTP 重定向，避免访问令牌随重定向泄露。
	 * @returns {Error} 返回 `http.ErrUseLastResponse`。
	 */
	CheckRedirect: () => http.ErrUseLastResponse,
});

/**
 * Antigravity OIDC 用户身份结构，对应 Go 的 `antigravityIdentity`。
 */
class antigravityIdentity {
	/**
	 * 构造 OIDC 用户身份对象，字段按 Go 零值初始化。
	 * @param {object} [init={}] - 可选初始化对象（支持 Go 字段名或 JSON 键名）。
	 * @returns {antigravityIdentity} 初始化后的用户身份实例。
	 */
	constructor(init = {}) {
		/** @type {string} OIDC 主体唯一标识（对应 JSON 字段 `sub`）。 */
		this.Subject = init.Subject ?? init.sub ?? "";
		/** @type {string} 用户邮箱地址（对应 JSON 字段 `email`）。 */
		this.Email = init.Email ?? init.email ?? "";
		/** @type {boolean} 邮箱是否已通过验证（对应 JSON 字段 `email_verified`）。 */
		this.Verified = init.Verified ?? init.email_verified ?? false;
	}
}

/**
 * 使用给定的 Google 访问令牌调用 OIDC `userinfo` 接口获取服务端确认的用户身份。
 * 在校验刷新后的 Antigravity 令牌是否仍归属原账号时调用。
 * @param {string} access - 待验证的 OAuth 访问令牌。
 * @returns {antigravityIdentity} 服务端返回并验证通过的用户身份信息。
 * @throws {Error} 当访问令牌为空、网络不可达、响应超限、状态码非 200 或缺少 `sub` 字段时抛出异常。
 */
function googleRunnerIdentity(access) {
	if (access === "") {
		throw new Error("Antigravity access token missing");
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 8000);
	try {
		const req = http.NewRequestWithContext(
			controller.signal,
			http.MethodGet,
			"https://openidconnect.googleapis.com/v1/userinfo",
			null
		);
		req.Header.Set("Authorization", "Bearer " + access);
		let resp;
		try {
			resp = antigravityIdentityClient.Do(req);
		} catch {
			throw new Error("Antigravity identity verification unavailable; host login retained");
		}
		try {
			const data = resp.Body.readLimit((64 << 10) + 1);
			if (!data || data.length > (64 << 10) || resp.StatusCode !== http.StatusOK) {
				throw new Error("cannot verify refreshed Antigravity identity; host login retained");
			}
			let parsed;
			try {
				parsed = JSON.parse(Buffer.from(data).toString("utf8"));
			} catch {
				throw new Error("cannot verify refreshed Antigravity identity; host login retained");
			}
			const identity = new antigravityIdentity(parsed || {});
			if (identity.Subject === "") {
				throw new Error("cannot verify refreshed Antigravity identity; host login retained");
			}
			return identity;
		} finally {
			resp.Body.Close();
		}
	} finally {
		clearTimeout(timer);
	}
}

/**
 * 将服务端确认的刷新后身份与宿主机原有可信登录元数据进行比对，确保未发生账号切换。
 * 优先按 `sub` 比对，其次按已验证邮箱比对，最后回退到用宿主机旧访问令牌实时查询基线 `sub`。
 * @param {import("./runner_login_antigravity.js").antigravityLogin} before - 宿主机刷新前的登录记录。
 * @param {string} access - 刷新后得到的新访问令牌。
 * @returns {void} 无返回值。
 * @throws {Error} 当身份查询失败或刷新后的账号与宿主机原账号不一致时抛出异常。
 */
function verifyAntigravityRefreshIdentity(before, access) {
	const identity = googleRunnerIdentity(access);
	// 将服务端确认的身份与宿主机可信元数据比对；沙箱内元数据即使邮箱一致也不能作为身份证明。
	const trusted = new antigravityIdentity({ Email: before.Email });
	const parts = before.IDToken.split(".");
	if (parts.length === 3) {
		try {
			const data = Buffer.from(parts[1], "base64url").toString("utf8");
			const claims = new antigravityIdentity(JSON.parse(data) || {});
			trusted.Subject = claims.Subject;
			if (trusted.Email === "") {
				trusted.Email = claims.Email;
			}
		} catch {
			// ID 令牌解析失败时忽略，继续使用已有可信字段或回退查询。
		}
	}
	if (trusted.Subject !== "") {
		if (identity.Subject !== trusted.Subject) {
			throw new Error("Antigravity account changed; host login retained");
		}
		return;
	}
	if (trusted.Email !== "") {
		if (!identity.Verified || identity.Email.trim().toLowerCase() !== trusted.Email.trim().toLowerCase()) {
			throw new Error("Antigravity account changed; host login retained");
		}
		return;
	}
	const baseline = googleRunnerIdentity(before.Token.Access);
	if (baseline.Subject !== identity.Subject) {
		throw new Error("Antigravity account changed; host login retained");
	}
}

/**
 * 基于宿主机原始凭证与刷新后凭证构造规范化回写内容：保留宿主机账号元数据与刷新令牌，仅更新访问令牌、过期时间与令牌类型。
 * 若访问令牌未变化则返回 `null`（不抛出错误），表示无需回写。
 * @param {Buffer|Uint8Array} original - 宿主机原始登录凭证字节内容。
 * @param {Buffer|Uint8Array} refreshed - 刷新后的登录凭证字节内容。
 * @returns {Buffer|null} 规范化后的凭证 JSON 字节；当访问令牌未变更时返回 `null`。
 * @throws {Error} 当刷新令牌变化、过期时间无效、令牌类型非法、身份不一致或原始 JSON 结构损坏时抛出异常。
 */
function canonicalAntigravityRefresh(original, refreshed) {
	const { parseAntigravityLogin } = require("./runner_login_antigravity.js");
	const before = parseAntigravityLogin(original);
	const after = parseAntigravityLogin(refreshed);
	if (before.Token.Refresh !== after.Token.Refresh) {
		throw new Error("Antigravity refresh token changed; host login retained");
	}
	if (before.Token.Access === after.Token.Access) {
		return null;
	}
	let expiry = null;
	try {
		const rawExpiry = after.Token.Expiry !== null ? JSON.parse(after.Token.Expiry.toString("utf8")) : null;
		if (typeof rawExpiry === "string") {
			expiry = new Date(rawExpiry);
		}
	} catch {
		expiry = null;
	}
	if (!expiry || Number.isNaN(expiry.getTime()) || expiry.getTime() <= Date.now()) {
		throw new Error("invalid Antigravity access token expiry; host login retained");
	}
	if (after.Token.Type !== null) {
		let tokenType;
		try {
			tokenType = JSON.parse(after.Token.Type.toString("utf8"));
		} catch {
			throw new Error("invalid Antigravity token type; host login retained");
		}
		if (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer") {
			throw new Error("invalid Antigravity token type; host login retained");
		}
	}
	verifyAntigravityRefreshIdentity(before, after.Token.Access);

	let host;
	let token;
	try {
		host = JSON.parse(Buffer.from(original).toString("utf8"));
		token = host && host.token;
		if (!host || typeof host !== "object" || !token || typeof token !== "object") {
			throw new Error("invalid Antigravity token");
		}
	} catch {
		throw new Error("invalid Antigravity token");
	}
	token.access_token = after.Token.Access;
	token.expiry = JSON.parse(after.Token.Expiry.toString("utf8"));
	if (after.Token.Type !== null) {
		token.token_type = "Bearer";
	}
	host.token = token;
	return Buffer.from(JSON.stringify(host), "utf8");
}

module.exports = {
	antigravityIdentityClient,
	antigravityIdentity,
	googleRunnerIdentity,
	verifyAntigravityRefreshIdentity,
	canonicalAntigravityRefresh,
};
