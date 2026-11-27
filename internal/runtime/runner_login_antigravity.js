"use strict";

/**
 * @fileoverview 对应 Go 源文件 `internal/runtime/runner_login_antigravity.go`。
 * 负责读取、校验并安全回写宿主机上的 Antigravity Runner 登录凭证：
 * 在 SSH、WSL、无 D-Bus 或容器环境下使用本地文件存储，其余环境使用操作系统钥匙串（Keyring / macOS Keychain）。
 * 语法差异说明：
 * 1. 单线程 JS 省去 Go 的 `sync.Mutex`（`antigravityKeyringMu`）。
 * 2. Go 的 `(值, error)` 与 `(值1, 值2, error)` 统一转为成功直接返回值或元组数组、失败抛出 `Error`。
 * 3. `json.RawMessage` 在本文件中以 JSON 文本 `Buffer` 或 `null` 表示，便于与原结构一一对应。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const keyring = require("github.com/zalando/go-keyring");

/** @type {string} Antigravity 文件存储模式下的令牌文件名。 */
const antigravityTokenFile = "antigravity-oauth-token";

/**
 * Antigravity 登录记录结构，对应 Go 的 `antigravityLogin`。
 */
class antigravityLogin {
	/**
	 * 构造 Antigravity 登录记录，所有字段严格按 Go 零值初始化。
	 * @param {object} [init={}] - 可选初始化对象（支持 Go 字段名或 JSON 键名）。
	 * @returns {antigravityLogin} 初始化后的登录记录实例。
	 */
	constructor(init = {}) {
		/** @type {string} 认证方式（对应 JSON 字段 `auth_method`）。 */
		this.AuthMethod = init.AuthMethod ?? init.auth_method ?? "";
		/** @type {string} ID 令牌中记录的邮箱（对应 JSON 字段 `id_token_email`）。 */
		this.Email = init.Email ?? init.id_token_email ?? "";
		/** @type {string} OIDC ID 令牌原文（对应 JSON 字段 `id_token`）。 */
		this.IDToken = init.IDToken ?? init.id_token ?? "";
		const tok = init.Token ?? init.token ?? {};
		/**
		 * OAuth 令牌字段集合（对应 JSON 字段 `token`）。
		 * @type {{ Access: string, Refresh: string, Type: Buffer|null, Expiry: Buffer|null }}
		 */
		this.Token = {
			Access: tok.Access ?? tok.access_token ?? "",
			Refresh: tok.Refresh ?? tok.refresh_token ?? "",
			Type: tok.Type ?? (tok.token_type !== undefined ? Buffer.from(JSON.stringify(tok.token_type), "utf8") : null),
			Expiry: tok.Expiry ?? (tok.expiry !== undefined ? Buffer.from(JSON.stringify(tok.expiry), "utf8") : null),
		};
	}
}

/**
 * 解析并校验 Antigravity 登录凭证字节流，要求大小不超过 1 MiB、JSON 合法且包含刷新令牌。
 * 在读取宿主机凭证以及校验刷新后凭证时调用。
 * @param {Buffer|Uint8Array|string} data - 原始登录凭证字节内容。
 * @returns {antigravityLogin} 解析后的 Antigravity 登录记录。
 * @throws {Error} 当数据超长、JSON 无效或缺少 `refresh_token` 时抛出异常。
 */
function parseAntigravityLogin(data) {
	const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
	let parsed;
	try {
		if (buf.length > (1 << 20)) {
			throw new Error("invalid Antigravity login");
		}
		parsed = JSON.parse(buf.toString("utf8"));
	} catch {
		throw new Error("invalid Antigravity login");
	}
	const login = new antigravityLogin(parsed || {});
	if (login.Token.Refresh === "") {
		throw new Error("invalid Antigravity login");
	}
	return login;
}

/**
 * 判断刷新前后的两份 Antigravity 登录凭证是否属于同一账号。
 * 在将沙箱内刷新后的令牌回写到宿主机前调用，防止跨账号覆盖凭证。
 * @param {Buffer|Uint8Array} before - 刷新前的原始登录凭证字节内容。
 * @param {Buffer|Uint8Array} after - 刷新后的登录凭证字节内容。
 * @returns {boolean} 若认证方式、刷新令牌一致且账号邮箱匹配（或无邮箱时刷新令牌未变）则返回 `true`，否则返回 `false`。
 */
function sameAntigravityLogin(before, after) {
	let a;
	try {
		a = parseAntigravityLogin(before);
	} catch {
		return false;
	}
	let b;
	try {
		b = parseAntigravityLogin(after);
	} catch {
		return false;
	}
	if (a.AuthMethod !== b.AuthMethod || a.Token.Refresh !== b.Token.Refresh) {
		return false;
	}
	/**
	 * 从登录记录中提取规范化（去首尾空白并转小写）的邮箱地址；若顶层缺失则尝试解析 JWT ID 令牌载荷。
	 * @param {antigravityLogin} login - 已解析的登录记录。
	 * @returns {string} 规范化后的邮箱字符串，提取失败时返回空字符串。
	 */
	const email = (login) => {
		if (login.Email !== "") {
			return login.Email.trim().toLowerCase();
		}
		const parts = login.IDToken.split(".");
		if (parts.length !== 3) {
			return "";
		}
		try {
			const payload = Buffer.from(parts[1], "base64url").toString("utf8");
			const claims = JSON.parse(payload);
			return (claims.email || "").trim().toLowerCase();
		} catch {
			return "";
		}
	};
	const aEmail = email(a);
	const bEmail = email(b);
	if (aEmail !== "" && bEmail !== "") {
		return aEmail === bEmail;
	}
	// 不含邮箱的旧记录允许刷新访问令牌，但不得通过替换刷新令牌来变更账号身份。
	return a.Token.Refresh === b.Token.Refresh;
}

/**
 * 判断当前运行环境是否应使用文件存储而非系统钥匙串保存 Antigravity 登录凭证。
 * 在 SSH、WSL、无 D-Bus 会话总线或容器环境下的 Linux 主机中返回 `true`。
 * @returns {boolean} 应使用文件存储时返回 `true`，使用系统钥匙串时返回 `false`。
 */
function antigravityUsesFileStorage() {
	for (const key of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "WSL_DISTRO_NAME", "WSL_INTEROP"]) {
		if ((process.env[key] || "") !== "") {
			return true;
		}
	}
	if (process.platform === "linux") {
		if ((process.env.DBUS_SESSION_BUS_ADDRESS || "") === "") {
			return true;
		}
		for (const markerPath of ["/.dockerenv", "/run/.containerenv"]) {
			try {
				fs.statSync(markerPath);
				return true;
			} catch {
				// 文件不存在则继续检查下一项。
			}
		}
	}
	return false;
}

/**
 * 读取宿主机上的 Antigravity 登录凭证，并返回用于安全回写刷新后凭证的回调函数。
 * 在准备对话或任务 Runner 登录态时由 `conversation_runner_login.js` 调用。
 * @returns {[Buffer, (refreshed: Buffer) => void]} 返回二元组 `[original, keepFn]`：分别为原始凭证字节和回写回调函数。
 * @throws {Error} 当凭证读取失败或格式无效时抛出异常。
 */
function readAntigravityRunnerLogin() {
	if (antigravityUsesFileStorage()) {
		const home = os.homedir();
		const dir = path.join(home, ".gemini", "antigravity-cli");
		const { readRunnerLoginFile, replaceRunnerLoginFile } = require("./conversation_runner_login.js");
		const { canonicalAntigravityRefresh } = require("./runner_login_antigravity_identity.js");
		const original = readRunnerLoginFile(dir, antigravityTokenFile);
		parseAntigravityLogin(original);
		/**
		 * 校验并将刷新后的 Antigravity 凭证原子回写到宿主机文件。
		 * @param {Buffer} refreshed - 刷新后的凭证字节内容。
		 * @returns {void} 无返回值。
		 * @throws {Error} 当刷新后凭证属于不同账号、身份校验失败或回写失败时抛出异常。
		 */
		const keep = (refreshed) => {
			if (Buffer.compare(original, refreshed) === 0) {
				return;
			}
			if (!sameAntigravityLogin(original, refreshed)) {
				throw new Error("refreshed Antigravity login belongs to a different account");
			}
			try {
				const current = readRunnerLoginFile(dir, antigravityTokenFile);
				if (Buffer.compare(current, original) !== 0) {
					return;
				}
			} catch {
				return;
			}
			const canonical = canonicalAntigravityRefresh(original, refreshed);
			if (canonical === null) {
				return;
			}
			replaceRunnerLoginFile(dir, antigravityTokenFile, original, canonical);
		};
		return [original, keep];
	}
	return antigravityKeyringLogin(readAntigravityKeyring, writeAntigravityKeyring);
}

/**
 * 基于可注入的读写函数构造 Antigravity 钥匙串登录凭证读取与回写逻辑。
 * 通过注入读写函数使测试与真实操作系统钥匙串隔离。
 * @param {() => string} read - 从钥匙串读取凭证字符串的函数，失败时抛出异常。
 * @param {(value: string) => void} write - 向钥匙串写入凭证字符串的函数，失败时抛出异常。
 * @returns {[Buffer, (refreshed: Buffer) => void]} 返回二元组 `[original, keepFn]`：分别为原始凭证字节和回写回调函数。
 * @throws {Error} 当读取失败或凭证格式无效时抛出异常。
 */
function antigravityKeyringLogin(read, write) {
	let stored;
	try {
		stored = read();
	} catch {
		throw new Error("cannot read Antigravity system credentials");
	}
	const original = Buffer.from(stored, "utf8");
	parseAntigravityLogin(original);
	const { canonicalAntigravityRefresh } = require("./runner_login_antigravity_identity.js");
	/**
	 * 校验并将刷新后的 Antigravity 凭证写回系统钥匙串；若宿主机凭证已变化则静默跳过。
	 * @param {Buffer} refreshed - 刷新后的凭证字节内容。
	 * @returns {void} 无返回值。
	 * @throws {Error} 当刷新后凭证属于不同账号、身份校验失败或写入钥匙串失败时抛出异常。
	 */
	const keep = (refreshed) => {
		if (Buffer.compare(original, refreshed) === 0) {
			return;
		}
		if (!sameAntigravityLogin(original, refreshed)) {
			throw new Error("refreshed Antigravity login belongs to a different account");
		}
		let current;
		try {
			current = read();
		} catch {
			return;
		}
		if (current !== stored) {
			return;
		}
		const canonical = canonicalAntigravityRefresh(original, refreshed);
		if (canonical === null) {
			return;
		}
		try {
			current = read();
		} catch {
			return;
		}
		if (current !== stored) {
			return;
		}
		try {
			write(canonical.toString("utf8"));
		} catch {
			throw new Error("cannot save refreshed Antigravity system credentials");
		}
	};
	return [original, keep];
}

/**
 * 从操作系统钥匙串读取 Antigravity 登录凭证。
 * 在非 macOS 平台调用 `go-keyring`；在 macOS 上通过 `/usr/bin/security` 带 5 秒超时读取并兼容 `go-keyring` 编码前缀。
 * @returns {string} 解码后的登录凭证 JSON 字符串。
 * @throws {Error} 当钥匙串不可访问、读取超时或解码失败时抛出异常。
 */
function readAntigravityKeyring() {
	if (process.platform !== "darwin") {
		return keyring.Get("gemini", "antigravity");
	}
	// 匹配 agy 的 go-keyring 编码方式，同时为锁定的钥匙串弹窗设置 5 秒超时上限。
	let data;
	try {
		data = execFileSync(
			"/usr/bin/security",
			["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"],
			{ timeout: 5000 }
		);
	} catch {
		throw new Error("cannot read Antigravity keychain item");
	}
	const value = data.toString("utf8").trim();
	if (value.startsWith("go-keyring-base64:")) {
		const encoded = value.slice("go-keyring-base64:".length);
		return Buffer.from(encoded, "base64").toString("utf8");
	}
	if (value.startsWith("go-keyring-encoded:")) {
		const encoded = value.slice("go-keyring-encoded:".length);
		return Buffer.from(encoded, "hex").toString("utf8");
	}
	return value;
}

/**
 * 将更新后的 Antigravity 登录凭证写入操作系统钥匙串。
 * 在 macOS 上通过 `/usr/bin/security -i` 的标准输入原地更新条目，以保留既有 ACL 且避免密钥出现在命令行参数中。
 * @param {string} value - 待保存的登录凭证 JSON 字符串。
 * @returns {void} 无返回值。
 * @throws {Error} 当数据超过 macOS security 交互命令长度限制或写入失败时抛出异常。
 */
function writeAntigravityKeyring(value) {
	if (process.platform !== "darwin") {
		keyring.Set("gemini", "antigravity", value);
		return;
	}
	const encoded = "go-keyring-base64:" + Buffer.from(value, "utf8").toString("base64");
	const command = "add-generic-password -U -s gemini -a antigravity -w " + encoded + "\n";
	if (command.length > 4000) {
		throw new Error("Antigravity keychain item is too large");
	}
	// 原地更新可保留已有 ACL；密钥仅通过标准输入传入，不出现在命令行参数或诊断日志中。
	try {
		execFileSync("/usr/bin/security", ["-i"], {
			input: command,
			timeout: 5000,
		});
	} catch {
		throw new Error("cannot update Antigravity keychain item");
	}
}

module.exports = {
	antigravityTokenFile,
	antigravityLogin,
	parseAntigravityLogin,
	sameAntigravityLogin,
	antigravityUsesFileStorage,
	readAntigravityRunnerLogin,
	antigravityKeyringLogin,
	readAntigravityKeyring,
	writeAntigravityKeyring,
};
