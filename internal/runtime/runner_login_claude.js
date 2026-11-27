"use strict";

/**
 * @fileoverview 对应 Go 源文件 `internal/runtime/runner_login_claude.go`。
 * 实现受宿主托管的 Claude Code CLI 标准输入/输出 NDJSON 控制桥接器（`claudeLoginBridge`）：
 * 拦截 Claude CLI 发出的 `oauth_token_refresh` 控制请求并在宿主机侧安全续期，确保刷新令牌永不进入沙箱或进程管道。
 * 语法差异说明：
 * 1. 单线程 JS 省去 Go 的 `sync.Mutex`（`writeMu`、`mu`）与 `sync.Once`（`readyOnce` 改用布尔标记）。
 * 2. Go 的 `context.Context` / `CancelFunc` 对应 `AbortSignal` / `AbortController.abort()`。
 * 3. `start()` 中的 `goroutine` 与 `select` 使用异步立即执行函数与 `Promise.race` 表达。
 */

const { PassThrough } = require("stream");
const readline = require("readline");

/** @type {number} Runner 登录桥接器允许的单行 NDJSON 帧大小上限（8 MiB）。 */
const ClaudeLoginMaxInputLine = 8 << 20;

/**
 * Claude Code 宿主续期控制通道桥接器，对应 Go 的 `claudeLoginBridge`。
 * 控制通道保持在进程标准输入/输出（含 `docker exec -i`）上，刷新令牌不会穿过该通道进入沙箱。
 */
class claudeLoginBridge {
	/**
	 * 构造 Claude 登录桥接器，字段按 Go 零值初始化。
	 * @param {object} [init={}] - 可选初始化字段。
	 * @returns {claudeLoginBridge} 初始化后的桥接器实例。
	 */
	constructor(init = {}) {
		/** @type {object|null} 被桥接的子进程命令对象（对应 `*exec.Cmd`）。 */
		this.cmd = init.cmd ?? null;
		/** @type {object|null} 命令规格对象（对应 `CommandSpec`）。 */
		this.command = init.command ?? null;
		/** @type {object|null} 调用方原始标准输入流（对应 `io.Reader`）。 */
		this.input = init.input ?? null;
		/** @type {object|null} 管道读取端，挂载到子进程 `Stdin`。 */
		this.reader = init.reader ?? null;
		/** @type {object|null} 管道写入端，用于向子进程写入控制消息与用户输入。 */
		this.writer = init.writer ?? null;
		/** @type {boolean} 原始标准输入是否已读取完毕。 */
		this.inputEOF = init.inputEOF ?? false;
		/** @type {number} 已发送但尚未收到 `result` 事件的用户轮次计数。 */
		this.pendingTurns = init.pendingTurns ?? 0;
		/** @type {Error|null} 桥接过程中捕获的首个致命错误。 */
		this.err = init.err ?? null;
		/** @type {Promise<void>|null} 初始化就绪信号 Promise（对应 Go 的 `ready chan struct{}`）。 */
		this.ready = init.ready ?? null;
		/** @type {(() => void)|null} 触发 `ready` 就绪的内部回调。 */
		this._resolveReady = init._resolveReady ?? null;
		/** @type {boolean} 防止重复触发就绪信号的标记（替代 `sync.Once`）。 */
		this._readyClosed = init._readyClosed ?? false;
		/** @type {(() => void)|null} 取消桥接器上下文的函数（对应 `context.CancelFunc`）。 */
		this.stop = init.stop ?? null;
		/** @type {AbortSignal|null} 桥接器生命周期中止信号（对应 `context.Context`）。 */
		this.ctx = init.ctx ?? null;
		/** @type {string} 本次宿主续期初始化控制请求的唯一 ID。 */
		this.initializeID = init.initializeID ?? "";
	}

	/**
	 * 将对象序列化为 JSON 并作为单行 NDJSON 写入子进程标准输入。
	 * 用于发送初始化请求、首轮用户提示以及续期控制响应。
	 * @param {any} value - 待序列化为 JSON 的消息对象。
	 * @returns {void} 无返回值。
	 * @throws {Error} 当序列化或写入管道失败时抛出异常。
	 */
	send(value) {
		const raw = Buffer.from(JSON.stringify(value), "utf8");
		this.writeLine(raw);
	}

	/**
	 * 向子进程标准输入管道写入一行原始字节并追加换行符；若消息类型为 `user` 则递增待完成轮次计数。
	 * @param {Buffer|Uint8Array|string} raw - 单行 JSON 原始字节或字符串。
	 * @returns {void} 无返回值。
	 * @throws {Error} 当底层管道写入失败时抛出异常。
	 */
	writeLine(raw) {
		let envelopeType = "";
		try {
			const parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw));
			if (parsed && typeof parsed === "object") {
				envelopeType = parsed.Type ?? parsed.type ?? "";
			}
		} catch {
			// 非 JSON 行忽略类型提取。
		}
		this.writer.write(raw);
		this.writer.write("\n");
		if (envelopeType === "user") {
			this.pendingTurns++;
		}
	}

	/**
	 * 在原始输入已结束且所有已提交轮次均已收到结果后关闭子进程标准输入。
	 * CLI 在打印结果后会等待 EOF，因此需在轮次完成前保持 stdin 开启以响应令牌刷新请求。
	 * @returns {void} 无返回值。
	 */
	closeInputIfDone() {
		if (this.inputEOF && this.pendingTurns === 0) {
			try {
				if (typeof this.writer.end === "function") {
					this.writer.end();
				} else if (typeof this.writer.Close === "function") {
					this.writer.Close();
				}
			} catch {
				// 忽略关闭时的次生错误。
			}
		}
	}

	/**
	 * 记录首个致命错误并立即终止受管的 Claude Code 子进程。
	 * 在初始化超时、版本不兼容、输入超限或控制消息写入失败时调用。
	 * @param {Error} err - 触发失败的错误对象。
	 * @returns {void} 无返回值。
	 */
	fail(err) {
		if (this.err === null) {
			this.err = err;
		}
		if (this.cmd && this.cmd.Process != null) {
			try {
				if (typeof this.cmd.Process.Kill === "function") {
					this.cmd.Process.Kill();
				} else if (typeof this.cmd.Process.kill === "function") {
					this.cmd.Process.kill();
				}
			} catch {
				// 进程可能已退出，忽略终止错误。
			}
		}
	}

	/**
	 * 启动后台输入转发与初始化握手协程（以异步 IIFE 表达 Go 的 `goroutine` 与 `select`）。
	 * 在子进程启动后立即调用，负责发送初始化请求、等待就绪、发送首轮提示并转发调用方输入流。
	 * @returns {void} 无返回值。
	 */
	start() {
		(async () => {
			if (this.command.runnerLoginInitialize) {
				try {
					this.send({
						type: "control_request",
						request_id: this.initializeID,
						request: { subtype: "initialize" },
					});
				} catch {
					this.fail(new Error("无法初始化 Claude Code 自动续期接口"));
					return;
				}
				let timer = null;
				const abortedPromise = new Promise((resolve) => {
					if (this.ctx.aborted) {
						resolve("aborted");
						return;
					}
					this.ctx.addEventListener("abort", () => resolve("aborted"), { once: true });
				});
				const timeoutPromise = new Promise((resolve) => {
					timer = setTimeout(() => resolve("timeout"), 20000);
				});
				const outcome = await Promise.race([
					this.ready.then(() => "ready"),
					abortedPromise,
					timeoutPromise,
				]);
				clearTimeout(timer);
				if (outcome === "aborted") {
					return;
				}
				if (outcome === "timeout") {
					this.fail(new Error("Claude Code 未响应自动续期初始化，请更新 CLI"));
					return;
				}
				if (this.command.runnerLoginPrompt !== "") {
					try {
						this.send({
							type: "user",
							session_id: "",
							message: { role: "user", content: this.command.runnerLoginPrompt },
						});
					} catch {
						this.fail(new Error("无法向 Claude Code 发送任务"));
						return;
					}
				}
			}
			if (this.input !== null) {
				try {
					const rl = readline.createInterface({ input: this.input, crlfDelay: Infinity });
					for await (const line of rl) {
						const buf = Buffer.from(line, "utf8");
						if (buf.length > ClaudeLoginMaxInputLine) {
							throw new Error("line exceeds ClaudeLoginMaxInputLine");
						}
						try {
							this.writeLine(buf);
						} catch {
							return;
						}
					}
				} catch {
					if (!this.ctx.aborted) {
						this.fail(new Error("Claude Code 输入超过限制或读取失败"));
					}
					return;
				}
			}
			this.inputEOF = true;
			this.closeInputIfDone();
		})();
	}

	/**
	 * 过滤并处理子进程标准输出中的单行 NDJSON 事件。
	 * 负责追踪 `result` 轮次结束、校验 Claude CLI 版本、处理初始化响应并拦截 `oauth_token_refresh` 请求执行宿主机续期。
	 * @param {string} line - 子进程输出的单行文本。
	 * @returns {boolean} 返回 `true` 表示应继续向外转发该行；返回 `false` 表示该控制帧已由桥接器消费。
	 */
	filter(line) {
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			return true;
		}
		if (!event || typeof event !== "object") {
			return true;
		}
		const eventType = event.type || "";
		const requestID = event.request_id || "";
		const reqSubtype = (event.request && event.request.subtype) || "";
		const respSubtype = (event.response && event.response.subtype) || "";
		const respRequestID = (event.response && event.response.request_id) || "";
		const subtype = event.subtype || "";
		const version = event.claude_code_version || "";

		if (eventType === "result") {
			if (this.pendingTurns > 0) {
				this.pendingTurns--;
			}
			this.closeInputIfDone();
		}
		if (eventType === "system" && subtype === "init" && version !== "") {
			const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
			if (match) {
				const major = Number(match[1]);
				const minor = Number(match[2]);
				const patch = Number(match[3]);
				if (major < 2 || (major === 2 && (minor < 1 || (minor === 1 && patch < 326)))) {
					this.fail(new Error("Claude Code 自动续期需要 2.1.326 或更新版本，请更新 CLI"));
				}
			}
		}
		if (this.command.runnerLoginInitialize && eventType === "control_response" && respRequestID === this.initializeID) {
			if (respSubtype !== "success") {
				this.fail(new Error("Claude Code 不支持 Runner 自动续期初始化"));
				return false;
			}
			if (!this._readyClosed) {
				this._readyClosed = true;
				this._resolveReady();
			}
			return false;
		}
		if (eventType !== "control_request" || reqSubtype !== "oauth_token_refresh") {
			return true;
		}
		// 服务端可能通过同一 subtype 请求独立的云会话令牌；切勿用登录令牌响应此类请求。
		const kind = (event.request && event.request.kind) || "";
		const response = { accessToken: null };
		if (kind === "") {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 30000);
			try {
				const token = this.command.runnerLogin.renewClaude(controller.signal);
				response.accessToken = token;
			} catch {
				response.reason = "temporarily_unavailable";
			} finally {
				clearTimeout(timer);
			}
		}
		try {
			this.send({
				type: "control_response",
				response: {
					subtype: "success",
					request_id: requestID,
					response,
				},
			});
		} catch {
			if (!this.ctx.aborted) {
				this.fail(new Error("无法回复 Claude Code 自动续期请求"));
			}
		}
		return false;
	}

	/**
	 * 停止桥接器并关闭内部管道以及可关闭的原始输入流。
	 * 在子进程结束或清理阶段调用，防止文件描述符与后台任务泄漏。
	 * @returns {void} 无返回值。
	 */
	close() {
		this.stop();
		try {
			if (typeof this.writer.end === "function") {
				this.writer.end();
			} else if (typeof this.writer.Close === "function") {
				this.writer.Close();
			}
		} catch {
			// 忽略关闭错误。
		}
		try {
			if (typeof this.reader.destroy === "function") {
				this.reader.destroy();
			} else if (typeof this.reader.Close === "function") {
				this.reader.Close();
			}
		} catch {
			// 忽略关闭错误。
		}
		if (this.input !== null) {
			try {
				if (typeof this.input.Close === "function") {
					this.input.Close();
				} else if (typeof this.input.destroy === "function") {
					this.input.destroy();
				}
			} catch {
				// 忽略关闭错误。
			}
		}
	}

	/**
	 * 返回桥接器运行期间捕获的首个致命错误（若无错误则返回 `null`）。
	 * 在子进程退出后由进程执行器查询，用于决定最终失败原因。
	 * @returns {Error|null} 桥接器记录的错误对象或 `null`。
	 */
	result() {
		return this.err;
	}
}

/**
 * 为受宿主托管的 Claude Code 命令创建标准输入/输出续期桥接器，并将管道读取端接管为子进程 `cmd.Stdin`。
 * 在 `process.js` 启动受管 Claude 进程前调用。
 * @param {object} cmd - 待启动的子进程命令对象（对应 `*exec.Cmd`）。
 * @param {object} command - 命令规格对象（对应 `CommandSpec`）。
 * @returns {claudeLoginBridge} 初始化完成的登录桥接器实例。
 */
function newClaudeLoginBridge(cmd, command) {
	const pipe = new PassThrough();
	const controller = new AbortController();
	let resolveReady = null;
	const ready = new Promise((resolve) => {
		resolveReady = resolve;
	});
	const bridge = new claudeLoginBridge({
		cmd,
		command,
		input: cmd.Stdin ?? null,
		reader: pipe,
		writer: pipe,
		ready,
		_resolveReady: resolveReady,
		ctx: controller.signal,
		stop: () => controller.abort(),
		initializeID: "runner-auth-" + command.runnerLogin.id,
	});
	// 使用真实管道流对象，避免进程退出时在未关闭的复制器上无限阻塞。
	cmd.Stdin = pipe;
	return bridge;
}

/**
 * 判断命令是否为受宿主续期托管的 Claude Code 流式 JSON 会话。
 * 在进程启动与 Docker 沙箱构造阶段调用，用于决定是否启用 `claudeLoginBridge`。
 * @param {object} command - 命令规格对象（对应 `CommandSpec`）。
 * @returns {boolean} 当提供商为 `claude-code`、绑定了登录租约且 `--input-format` 为 `stream-json` 时返回 `true`。
 */
function isManagedClaude(command) {
	const { valueAfter } = require("./runner_login_lease.js");
	return command.Provider === "claude-code" && command.runnerLogin !== null && valueAfter(command.Argv, "--input-format") === "stream-json";
}

module.exports = {
	ClaudeLoginMaxInputLine,
	claudeLoginBridge,
	newClaudeLoginBridge,
	isManagedClaude,
};
