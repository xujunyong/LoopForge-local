"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_engine_codex.go
 * 职责边界：通过 `codex app-server --stdio` 驱动单轮 Codex 对话，完成 initialize / thread/start
 * (或 thread/resume) / turn/start JSON-RPC 交互，并将服务端通知实时转译为 CodeBuddy 风格的 stream-json 行。
 */

const fs = require("fs");
const path = require("path");
const { PassThrough } = require("stream");
const { CommandSpec, RunCredentials, BindCodex } = require("../runtime/runtime.js");
const {
  assistantCLIInvocation,
  readAssistantMCPServers,
  readCodexThread,
  writeCodexThread,
  codexAssistantDisabledFeatures,
  codexAssistantGuardArgs,
  codexAssistantMCPArgs,
  codexConfigKeyRe,
} = require("./assistant_engine_cli.js");
const { codexTokenUsage, attachCodexUsageMethods } = require("./assistant_codex_usage.js");

/**
 * 准备单轮 Codex app-server 调用：写入防护钩子、拼装禁用特性与 MCP 参数、建立 stdin 管道并发送 initialize 请求。
 * @param {object} o 调用准备选项（assistantEngineInvocationOpts）。
 * @returns {assistantCLIInvocation} 准备完成的 CLI 调用对象；读取或写入失败时抛出错误。
 */
function prepareAssistantCodexInvocation(o) {
  const { assistantCodexGuard } = require("./assistant_codex_guard.js"); // 尚未转写的同包文件，保留未来路径
  const servers = readAssistantMCPServers(o.Config);
  let thread = "";
  if (o.Resume) {
    thread = readCodexThread(o.Root, o.SessionID);
    if (thread === "" || !codexConfigKeyRe.test(thread)) {
      return new assistantCLIInvocation({ resumeMissing: true });
    }
  }
  const guard = path.join(o.Root, "codex-native-guard.py");
  fs.writeFileSync(guard, assistantCodexGuard, { mode: 0o600 });
  const argv = [o.Bin, "app-server", "-c", 'web_search="disabled"'];
  for (const feature of codexAssistantDisabledFeatures) {
    if (
      o.Workspace &&
      (feature === "shell_tool" || feature === "unified_exec" || feature === "apply_patch_freeform" || feature === "view_image")
    ) {
      continue;
    }
    argv.push("-c", "features." + feature + "=false");
  }
  if (!o.Workspace) {
    argv.push(...codexAssistantGuardArgs(guard));
  }
  argv.push(...codexAssistantMCPArgs(servers));
  const effort = (o.Effort || "").trim();
  if (effort !== "") {
    argv.push("-c", "model_reasoning_effort=" + JSON.stringify(effort));
  }
  // BindCodex 会在最后一个参数前插入供应商覆盖配置。
  argv.push("--stdio");
  // 对应 Go os.Pipe()，JS 侧以 PassThrough 流承载 JSON-RPC stdin 输入。
  const pipe = new PassThrough();
  const server = new codexAppServer({
    input: pipe,
    opts: o,
    resume: thread,
    pending: {},
    started: {},
  });
  server.request("initialize", {
    clientInfo: { name: "agentflow", title: "AgentFlow", version: "1" },
  });
  return new assistantCLIInvocation({
    command: new CommandSpec({
      Argv: argv,
      Provider: "codex",
      CredentialBindings: [BindCodex],
      Stdin: pipe,
    }),
    credentials: new RunCredentials({ Codex: o.User }),
    sessionRef: thread,
    translate: (line) => server.translate(line),
    finish: () => {
      server.closeInput();
      if (!o.ReviewOnly && server.threadID !== "" && codexConfigKeyRe.test(server.threadID)) {
        try {
          writeCodexThread(o.Root, o.SessionID, server.threadID);
        } catch (_) {
          // 忽略收尾持久化线程引用失败
        }
      }
    },
  });
}

/**
 * Codex app-server 单轮状态机，负责 JSON-RPC 请求/应答推进与流式事件转译。
 */
class codexAppServer {
  /**
   * 构造 Codex app-server 会话驱动实例。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.input = init.input || null;
    this.inputClosed = false;
    this.opts = init.opts || {};
    this.resume = init.resume || "";
    this.nextID = init.nextID || 0;
    this.pending = init.pending || {};
    this.threadID = init.threadID || "";
    this.turnID = init.turnID || "";
    this.turnPending = Boolean(init.turnPending);
    this.turnAccepted = Boolean(init.turnAccepted);
    this.lastMessage = init.lastMessage || "";
    this.turnError = init.turnError || "";
    this.usage = init.usage || null;
    this.usageSum = init.usageSum || new codexTokenUsage();
    this.usageTotal = init.usageTotal || null;
    this.started = init.started || {};
    // block 记录当前打开的 stream_event 内容块键名。
    this.block = init.block || "";
  }

  /**
   * 向 Codex app-server 标准输入写入一条换行分隔的 JSON-RPC 消息。
   * @param {object} message JSON-RPC 消息对象。
   * @returns {void} 无返回值。
   */
  write(message) {
    let data;
    try {
      data = JSON.stringify(message);
    } catch (_) {
      return;
    }
    try {
      if (this.input && !this.inputClosed) {
        this.input.write(data + "\n");
      }
    } catch (_) {
      // 写入失败表示进程已退出，交由进程退出码汇报原因。
    }
  }

  /**
   * 发送一条带自增 ID 的 JSON-RPC 请求并登记待应答方法名。
   * @param {string} method RPC 方法名。
   * @param {*} params 请求参数对象。
   * @returns {void} 无返回值。
   */
  request(method, params) {
    this.nextID++;
    this.pending[String(this.nextID)] = method;
    this.write({ id: this.nextID, method, params });
  }

  /**
   * 幂等关闭输入流，促使 Codex app-server 优雅退出。
   * @returns {void} 无返回值。
   */
  closeInput() {
    if (this.inputClosed) {
      return;
    }
    this.inputClosed = true;
    try {
      if (this.input && typeof this.input.end === "function") {
        this.input.end();
      }
    } catch (_) {
      // 忽略关闭错误
    }
  }

  /**
   * 关闭输入流并输出一条 error 事件行终止本轮。
   * @param {string} message 失败说明。
   * @returns {string[]} 需输出的 stream-json 行数组。
   */
  fail(message) {
    this.closeInput();
    return [...(this.closeBlock() || []), codexLine({ type: "error", error: message, usage: this.usage })];
  }

  /**
   * 处理来自 Codex app-server stdout 的单行 JSON-RPC 消息并转译为 stream-json 行。
   * @param {string} line 单行 stdout 文本。
   * @returns {string[]|null} 转译后的 stream-json 行数组或 null。
   */
  translate(line) {
    line = (line || "").trim();
    if (line === "" || line[0] !== "{") {
      return null;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch (_) {
      return null;
    }
    if (!message || typeof message !== "object") {
      return null;
    }
    const method = typeof message.method === "string" ? message.method : "";
    const hasID = message.id !== undefined && message.id !== null;
    if (method !== "" && hasID) {
      // 审批与交互征询无法在对话轮次中由 CLI 直接应答，由平台网关统一执行审批策略。
      this.write({
        id: message.id,
        error: { code: -32601, message: "AgentFlow 对话不支持该请求" },
      });
      return null;
    }
    if (method === "") {
      return this.response(message);
    }
    return this.notification(method, message.params);
  }

  /**
   * 处理 JSON-RPC 应答消息，按 initialize → thread/start(resume) → turn/start 推进状态机。
   * @param {object} message 解析后的 JSON-RPC 应答对象。
   * @returns {string[]|null} 转译后的 stream-json 行数组或 null。
   */
  response(message) {
    const id = message.id !== undefined && message.id !== null ? JSON.stringify(message.id) : "";
    const method = this.pending[id] || "";
    delete this.pending[id];
    let failure = "";
    if (message.error) {
      failure = typeof message.error.message === "string" ? message.error.message.trim() : "";
      if (failure === "") {
        failure = method + " failed";
      }
    }
    switch (method) {
      case "initialize": {
        if (failure !== "") {
          return this.fail("Codex app-server 初始化失败：" + failure);
        }
        this.write({ method: "initialized", params: {} });
        const params = {
          developerInstructions: this.opts.SystemPrompt,
          sandbox: "read-only",
          approvalPolicy: "never",
          cwd: path.join(this.opts.Root, "ws"),
          config: { bypass_hook_trust: true },
        };
        if (this.opts.Model !== "") {
          params.model = this.opts.Model;
        }
        if (this.opts.Workspace) {
          params.sandbox = "danger-full-access";
        }
        if (this.resume !== "") {
          params.threadId = this.resume;
          this.request("thread/resume", params);
        } else {
          this.request("thread/start", params);
        }
        break;
      }
      case "thread/start":
      case "thread/resume": {
        if (failure !== "") {
          if (method === "thread/resume") {
            // runAssistantCLI 通过此文案识别会话缺失。
            return this.fail("No conversation found with session ID: " + this.resume);
          }
          return this.fail(failure);
        }
        const threadObj = message.result && message.result.thread ? message.result.thread : {};
        this.threadID = typeof threadObj.id === "string" ? threadObj.id.trim() : "";
        if (!this.opts.ReviewOnly && codexConfigKeyRe.test(this.threadID)) {
          try {
            writeCodexThread(this.opts.Root, this.opts.SessionID, this.threadID);
          } catch (_) {
            return this.fail("无法保存 Codex 原生会话引用");
          }
        }
        this.turnPending = true;
        const input = [{ type: "text", text: this.opts.Prompt, text_elements: [] }];
        for (const imgPath of this.opts.ImagePaths || []) {
          input.push({ type: "localImage", path: imgPath });
        }
        this.request("turn/start", { threadId: this.threadID, input });
        return [codexLine({ type: "system", subtype: "init", session_id: this.threadID })];
      }
      case "turn/start": {
        if (failure !== "") {
          return this.fail(failure);
        }
        this.turnAccepted = true;
        const turnObj = message.result && message.result.turn ? message.result.turn : {};
        if (typeof turnObj.id === "string" && turnObj.id !== "") {
          this.turnID = turnObj.id;
        }
        break;
      }
    }
    return null;
  }

  /**
   * 处理 Codex app-server 推送的通知消息，转译文本/思考增量、条目事件、Token 用量与轮次结束事件。
   * @param {string} method 通知方法名。
   * @param {object} raw 通知参数对象。
   * @returns {string[]|null} 转译后的 stream-json 行数组或 null。
   */
  notification(method, raw) {
    const { firstNonEmpty } = require("./assistant_tasks.js"); // 尚未转写的同包文件，保留未来路径
    if (!raw || typeof raw !== "object") {
      return null;
    }
    const threadID = raw.threadId || "";
    if (threadID !== "" && threadID !== this.threadID) {
      return null;
    }
    const turn = raw.turn && typeof raw.turn === "object" ? raw.turn : {};
    const turnID = firstNonEmpty(raw.turnId || "", turn.id || "");
    if (method === "turn/started") {
      if (this.turnPending && this.turnID === "") {
        this.turnID = turnID;
      }
      return null;
    }
    if (method === "turn/completed" && this.turnAccepted && this.turnID === "") {
      this.turnID = turnID;
    }
    if (turnID !== "" && turnID !== this.turnID) {
      return null;
    }
    switch (method) {
      case "item/agentMessage/delta":
        return this.delta(raw.itemId || "", "text", raw.delta || "");
      case "item/reasoning/summaryTextDelta":
        return this.delta(`${raw.itemId || ""}#${raw.summaryIndex || 0}`, "thinking", raw.delta || "");
      case "item/reasoning/textDelta":
        return this.delta(`${raw.itemId || ""}#raw${raw.contentIndex || 0}`, "thinking", raw.delta || "");
      case "item/started":
        return this.item(raw.item || {}, false);
      case "item/completed":
        return this.item(raw.item || {}, true);
      case "thread/tokenUsage/updated":
        if (this.turnPending && raw.tokenUsage) {
          const last = new codexTokenUsage(raw.tokenUsage.last || {});
          const total = raw.tokenUsage.total ? new codexTokenUsage(raw.tokenUsage.total) : null;
          return this.collectUsage(last, total);
        }
        break;
      case "error":
        if (!raw.willRetry && raw.error && typeof raw.error.message === "string") {
          this.turnError = raw.error.message.trim();
        }
        break;
      case "turn/completed": {
        if (turn.status === "completed") {
          this.closeInput();
          return [
            ...(this.closeBlock() || []),
            codexLine({
              type: "result",
              result: this.lastMessage,
              is_error: false,
              usage: this.usage,
              session_id: this.threadID,
            }),
          ];
        }
        let message = this.turnError;
        if (turn.error && typeof turn.error.message === "string" && turn.error.message.trim() !== "") {
          message = turn.error.message.trim();
        }
        if (message === "") {
          message = "Codex turn " + (turn.status || "");
        }
        return this.fail(message);
      }
    }
    return null;
  }

  /**
   * 将增量文本写入指定内容块，若当前块不同则先关闭旧块并打开新块。
   * @param {string} key 内容块唯一键。
   * @param {string} kind 内容块类型（"text" 或 "thinking"）。
   * @param {string} text 增量文本。
   * @returns {string[]|null} 生成的 stream_event 行数组或 null。
   */
  delta(key, kind, text) {
    if (text === "") {
      return null;
    }
    const out = [];
    if (this.block !== key) {
      out.push(
        ...(this.closeBlock() || []),
        codexLine({
          type: "stream_event",
          event: { type: "content_block_start", content_block: { type: kind } },
        })
      );
      this.block = key;
    }
    const deltaObj =
      kind === "thinking"
        ? { type: "thinking_delta", thinking: text }
        : { type: "text_delta", text };
    out.push(
      codexLine({
        type: "stream_event",
        event: { type: "content_block_delta", delta: deltaObj },
      })
    );
    return out;
  }

  /**
   * 关闭当前打开的流式内容块。
   * @returns {string[]|null} content_block_stop 行数组；无打开块时返回 null。
   */
  closeBlock() {
    if (this.block === "") {
      return null;
    }
    this.block = "";
    return [codexLine({ type: "stream_event", event: { type: "content_block_stop" } })];
  }

  /**
   * 将 Codex item/started 或 item/completed 通知转译为 assistant / tool_use / tool_result 事件行。
   * @param {object} item Codex 条目对象。
   * @param {boolean} completed 是否已完成。
   * @returns {string[]|null} 转译后的事件行数组或 null。
   */
  item(item, completed) {
    const id = typeof item.id === "string" ? item.id.trim() : "";
    let name = "";
    let input = null;
    switch (item.type) {
      case "agentMessage":
        if (!completed || !(item.text || "").trim()) {
          return null;
        }
        this.lastMessage = item.text;
        return [...(this.closeBlock() || []), codexAssistantBlock({ type: "text", text: item.text })];
      case "reasoning": {
        // 无摘要的模型（如 DeepSeek）会返回原始推理文本。
        let text = Array.isArray(item.summary) ? item.summary.join("\n\n") : "";
        if (text.trim() === "") {
          text = Array.isArray(item.content) ? item.content.join("\n\n") : "";
        }
        if (!completed || text.trim() === "") {
          return null;
        }
        return [...(this.closeBlock() || []), codexAssistantBlock({ type: "thinking", thinking: text })];
      }
      case "mcpToolCall":
        name = "mcp__" + (item.server || "") + "__" + (item.tool || "");
        input = item.arguments !== undefined && item.arguments !== null ? item.arguments : {};
        break;
      case "commandExecution":
        name = "Bash";
        input = { command: item.command || "" };
        break;
      case "fileChange":
        name = "apply_patch";
        input = { changes: item.changes };
        break;
      case "webSearch":
        name = "WebSearch";
        input = { query: item.query || "" };
        break;
      default:
        return null;
    }
    if (id === "") {
      return null;
    }
    const out = [...(this.closeBlock() || [])];
    if (!this.started[id]) {
      this.started[id] = true;
      out.push(codexAssistantBlock({ type: "tool_use", id, name, input }));
    }
    if (completed) {
      const failed =
        item.status === "failed" ||
        item.status === "declined" ||
        (item.error !== undefined && item.error !== null) ||
        (typeof item.exitCode === "number" && item.exitCode !== 0);
      out.push(
        codexLine({
          type: "user",
          message: {
            content: [{ type: "tool_result", tool_use_id: id, is_error: failed, content: "" }],
          },
        })
      );
    }
    return out;
  }
}

// 挂载 assistant_codex_usage.js 中定义的用量汇总方法。
attachCodexUsageMethods(codexAppServer);

/**
 * 将任意对象序列化为单行 JSON 字符串。
 * @param {*} v 待序列化值。
 * @returns {string} JSON 字符串。
 */
function codexLine(v) {
  return JSON.stringify(v);
}

/**
 * 构造单内容块的 assistant 消息事件行。
 * @param {object} block 内容块对象（text / thinking / tool_use）。
 * @returns {string} JSON 字符串。
 */
function codexAssistantBlock(block) {
  return codexLine({ type: "assistant", message: { content: [block] } });
}

module.exports = {
  prepareAssistantCodexInvocation,
  codexAppServer,
  codexLine,
  codexAssistantBlock,
};
