"use strict";

/**
 * @fileoverview 对应 Go 源文件 `internal/runtime/runner_login_lease.go`。
 * 负责为单次任务创建、绑定与关闭 Runner 登录态租约（`runnerLoginLease`）：
 * 为 Codex 暴露宿主机本地 HTTP 续期代理端点，为 Claude Code 提供受管环境变量与按需续期方法，确保真实刷新令牌永不暴露给沙箱。
 * 语法差异说明：
 * 1. Go 的 `sync.Map`（`runnerLoginLeases`）对应 JS 的 `Map`；普通 `map[string]V` 对应普通对象 `{}`。
 * 2. 单线程 JS 省去 `sync.Mutex`，`atomic.Bool` 直接使用布尔值 `closed`。
 * 3. `net.Listen` 与 `http.Server` 保留 Go 原调用形状以便逐行对照阅读。
 */

const crypto = require("crypto");
const path = require("path");
const net = require("net");
const http = require("net/http");

/** @type {string} 在命令环境变量中传递租约 ID 的内部键名（绑定后会从环境中移除）。 */
const runnerLoginLeaseEnv = "AGENTFLOW_RUNNER_LOGIN_TOKEN";

/** @type {Map<string, runnerLoginLease>} 全局活跃登录租约注册表（对应 Go 的 `sync.Map`）。 */
const runnerLoginLeases = new Map();

/**
 * 单次任务对应的 Runner 登录态租约，对应 Go 的 `runnerLoginLease`。
 */
class runnerLoginLease {
	/**
	 * 构造 Runner 登录租约实例，所有字段严格按 Go 零值初始化。
	 * @param {object} [init={}] - 可选初始化字段。
	 * @returns {runnerLoginLease} 初始化后的租约实例。
	 */
	constructor(init = {}) {
		/** @type {string} 本次租约的随机唯一标识（同时作为初始 Codex 一次性刷新句柄）。 */
		this.id = init.id ?? "";
		/** @type {import("./runner_login_manager.js").runnerLoginManager|null} 负责宿主机凭证刷新与持久化的管理器。 */
		this.manager = init.manager ?? null;
		/** @type {import("./runner_login_manager.js").runnerLoginSource|null} 宿主机登录凭证来源描述。 */
		this.source = init.source ?? null;
		/** @type {import("./runner_login_manager.js").runnerLoginSnapshot|null} 当前租约持有的最新凭证快照。 */
		this.snapshot = init.snapshot ?? null;
		/** @type {Record<string, import("./runner_login_manager.js").runnerLoginSnapshot>} 有效刷新句柄到对应旧快照的映射。 */
		this.requests = init.requests ?? {};
		/** @type {Record<string, Buffer>} 已完成刷新句柄对应的幂等响应缓存。 */
		this.replies = init.replies ?? {};
		/** @type {object|null} Codex 模式下运行在宿主机的 HTTP 续期代理服务器。 */
		this.server = init.server ?? null;
		/** @type {string} Codex 续期代理完整 URL。 */
		this.endpoint = init.endpoint ?? "";
		/** @type {boolean} 租约是否已关闭（对应 Go 的 `atomic.Bool`）。 */
		this.closed = init.closed ?? false;
		/** @type {string[]} 需防止沙箱直接访问的宿主机敏感路径列表。 */
		this.protected = init.protected ?? [];
	}

	/**
	 * 幂等关闭租约：从全局注册表注销，并在存在 Codex 续期 HTTP 服务时将其关闭。
	 * 在任务结束或清理阶段调用。
	 * @returns {void} 无返回值。
	 */
	close() {
		if (this.closed) {
			return;
		}
		this.closed = true;
		runnerLoginLeases.delete(this.id);
		if (this.server !== null) {
			try {
				this.server.Close();
			} catch {
				// 忽略关闭服务器时的错误。
			}
		}
	}

	/**
	 * 生成应注入子进程的登录租约相关环境变量映射。
	 * Codex 模式注入续期代理地址覆盖；Claude Code 模式注入短期访问令牌并开启宿主续期标志。
	 * @returns {Record<string, string>} 环境变量键值对对象。
	 */
	environment() {
		const env = { [runnerLoginLeaseEnv]: this.id };
		if (this.source.provider === "codex") {
			env.CODEX_REFRESH_TOKEN_URL_OVERRIDE = this.endpoint;
		} else {
			env.CLAUDE_CODE_OAUTH_TOKEN = this.snapshot.access;
			env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN = "";
			env.CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH = "1";
			env.CLAUDE_CODE_ENTRYPOINT = "local-agent";
			env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = "1";
		}
		return env;
	}

	/**
	 * 构造可安全写入沙箱的脱敏凭证文件内容（不含真实刷新令牌）。
	 * Codex 使用一次性随机句柄替代真实刷新令牌；Claude Code 直接删除 `refreshToken` 字段。
	 * @returns {Buffer} 序列化后的脱敏凭证 JSON 字节内容。
	 * @throws {Error} 当原始快照 JSON 结构不合法时抛出异常。
	 */
	credential() {
		if (this.source.provider === "codex") {
			return codexLeaseCredential(this.snapshot, this.id);
		}
		let doc;
		try {
			doc = JSON.parse(Buffer.from(this.snapshot.raw).toString("utf8"));
		} catch {
			throw new Error("invalid Claude login");
		}
		if (!doc || typeof doc !== "object") {
			throw new Error("invalid Claude login");
		}
		const oauth = doc.claudeAiOauth;
		if (!oauth || typeof oauth !== "object") {
			throw new Error("invalid Claude OAuth login");
		}
		const sanitized = { ...oauth };
		delete sanitized.refreshToken;
		return Buffer.from(JSON.stringify({ claudeAiOauth: sanitized }), "utf8");
	}

	/**
	 * 为受管的 Claude Code 会话向宿主机管理器申请刷新访问令牌，并更新租约内快照。
	 * 由 `claudeLoginBridge.filter` 在收到 `oauth_token_refresh` 请求时调用。
	 * @param {AbortSignal} ctx - 控制本次续期超时的中止信号。
	 * @returns {string} 刷新后的新访问令牌。
	 * @throws {Error} 当租约已关闭或宿主机续期失败时抛出异常。
	 */
	renewClaude(ctx) {
		if (this.closed) {
			throw new Error("Runner login lease ended");
		}
		const updated = this.manager.renew(ctx, this.source, this.snapshot);
		this.snapshot = updated;
		return updated.access;
	}

	/**
	 * 处理 Codex 沙箱发来的 HTTP 令牌刷新代理请求。
	 * 校验一次性刷新句柄、支持重试幂等缓存并轮换新句柄，确保错误响应不泄露任何敏感信息。
	 * @param {object} w - HTTP 响应写入对象（对应 `http.ResponseWriter`）。
	 * @param {object} r - HTTP 请求对象（对应 `*http.Request`）。
	 * @returns {void} 无返回值。
	 */
	serveRefresh(w, r) {
		w.Header().Set("Cache-Control", "no-store");
		w.Header().Set("Content-Type", "application/json");
		if (r.Method !== http.MethodPost || r.URL.Path !== "/runner-login/" + this.id + "/refresh" || this.closed) {
			http.NotFound(w, r);
			return;
		}
		let raw;
		let request;
		try {
			raw = r.Body.readLimit((16 << 10) + 1);
			if (!raw || raw.length > (16 << 10)) {
				throw new Error("request too large");
			}
			request = JSON.parse(Buffer.from(raw).toString("utf8"));
		} catch {
			w.WriteHeader(http.StatusBadRequest);
			w.Write('{"error":"invalid_request"}');
			return;
		}
		if (!request || request.grant_type !== "refresh_token") {
			w.WriteHeader(http.StatusBadRequest);
			w.Write('{"error":"invalid_request"}');
			return;
		}
		if (this.closed) {
			http.NotFound(w, r);
			return;
		}
		const reqNonce = request.refresh_token || "";
		const cached = this.replies[reqNonce];
		if (cached !== undefined) {
			// 重试丢失的响应时直接返回缓存结果，不重复向签发方发起交换。
			w.Write(cached);
			return;
		}
		if (!Object.prototype.hasOwnProperty.call(this.requests, reqNonce)) {
			w.WriteHeader(http.StatusBadRequest);
			w.Write('{"error":"invalid_grant"}');
			return;
		}
		const stale = this.requests[reqNonce];
		let updated;
		try {
			updated = this.manager.renew(r.Context(), this.source, stale);
		} catch {
			// 不回显签发方响应体、令牌材料或私有文件系统路径。
			w.WriteHeader(http.StatusServiceUnavailable);
			w.Write('{"error":"temporarily_unavailable"}');
			return;
		}
		let nonce;
		try {
			nonce = runnerLoginNonce();
		} catch {
			w.WriteHeader(http.StatusServiceUnavailable);
			return;
		}
		let idToken = "";
		try {
			const doc = JSON.parse(Buffer.from(updated.raw).toString("utf8"));
			idToken = (doc && doc.tokens && doc.tokens.id_token) || "";
		} catch {
			// 忽略解析异常，保留空字符串。
		}
		const reply = Buffer.from(
			JSON.stringify({ access_token: updated.access, id_token: idToken, refresh_token: nonce }),
			"utf8"
		);
		// 限制单次任务的重放历史大小：保留最近两代覆盖传输重试，过期的历史句柄不能再次发起刷新。
		if (Object.keys(this.requests).length >= 4) {
			this.requests = {};
			this.replies = {};
		}
		this.requests[nonce] = updated;
		this.replies[reqNonce] = reply;
		this.snapshot = updated;
		w.Write(reply);
	}
}

/**
 * 生成 32 字节密码学安全的 URL-Safe Base64 随机令牌。
 * 用于生成租约 ID 与 Codex 一次性刷新句柄。
 * @returns {string} 编码后的随机字符串。
 * @throws {Error} 当系统随机源不可用时抛出异常。
 */
function runnerLoginNonce() {
	return crypto.randomBytes(32).toString("base64url");
}

/**
 * 创建新的 Runner 登录态租约并注册到全局活跃表。
 * 若为临近过期（不足 2 分钟）的 Claude Code 令牌会先主动续期；若为 Codex 则启动本地 HTTP 续期代理服务器。
 * @param {AbortSignal} ctx - 生命周期中止信号。
 * @param {import("./runner_login_manager.js").runnerLoginManager} manager - 宿主机登录管理器。
 * @param {import("./runner_login_manager.js").runnerLoginSource} source - 宿主机凭证来源。
 * @param {boolean} docker - 是否运行在 Docker 沙箱中（决定 Codex 代理监听地址与宿主机访问地址）。
 * @returns {runnerLoginLease} 创建并注册完成的租约实例。
 * @throws {Error} 当读取/续期凭证、获取状态路径或监听代理端口失败时抛出异常。
 */
function newRunnerLoginLease(ctx, manager, source, docker) {
	let snapshot = manager.current(ctx, source);
	if (source.provider === "claude-code" && snapshot.expiry !== null && snapshot.expiry.getTime() - Date.now() < 2 * 60 * 1000) {
		snapshot = manager.renew(ctx, source, snapshot);
	}
	const id = runnerLoginNonce();
	const lease = new runnerLoginLease({
		id,
		manager,
		source,
		snapshot,
		requests: { [id]: snapshot },
		replies: {},
	});
	const [, statePath] = manager.entry(source);
	lease.protected = [source.path, path.dirname(statePath)];
	if (source.origin !== "" && source.origin !== source.path) {
		lease.protected.push(source.origin);
	}
	if (source.provider === "codex") {
		let address = "127.0.0.1:0";
		let host = "127.0.0.1";
		if (docker) {
			const { conversationDockerAccess } = require("./conversation_network.js");
			address = "0.0.0.0:0";
			[host] = conversationDockerAccess(ctx);
		}
		const listener = net.Listen("tcp4", address);
		const port = String(listener.Addr().Port);
		lease.endpoint = "http://" + net.JoinHostPort(host, port) + "/runner-login/" + id + "/refresh";
		lease.server = new http.Server({
			ReadHeaderTimeout: 5000,
			ReadTimeout: 10000,
			WriteTimeout: 40000,
			Handler: http.HandlerFunc((w, r) => lease.serveRefresh(w, r)),
		});
		// 对应 Go 的 `go lease.server.Serve(listener)`，以异步微任务启动后台监听。
		Promise.resolve().then(() => lease.server.Serve(listener));
	}
	runnerLoginLeases.set(id, lease);
	return lease;
}

/**
 * 根据宿主机 Codex 凭证快照与一次性随机句柄，构造可安全放入沙箱的 Codex 凭证 JSON。
 * @param {import("./runner_login_manager.js").runnerLoginSnapshot} snapshot - 宿主机 Codex 登录快照。
 * @param {string} nonce - 替代真实刷新令牌的一次性句柄。
 * @returns {Buffer} 脱敏后的 Codex 凭证 JSON 字节。
 * @throws {Error} 当快照原始 JSON 无法解析时抛出异常。
 */
function codexLeaseCredential(snapshot, nonce) {
	let host;
	try {
		host = JSON.parse(Buffer.from(snapshot.raw).toString("utf8"));
	} catch {
		throw new Error("invalid Codex login");
	}
	const tokens = (host && host.tokens) || {};
	const doc = {
		auth_mode: "chatgpt",
		tokens: {
			access_token: snapshot.access,
			refresh_token: nonce,
			id_token: tokens.id_token || "",
			account_id: tokens.account_id || "",
		},
	};
	if (host && host.last_refresh !== undefined) {
		doc.last_refresh = host.last_refresh;
	}
	return Buffer.from(JSON.stringify(doc), "utf8");
}

/**
 * 根据命令环境变量中的租约令牌将活跃的 `runnerLoginLease` 绑定到命令规格。
 * 对于非流式输入的 Claude Code 命令，会自动提取末尾位置参数作为首轮提示并改写为 `--input-format stream-json` 以接入续期控制通道。
 * @param {object} command - 待绑定的命令规格对象（对应 `CommandSpec`）。
 * @returns {object} 绑定并按需改写后的命令规格对象。
 */
function bindRunnerLoginLease(command) {
	const id = (command.environment && command.environment[runnerLoginLeaseEnv]) || "";
	if (command.environment) {
		delete command.environment[runnerLoginLeaseEnv];
	}
	if (id === "") {
		return command;
	}
	const lease = runnerLoginLeases.get(id);
	if (!lease) {
		return command;
	}
	if (lease.source.provider !== command.Provider || lease.closed) {
		return command;
	}
	command.runnerLogin = lease;
	if (command.Provider !== "claude-code") {
		return command;
	}
	if (valueAfter(command.Argv, "--input-format") === "stream-json") {
		return command;
	}
	command.Argv = [...command.Argv];
	// 提供商调用契约将打印模式提示词放在参数末尾；已是交互式会话的命令保留调用方自管的初始化与输入。
	if (command.Argv.length > 1 && !command.Argv[command.Argv.length - 1].startsWith("-")) {
		command.runnerLoginPrompt = command.Argv[command.Argv.length - 1];
		command.Argv = command.Argv.slice(0, command.Argv.length - 1);
	}
	const { insertBeforeFlag } = require("./agent_cli.js");
	const { dropArgWithValue } = require("./runner.js");
	command.Argv = insertBeforeFlag(dropArgWithValue(command.Argv, "--input-format"), "--", "--input-format", "stream-json");
	command.runnerLoginInitialize = true;
	return command;
}

/**
 * 在命令行参数数组中查找指定标志 `key` 紧随其后的值（同时支持 `--key val` 与 `--key=val` 形式）。
 * @param {string[]} argv - 命令行参数数组。
 * @param {string} key - 目标命令行标志名称（如 `"--input-format"`）。
 * @returns {string} 找到的参数值；未找到时返回空字符串。
 */
function valueAfter(argv, key) {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === key && i + 1 < argv.length) {
			return argv[i + 1];
		}
		if (arg.startsWith(key + "=")) {
			return arg.slice((key + "=").length);
		}
	}
	return "";
}

module.exports = {
	runnerLoginLeaseEnv,
	runnerLoginLeases,
	runnerLoginLease,
	runnerLoginNonce,
	newRunnerLoginLease,
	codexLeaseCredential,
	bindRunnerLoginLease,
	valueAfter,
};
