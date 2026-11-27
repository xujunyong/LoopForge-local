"use strict";

/**
 * @fileoverview 对应 Go 源文件 `internal/runtime/runner_login_manager.go`。
 * 负责宿主机 Runner OAuth 登录凭证（Codex 与 Claude Code）的统一读取、跨进程加锁、崩溃恢复日志（pending/receipt）、
 * OAuth 令牌刷新以及原子回写宿主机凭证文件，防止并发刷新丢令牌或跨账号覆盖。
 * 语法差异说明：
 * 1. 单线程 JS 省去 `sync.Mutex`（`runnerLoginManager.mu`），普通 `map[string]V` 译为普通对象 `{}`。
 * 2. 文件级跨进程锁 `syscall.Flock` 与 `net/http` 客户端保留 Go 原始调用形状以便对照阅读。
 * 3. Go 的 `(值, error)` 统一转为成功返回值（多值返回数组）、失败抛出 `Error`。
 */

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("net/http");
const syscall = require("syscall");

/**
 * 宿主机登录凭证来源描述，对应 Go 的 `runnerLoginSource`。
 * 来源由 Runner 宿主机拥有，沙箱内的凭证文件绝不能作为来源。
 */
class runnerLoginSource {
	/**
	 * 构造宿主机登录凭证来源对象，字段按 Go 零值初始化。
	 * @param {object} [init={}] - 可选初始化字段。
	 * @returns {runnerLoginSource} 初始化后的来源对象。
	 */
	constructor(init = {}) {
		/** @type {string} 提供商标识（`"codex"` 或 `"claude-code"`）。 */
		this.provider = init.provider ?? "";
		/** @type {string} 解析符号链接后的规范凭证文件路径。 */
		this.path = init.path ?? "";
		/** @type {string} 原始（未解析符号链接前的）凭证文件路径。 */
		this.origin = init.origin ?? "";
		/** @type {((raw: Buffer) => string)|null} 根据凭证原文提取可信账号锚点标识的函数。 */
		this.identity = init.identity ?? null;
	}

	/**
	 * 读取并解析当前宿主机来源的 OAuth 登录凭证快照。
	 * 若原始路径的符号链接目标已变化，则拒绝读取并要求重启任务。
	 * @returns {runnerLoginSnapshot} 解析完成的登录快照（包含可信账号身份锚点）。
	 * @throws {Error} 当符号链接变更、文件读取失败或凭证格式非法时抛出异常。
	 */
	read() {
		if (this.origin !== "") {
			const resolved = fs.realpathSync(this.origin);
			if (resolved !== this.path) {
				throw new Error("Runner login source changed; restart this task");
			}
		}
		const { readRunnerLoginFile } = require("./conversation_runner_login.js");
		const raw = readRunnerLoginFile(path.dirname(this.path), path.basename(this.path));
		const snapshot = parseRunnerOAuth(this.provider, raw);
		if (this.identity !== null) {
			snapshot.identity = this.identity(raw);
		}
		return snapshot;
	}
}

/**
 * 宿主机 OAuth 登录凭证快照，对应 Go 的 `runnerLoginSnapshot`。
 */
class runnerLoginSnapshot {
	/**
	 * 构造登录凭证快照，字段按 Go 零值初始化。
	 * @param {object} [init={}] - 可选初始化字段。
	 * @returns {runnerLoginSnapshot} 初始化后的快照对象。
	 */
	constructor(init = {}) {
		/** @type {Buffer|null} 凭证文件原始字节副本。 */
		this.raw = init.raw ?? null;
		/** @type {string} 可信账号身份锚点。 */
		this.identity = init.identity ?? "";
		/** @type {string} 当前 OAuth 访问令牌。 */
		this.access = init.access ?? "";
		/** @type {string} 当前 OAuth 刷新令牌。 */
		this.refresh = init.refresh ?? "";
		/** @type {Date|null} 访问令牌过期时间（未知时为 `null`）。 */
		this.expiry = init.expiry ?? null;
	}
}

/**
 * 单个凭证来源对应的内存状态条目，对应 Go 的 `runnerLoginEntry`。
 */
class runnerLoginEntry {
	/**
	 * 构造登录状态条目，字段按 Go 零值初始化。
	 * @param {object} [init={}] - 可选初始化字段。
	 * @returns {runnerLoginEntry} 初始化后的条目对象。
	 */
	constructor(init = {}) {
		/** @type {boolean} 进程内串行互斥门控状态（对应 Go 的容量为 1 的 `gate chan struct{}`）。 */
		this.gate = init.gate ?? false;
		/** @type {string} 最近一次经由本管理器规范化写入的凭证摘要。 */
		this.managedDigest = init.managedDigest ?? "";
	}
}

/**
 * 刷新前/刷新后写入磁盘的崩溃恢复日志结构，对应 Go 的 `runnerLoginPending`。
 */
class runnerLoginPending {
	/**
	 * 构造待恢复日志对象，字段按 Go 零值初始化。
	 * @param {object} [init={}] - 可选初始化字段（支持 Go 字段名或 JSON 键名）。
	 * @returns {runnerLoginPending} 初始化后的日志对象。
	 */
	constructor(init = {}) {
		/** @type {string} 刷新前宿主机凭证的 SHA-256 摘要（对应 JSON 字段 `expected`）。 */
		this.Expected = init.Expected ?? init.expected ?? "";
		/** @type {string} 刷新前账号身份锚点（对应 JSON 字段 `identity`）。 */
		this.Identity = init.Identity ?? init.identity ?? "";
		/** @type {Buffer|null} 已收到但尚未确认落盘的刷新后凭证原文（对应 JSON 字段 `login`）。 */
		this.Login = init.Login ?? (init.login !== undefined && init.login !== null ? Buffer.from(JSON.stringify(init.login), "utf8") : null);
	}
}

/**
 * 宿主机凭证成功落盘后保存的轻量回执结构，对应 Go 的 `runnerLoginReceipt`。
 */
class runnerLoginReceipt {
	/**
	 * 构造刷新回执对象，字段按 Go 零值初始化。
	 * @param {object} [init={}] - 可选初始化字段（支持 Go 字段名或 JSON 键名）。
	 * @returns {runnerLoginReceipt} 初始化后的回执对象。
	 */
	constructor(init = {}) {
		/** @type {string} 已落盘凭证的 SHA-256 摘要（对应 JSON 字段 `digest`）。 */
		this.Digest = init.Digest ?? init.digest ?? "";
		/** @type {string} 对应账号身份锚点（对应 JSON 字段 `identity`）。 */
		this.Identity = init.Identity ?? init.identity ?? "";
	}
}

/**
 * 表示签发方明确拒绝了本次 OAuth 刷新请求（如 HTTP 4xx 非 408），可安全删除 pending 日志的错误类型。
 * 对应 Go 的 `runnerRefreshRejected`。
 */
class runnerRefreshRejected extends Error {
	/**
	 * 包装底层拒绝错误。
	 * @param {Error} err - 底层错误对象。
	 * @returns {runnerRefreshRejected} 错误实例。
	 */
	constructor(err) {
		super(err ? err.message : "");
		this.name = "runnerRefreshRejected";
		/** @type {Error|null} 被包装的原始错误对象。 */
		this.cause = err ?? null;
	}
}

/**
 * 宿主机 Runner 登录态管理器，对应 Go 的 `runnerLoginManager`。
 * 负责协调多任务与跨进程的 OAuth 刷新串行化、崩溃恢复以及宿主机文件更新。
 */
class runnerLoginManager {
	/**
	 * 构造登录态管理器实例，字段按 Go 零值初始化。
	 * @param {object} [init={}] - 可选初始化字段。
	 * @returns {runnerLoginManager} 初始化后的管理器实例。
	 */
	constructor(init = {}) {
		/** @type {string} 自定义认证状态目录（为空时按环境变量或系统缓存目录解析）。 */
		this.stateDir = init.stateDir ?? "";
		/** @type {object|null} 可注入的 HTTP 客户端（对应 `*http.Client`）。 */
		this.client = init.client ?? null;
		/** @type {((ctx: AbortSignal, provider: string, original: Buffer) => Buffer)|null} 可注入的自定义刷新函数（用于测试）。 */
		this.refresh = init.refresh ?? null;
		/** @type {Record<string, runnerLoginEntry>} 按来源摘要索引的内存条目表。 */
		this.entries = init.entries ?? {};
	}

	/**
	 * 确保认证状态私有目录存在且权限为 `0700`，并返回指定凭证来源对应的内存条目与状态文件路径前缀。
	 * @param {runnerLoginSource} source - 宿主机凭证来源。
	 * @returns {[runnerLoginEntry, string]} 返回二元组 `[entry, statePathPrefix]`。
	 * @throws {Error} 当目录创建、属性校验或权限设置失败时抛出异常。
	 */
	entry(source) {
		let root = this.stateDir;
		if (root === "") {
			root = (process.env.AGENTFLOW_RUNNER_AUTH_DIR || "").trim();
			if (root === "") {
				const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
				root = path.join(cache, "LoopForge", "runner-auth");
			}
		}
		fs.mkdirSync(root, { recursive: true, mode: 0o700 });
		let info;
		try {
			info = fs.lstatSync(root);
		} catch {
			throw new Error("Runner auth state must be a private directory");
		}
		if (!info.isDirectory()) {
			throw new Error("Runner auth state must be a private directory");
		}
		fs.chmodSync(root, 0o700);
		if (this.entries === null) {
			this.entries = {};
		}
		const key = loginDigest(Buffer.from(source.provider + "\x00" + source.path, "utf8"));
		let e = this.entries[key];
		if (!e) {
			e = new runnerLoginEntry();
			this.entries[key] = e;
		}
		return [e, path.join(root, key)];
	}

	/**
	 * 在进程内门控与跨进程文件排他锁（`flock`）保护下执行回调函数。
	 * 用于保证同一凭证来源的恢复与刷新严格串行执行。
	 * @param {AbortSignal} ctx - 中止信号。
	 * @param {runnerLoginSource} source - 宿主机凭证来源。
	 * @param {(e: runnerLoginEntry, pendingPath: string) => runnerLoginSnapshot} fn - 持锁执行的业务逻辑回调。
	 * @returns {runnerLoginSnapshot} 回调函数返回的登录快照。
	 * @throws {Error} 当上下文中止、锁文件打开/加锁失败或回调抛出异常时抛出异常。
	 */
	locked(ctx, source, fn) {
		const [e, statePath] = this.entry(source);
		if (ctx && ctx.aborted) {
			throw ctx.reason || new Error("context canceled");
		}
		e.gate = true;
		try {
			const fd = fs.openSync(statePath + ".lock", fs.constants.O_CREAT | fs.constants.O_RDWR, 0o600);
			try {
				while (true) {
					try {
						syscall.Flock(fd, syscall.LOCK_EX | syscall.LOCK_NB);
						break;
					} catch (err) {
						if (err !== syscall.EWOULDBLOCK && err !== syscall.EAGAIN && err.code !== "EWOULDBLOCK" && err.code !== "EAGAIN") {
							throw err;
						}
						if (ctx && ctx.aborted) {
							throw ctx.reason || new Error("context canceled");
						}
					}
				}
				try {
					return fn(e, statePath + ".pending");
				} finally {
					syscall.Flock(fd, syscall.LOCK_UN);
				}
			} finally {
				fs.closeSync(fd);
			}
		} finally {
			e.gate = false;
		}
	}

	/**
	 * 持锁读取并执行崩溃恢复，返回宿主机来源当前的有效登录快照。
	 * 在创建新的 `runnerLoginLease` 时调用。
	 * @param {AbortSignal} ctx - 中止信号。
	 * @param {runnerLoginSource} source - 宿主机凭证来源。
	 * @returns {runnerLoginSnapshot} 当前有效的登录快照。
	 * @throws {Error} 当加锁、读取或恢复失败时抛出异常。
	 */
	current(ctx, source) {
		return this.locked(ctx, source, (e, pendingPath) => {
			const [current] = this.recover(source, e, pendingPath);
			return current;
		});
	}

	/**
	 * 读取宿主机最新凭证并检查 `.receipt` 与 `.pending` 恢复日志。
	 * 若日志不含 `Login`，表示上次交换可能已消耗旧刷新令牌，将返回 `uncertain = true` 以阻止重复交换同一对令牌；
	 * 若日志包含已获取的 `Login` 且宿主机尚未更新，则尝试完成重放落盘。
	 * @param {runnerLoginSource} source - 宿主机凭证来源。
	 * @param {runnerLoginEntry} e - 内存状态条目。
	 * @param {string} pendingPath - 待恢复日志文件路径。
	 * @returns {[runnerLoginSnapshot, boolean]} 返回二元组 `[current, uncertain]`。
	 * @throws {Error} 当凭证读取失败、回执或日志损坏、账号不匹配或重放落盘失败时抛出异常。
	 */
	recover(source, e, pendingPath) {
		let current;
		try {
			current = source.read();
		} catch (err) {
			if (err && err.code === "ENOENT") {
				try { fs.unlinkSync(pendingPath); } catch { /* 忽略不存在 */ }
				try { fs.unlinkSync(runnerLoginReceiptPath(pendingPath)); } catch { /* 忽略不存在 */ }
				e.managedDigest = "";
			}
			// 登出后绝不能通过待恢复日志复活旧登录态。
			throw err;
		}
		try {
			const raw = fs.readFileSync(runnerLoginReceiptPath(pendingPath));
			let receiptObj;
			try {
				if (raw.length > (16 << 10)) {
					throw new Error("invalid Runner refresh receipt");
				}
				receiptObj = JSON.parse(raw.toString("utf8"));
			} catch {
				throw new Error("invalid Runner refresh receipt");
			}
			const receipt = new runnerLoginReceipt(receiptObj || {});
			if (receipt.Digest === loginDigest(current.raw) && receipt.Identity === current.identity) {
				e.managedDigest = receipt.Digest;
			}
		} catch (err) {
			if (err && err.message === "invalid Runner refresh receipt") {
				throw err;
			}
			if (!err || err.code !== "ENOENT") {
				throw new Error("cannot read Runner refresh receipt");
			}
		}
		let data;
		try {
			data = fs.readFileSync(pendingPath);
		} catch (err) {
			if (err && err.code === "ENOENT") {
				return [current, false];
			}
			throw new Error("cannot read pending Runner refresh");
		}
		if (data.length > (2 << 20)) {
			throw new Error("cannot read pending Runner refresh");
		}
		let pendingObj;
		try {
			pendingObj = JSON.parse(data.toString("utf8"));
		} catch {
			throw new Error("invalid pending Runner refresh");
		}
		const pending = new runnerLoginPending(pendingObj || {});
		if (pending.Login !== null && Buffer.compare(current.raw, pending.Login) === 0) {
			recordRunnerLogin(e, pendingPath, current);
			return [current, false];
		}
		if (pending.Expected !== loginDigest(current.raw) || pending.Identity !== current.identity) {
			return [current, false];
		}
		if (pending.Login === null || pending.Login.length === 0) {
			return [current, true];
		}
		parseRunnerOAuth(source.provider, pending.Login);
		if (pending.Identity !== "" && source.identity(pending.Login) !== pending.Identity) {
			throw new Error("pending Runner refresh belongs to another account");
		}
		const { replaceRunnerLoginFile } = require("./conversation_runner_login.js");
		replaceRunnerLoginFile(path.dirname(source.path), path.basename(source.path), current.raw, pending.Login);
		const updated = source.read();
		if (Buffer.compare(updated.raw, pending.Login) === 0) {
			recordRunnerLogin(e, pendingPath, updated);
		}
		return [updated, false];
	}

	/**
	 * 在锁保护下为指定来源执行 OAuth 刷新：若其他任务或宿主机已先刷新则直接复用最新快照，
	 * 否则先写 pending 日志再以独立 30 秒超时向签发方交换新令牌，并原子回写宿主机文件与回执。
	 * @param {AbortSignal} ctx - 调用方中止信号（交换开始后不会被沙箱取消打断）。
	 * @param {runnerLoginSource} source - 宿主机凭证来源。
	 * @param {runnerLoginSnapshot} stale - 调用方持有的旧快照。
	 * @returns {runnerLoginSnapshot} 刷新后或已同步的最新登录快照。
	 * @throws {Error} 当账号变更、状态不确定、日志写入失败、刷新被拒或宿主机文件被移除时抛出异常。
	 */
	renew(ctx, source, stale) {
		return this.locked(ctx, source, (e, pendingPath) => {
			const [current, uncertain] = this.recover(source, e, pendingPath);
			if (current.identity !== stale.identity) {
				throw new Error("Runner account changed; restart this task");
			}
			if (Buffer.compare(current.raw, stale.raw) !== 0) {
				if (current.identity === "" && e.managedDigest !== loginDigest(current.raw)) {
					throw new Error("Runner login changed without an account anchor; restart this task");
				}
				// 其他任务或宿主机已率先完成刷新，直接复用最新快照。
				return current;
			}
			if (uncertain) {
				throw new Error("Runner refresh outcome is unknown; update the host login before retrying");
			}
			if (ctx && ctx.aborted) {
				throw ctx.reason || new Error("context canceled");
			}
			try {
				writeRunnerLoginPending(pendingPath, new runnerLoginPending({
					Expected: loginDigest(current.raw),
					Identity: current.identity,
				}));
			} catch {
				throw new Error("cannot journal Runner refresh");
			}
			// 令牌交换一旦开始，沙箱取消不应丢弃成功的令牌轮换，因此使用独立的 30 秒超时控制。
			const refreshController = new AbortController();
			const timer = setTimeout(() => refreshController.abort(), 30000);
			let canonical;
			try {
				const refresh = this.refresh || ((c, p, r) => this.refreshOAuth(c, p, r));
				try {
					canonical = refresh(refreshController.signal, source.provider, current.raw);
				} catch (err) {
					if (err instanceof runnerRefreshRejected) {
						// 签发方明确拒绝本次交换，可安全删除 pending 日志。
						try { fs.unlinkSync(pendingPath); } catch { /* 忽略删除错误 */ }
					}
					throw err;
				}
			} finally {
				clearTimeout(timer);
			}
			const pending = new runnerLoginPending({
				Expected: loginDigest(current.raw),
				Identity: current.identity,
				Login: canonical,
			});
			try {
				writeRunnerLoginPending(pendingPath, pending);
			} catch {
				throw new Error("cannot preserve refreshed Runner login");
			}
			parseRunnerOAuth(source.provider, canonical);
			if (current.identity !== "" && source.identity(canonical) !== current.identity) {
				throw new Error("refreshed Runner login belongs to another account");
			}
			try {
				source.read();
			} catch {
				throw new Error("Runner login source changed during refresh; response retained privately");
			}
			const { replaceRunnerLoginFile } = require("./conversation_runner_login.js");
			try {
				replaceRunnerLoginFile(path.dirname(source.path), path.basename(source.path), current.raw, canonical);
			} catch {
				throw new Error("refreshed Runner login is pending recovery");
			}
			let updated;
			try {
				updated = source.read();
			} catch {
				throw new Error("Runner login removed during refresh");
			}
			if (Buffer.compare(updated.raw, canonical) !== 0) {
				if (updated.identity === "" || updated.identity !== current.identity) {
					throw new Error("Runner account changed during refresh");
				}
				// 宿主机已更新为同账号的新凭证，保持宿主机权威。
				return updated;
			}
			recordRunnerLogin(e, pendingPath, updated);
			return updated;
		});
	}

	/**
	 * 向 OpenAI（Codex）或 Claude OAuth 令牌端点发起 `refresh_token` 交换请求，并将返回的新令牌合并回原凭证 JSON。
	 * @param {AbortSignal} ctx - 控制请求超时的中止信号。
	 * @param {string} provider - 提供商标识（`"codex"` 或 `"claude-code"`）。
	 * @param {Buffer} original - 刷新前的原始凭证 JSON 字节。
	 * @returns {Buffer} 合并新访问令牌、刷新令牌及过期时间后的凭证 JSON 字节。
	 * @throws {Error|runnerRefreshRejected} 当网络不可用、端点拒绝（4xx 抛出 `runnerRefreshRejected`）或响应缺少必要字段时抛出异常。
	 */
	refreshOAuth(ctx, provider, original) {
		const snapshot = parseRunnerOAuth(provider, original);
		let endpoint = "https://auth.openai.com/oauth/token";
		let clientID = "app_EMoamEEZ73f0CkXaXp7hrann";
		const body = { grant_type: "refresh_token", refresh_token: snapshot.refresh };
		let origDoc = {};
		try {
			origDoc = JSON.parse(Buffer.from(original).toString("utf8")) || {};
		} catch {
			origDoc = {};
		}
		if (provider === "claude-code") {
			endpoint = "https://platform.claude.com/v1/oauth/token";
			clientID = claudeRunnerOAuthClientID;
			const scopes = origDoc.claudeAiOauth && origDoc.claudeAiOauth.scopes;
			if (Array.isArray(scopes) && scopes.length > 0) {
				body.scope = scopes.join(" ");
			}
		} else {
			const provenance = origDoc.tokens && origDoc.tokens.oauth_provenance;
			if (provenance && provenance.issuer && provenance.client_id) {
				endpoint = provenance.issuer.replace(/\/+$/, "") + "/oauth/token";
				clientID = provenance.client_id;
			} else {
				const override = (process.env.CODEX_APP_SERVER_LOGIN_CLIENT_ID || "").trim();
				if (override !== "") {
					clientID = override;
				}
			}
			const urlOverride = (process.env.CODEX_REFRESH_TOKEN_URL_OVERRIDE || "").trim();
			if (urlOverride !== "") {
				// 仅读取受信任的宿主机 Runner 环境变量，绝不使用沙箱内的值。
				endpoint = urlOverride;
			}
		}
		body.client_id = clientID;
		const raw = Buffer.from(JSON.stringify(body), "utf8");
		let req;
		try {
			req = http.NewRequestWithContext(ctx, http.MethodPost, endpoint, raw);
		} catch {
			throw new runnerRefreshRejected(new Error("invalid Runner OAuth endpoint"));
		}
		req.Header.Set("Content-Type", "application/json");
		let client = this.client;
		if (client === null) {
			client = new http.Client({
				Timeout: 25000,
				CheckRedirect: () => http.ErrUseLastResponse,
			});
		}
		let resp;
		try {
			resp = client.Do(req);
		} catch {
			throw new Error("Runner login refresh unavailable; credentials retained");
		}
		try {
			let data;
			let readErr = null;
			try {
				data = resp.Body.readLimit((1 << 20) + 1);
			} catch (err) {
				readErr = err;
			}
			if (readErr !== null || !data || data.length > (1 << 20) || resp.StatusCode !== http.StatusOK) {
				const failure = new Error(`Runner login refresh rejected (HTTP ${resp.StatusCode}); credentials retained`);
				if (readErr === null && resp.StatusCode >= 400 && resp.StatusCode < 500 && resp.StatusCode !== http.StatusRequestTimeout) {
					throw new runnerRefreshRejected(failure);
				}
				throw failure;
			}
			let tokens;
			try {
				tokens = JSON.parse(Buffer.from(data).toString("utf8"));
			} catch {
				throw new Error("invalid Runner OAuth response");
			}
			if (!tokens || !tokens.access_token) {
				throw new Error("invalid Runner OAuth response");
			}
			const doc = JSON.parse(Buffer.from(original).toString("utf8"));
			let key = "tokens";
			let accessKey = "access_token";
			let refreshKey = "refresh_token";
			if (provider === "claude-code") {
				key = "claudeAiOauth";
				accessKey = "accessToken";
				refreshKey = "refreshToken";
			}
			const values = doc && doc[key];
			if (!values || typeof values !== "object") {
				throw new Error("invalid Runner OAuth record");
			}
			values[accessKey] = tokens.access_token;
			if (tokens.refresh_token) {
				values[refreshKey] = tokens.refresh_token;
			}
			if (provider === "codex") {
				if (tokens.id_token) {
					values.id_token = tokens.id_token;
				}
				doc.last_refresh = new Date().toISOString();
			} else {
				if (!tokens.expires_in || tokens.expires_in <= 0) {
					throw new Error("Runner OAuth response has no expiry");
				}
				values.expiresAt = Date.now() + tokens.expires_in * 1000;
				if (tokens.scope) {
					values.scopes = tokens.scope.trim().split(/\s+/);
				}
			}
			doc[key] = values;
			return Buffer.from(JSON.stringify(doc), "utf8");
		} finally {
			resp.Body.Close();
		}
	}
}

/** @type {runnerLoginManager} 默认的本机宿主机 Runner 登录态管理器单例。 */
const nativeRunnerLogins = new runnerLoginManager();

/** @type {string} 官方 Claude Code CLI 使用的公开 OAuth 应用客户端 ID。 */
const claudeRunnerOAuthClientID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

/**
 * 计算原始字节流的 SHA-256 十六进制摘要。
 * 用于生成状态文件键名与凭证内容指纹。
 * @param {Buffer|Uint8Array} raw - 待计算摘要的字节数据。
 * @returns {string} 64 位小写十六进制摘要字符串。
 */
function loginDigest(raw) {
	return crypto.createHash("sha256").update(raw).digest("hex");
}

/**
 * 根据对话登录规格与宿主机配置目录构造 `runnerLoginSource`，解析符号链接并绑定账号身份提取逻辑。
 * 在准备宿主机受管 OAuth 登录租约时调用。
 * @param {object} login - 登录规格对象（对应 `conversationLoginSpec`）。
 * @param {string} configDir - 宿主机配置目录路径。
 * @returns {runnerLoginSource} 初始化完成的宿主机凭证来源对象。
 */
function fileRunnerLoginSource(login, configDir) {
	const { BindClaudeCode } = require("./runtime.js");
	let filePath = path.join(configDir, login.file);
	try {
		filePath = path.resolve(filePath);
	} catch {
		// 保持拼接路径。
	}
	const origin = filePath;
	try {
		const parent = fs.realpathSync(path.dirname(filePath));
		filePath = path.join(parent, path.basename(filePath));
	} catch {
		// 父目录解析失败则沿用原路径。
	}
	try {
		filePath = fs.realpathSync(filePath);
	} catch {
		// 目标文件可能尚未存在或无法解析。
	}
	let provider = "codex";
	if (login.binding === BindClaudeCode) {
		provider = "claude-code";
	}
	const source = new runnerLoginSource({ provider, path: filePath, origin });
	/**
	 * 从可信宿主机凭证原文（或宿主机 `.claude.json`）提取账号唯一锚点。
	 * @param {Buffer} raw - 凭证文件原始字节。
	 * @returns {string} 账号身份锚点字符串，无法提取时返回空字符串。
	 */
	source.identity = (raw) => {
		if (provider === "codex") {
			let doc;
			try {
				doc = JSON.parse(Buffer.from(raw).toString("utf8"));
			} catch {
				return "";
			}
			const tokens = (doc && doc.tokens) || {};
			let id = jwtRunnerPrincipal(tokens.id_token || "");
			if (id === "") {
				id = jwtRunnerPrincipal(tokens.access_token || "");
			}
			if (id === "" || !tokens.account_id) {
				return "";
			}
			return id + "\x00" + tokens.account_id;
		}
		// 仅读取宿主机可信元数据，绝不读取沙箱内的 `.claude.json`；缺少锚点时不授权采纳外部令牌变更。
		for (const profile of [path.join(configDir, ".claude.json"), path.join(path.dirname(configDir), ".claude.json")]) {
			let data;
			try {
				data = fs.readFileSync(profile);
			} catch {
				continue;
			}
			if (data.length > (1 << 20)) {
				continue;
			}
			try {
				const doc = JSON.parse(data.toString("utf8"));
				const account = doc && doc.oauthAccount;
				if (account && account.accountUuid) {
					return account.accountUuid + "\x00" + (account.organizationUuid || "");
				}
			} catch {
				// 忽略损坏的配置文件继续尝试下一候选路径。
			}
		}
		return "";
	};
	return source;
}

/**
 * 从可信宿主机来源或 TLS 认证签发方返回的 JWT 中解码主体标识（`sub` 与 `chatgpt_user_id`）。
 * 绝不能用于校验沙箱提供的不可信令牌。
 * @param {string} token - JWT 令牌字符串。
 * @returns {string} 组合后的主体标识字符串，解析失败时返回空字符串。
 */
function jwtRunnerPrincipal(token) {
	const parts = token.split(".");
	if (parts.length !== 3) {
		return "";
	}
	let claims;
	try {
		const raw = Buffer.from(parts[1], "base64url").toString("utf8");
		claims = JSON.parse(raw);
	} catch {
		return "";
	}
	if (!claims || typeof claims !== "object") {
		return "";
	}
	const subject = claims.sub || "";
	const authUser = (claims["https://api.openai.com/auth"] && claims["https://api.openai.com/auth"].chatgpt_user_id) || "";
	if (subject === "") {
		return authUser;
	}
	return subject + "\x00" + authUser;
}

/**
 * 解析 Codex 或 Claude Code 的 OAuth 登录凭证 JSON，提取访问令牌、刷新令牌及过期时间。
 * @param {string} provider - 提供商标识（`"codex"` 或 `"claude-code"`）。
 * @param {Buffer|Uint8Array} raw - 凭证文件原始字节。
 * @returns {runnerLoginSnapshot} 解析后的登录快照。
 * @throws {Error} 当数据超限、JSON 非法、提供商不受支持或缺少令牌对时抛出异常。
 */
function parseRunnerOAuth(provider, raw) {
	const cloned = Buffer.from(raw);
	const snapshot = new runnerLoginSnapshot({ raw: cloned });
	let doc;
	try {
		if (cloned.length > (1 << 20)) {
			throw new Error("invalid Runner login");
		}
		doc = JSON.parse(cloned.toString("utf8"));
	} catch {
		throw new Error("invalid Runner login");
	}
	switch (provider) {
		case "codex": {
			const tokens = (doc && doc.tokens) || {};
			snapshot.access = tokens.access_token || "";
			snapshot.refresh = tokens.refresh_token || "";
			const parts = snapshot.access.split(".");
			if (parts.length === 3) {
				try {
					const data = Buffer.from(parts[1], "base64url").toString("utf8");
					const claims = JSON.parse(data);
					if (claims && typeof claims.exp === "number" && claims.exp > 0) {
						snapshot.expiry = new Date(claims.exp * 1000);
					}
				} catch {
					// 忽略无法解析的 JWT 过期时间。
				}
			}
			break;
		}
		case "claude-code": {
			const claude = (doc && doc.claudeAiOauth) || {};
			snapshot.access = claude.accessToken || "";
			snapshot.refresh = claude.refreshToken || "";
			if (typeof claude.expiresAt === "number" && claude.expiresAt > 0) {
				snapshot.expiry = new Date(claude.expiresAt);
			}
			break;
		}
		default:
			throw new Error("unsupported managed Runner login");
	}
	if (snapshot.access === "" || snapshot.refresh === "") {
		throw new Error("Runner OAuth login has no token pair");
	}
	return snapshot;
}

/**
 * 将待恢复刷新日志原子写入指定路径。
 * @param {string} filePath - `.pending` 日志文件完整路径。
 * @param {runnerLoginPending} pending - 待写入的日志对象。
 * @returns {void} 无返回值。
 * @throws {Error} 当序列化或原子落盘失败时抛出异常。
 */
function writeRunnerLoginPending(filePath, pending) {
	const payload = {
		expected: pending.Expected,
		identity: pending.Identity,
	};
	if (pending.Login !== null && pending.Login.length > 0) {
		payload.login = JSON.parse(Buffer.from(pending.Login).toString("utf8"));
	}
	writeRunnerLoginState(filePath, payload);
}

/**
 * 将状态对象以 `0600` 权限先写入同目录临时文件、刷盘（`fsync`）后再原子重命名到目标路径，并对父目录执行 `fsync`。
 * @param {string} filePath - 目标状态文件路径。
 * @param {any} value - 待序列化为 JSON 的状态对象。
 * @returns {void} 无返回值。
 * @throws {Error} 当创建临时文件、写入、刷盘或重命名失败时抛出异常。
 */
function writeRunnerLoginState(filePath, value) {
	const raw = Buffer.from(JSON.stringify(value), "utf8");
	const dirPath = path.dirname(filePath);
	const tempPath = path.join(dirPath, ".runner-auth-" + crypto.randomBytes(8).toString("hex"));
	const fd = fs.openSync(tempPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
	let closed = false;
	let renamed = false;
	try {
		fs.fchmodSync(fd, 0o600);
		fs.writeFileSync(fd, raw);
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		closed = true;
		fs.renameSync(tempPath, filePath);
		renamed = true;
		const dirFd = fs.openSync(dirPath, fs.constants.O_RDONLY);
		try {
			fs.fsyncSync(dirFd);
		} finally {
			fs.closeSync(dirFd);
		}
	} finally {
		if (!closed) {
			try { fs.closeSync(fd); } catch { /* 忽略关闭错误 */ }
		}
		if (!renamed) {
			try { fs.unlinkSync(tempPath); } catch { /* 忽略清理错误 */ }
		}
	}
}

/**
 * 由 `.pending` 日志路径推导对应的 `.receipt` 回执文件路径。
 * @param {string} pendingPath - `.pending` 日志文件路径。
 * @returns {string} 对应的 `.receipt` 回执文件路径。
 */
function runnerLoginReceiptPath(pendingPath) {
	const base = pendingPath.endsWith(".pending") ? pendingPath.slice(0, -".pending".length) : pendingPath;
	return base + ".receipt";
}

/**
 * 在宿主机凭证成功落盘后写入仅含哈希摘要的 `.receipt` 回执、更新内存 `managedDigest` 并清理 `.pending` 日志。
 * 确保宿主机更新完成后不在状态目录保留第二份活体刷新令牌。
 * @param {runnerLoginEntry} e - 内存状态条目。
 * @param {string} pendingPath - `.pending` 日志文件路径。
 * @param {runnerLoginSnapshot} snapshot - 已落盘的最新登录快照。
 * @returns {void} 无返回值。
 * @throws {Error} 当写入回执或删除 `.pending` 文件（非 `ENOENT`）失败时抛出异常。
 */
function recordRunnerLogin(e, pendingPath, snapshot) {
	const receipt = new runnerLoginReceipt({
		Digest: loginDigest(snapshot.raw),
		Identity: snapshot.identity,
	});
	try {
		writeRunnerLoginState(runnerLoginReceiptPath(pendingPath), {
			digest: receipt.Digest,
			identity: receipt.Identity,
		});
	} catch {
		throw new Error("cannot record canonical Runner refresh");
	}
	e.managedDigest = receipt.Digest;
	// 回执仅包含哈希值；宿主机文件持久更新后不再保留第二份活体刷新令牌。
	try {
		fs.unlinkSync(pendingPath);
	} catch (err) {
		if (!err || err.code !== "ENOENT") {
			throw err;
		}
	}
}

module.exports = {
	runnerLoginSource,
	runnerLoginSnapshot,
	runnerLoginEntry,
	runnerLoginManager,
	nativeRunnerLogins,
	claudeRunnerOAuthClientID,
	loginDigest,
	fileRunnerLoginSource,
	jwtRunnerPrincipal,
	parseRunnerOAuth,
	runnerLoginPending,
	writeRunnerLoginPending,
	writeRunnerLoginState,
	runnerLoginReceipt,
	runnerLoginReceiptPath,
	recordRunnerLogin,
	runnerRefreshRejected,
};
