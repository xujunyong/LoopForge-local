"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_engine_cli.go
 * 职责边界：定义助手 CLI 调用描述与准备选项，负责解析各引擎二进制路径、错误类型封装、
 * Claude Code CLI 调用参数与图片帧限制适配、Codex 防护钩子/MCP 参数拼装及线程 ID 持久化。
 */

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { Supports } = require("../managedcli/providers.js");
const { ReadInventory } = require("../managedcli/manifest.js");
const { IsAgentCLI, AgentCLIBinary, AgentCLIZCode } = require("../runtime/agent_cli.js");
const { OnDemandCLIPath, OnDemandInstallable } = require("../runtime/cli_ondemand.js");
const { CommandSpec, RunCredentials, BindClaudeCode } = require("../runtime/runtime.js");
const { PromptOnStdin, PromptFitsArgv } = require("../runtime/provider.js");
const { ClaudeLoginMaxInputLine } = require("../runtime/runner_login.js");

/**
 * 单次准备完成的对话 CLI 进程调用描述。
 */
class assistantCLIInvocation {
  /**
   * 构造 CLI 调用对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.command = init.command || new CommandSpec();
    this.credentials = init.credentials || new RunCredentials();
    this.sessionRef = init.sessionRef || "";
    this.translate = init.translate || null;
    this.resumeMissing = Boolean(init.resumeMissing);
    this.finish = init.finish || null;
  }
}

/**
 * 准备单个 CLI 引擎调用的输入选项。
 */
class assistantEngineInvocationOpts {
  /**
   * 构造引擎调用准备选项。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.Bin = init.Bin || "";
    this.Root = init.Root || "";
    this.Config = init.Config || "";
    this.Prompt = init.Prompt || "";
    this.Model = init.Model || "";
    this.Effort = init.Effort || "";
    this.SessionID = init.SessionID || "";
    this.SystemPrompt = init.SystemPrompt || "";
    this.ImagePaths = Array.isArray(init.ImagePaths) ? init.ImagePaths : [];
    this.ImageInput = Boolean(init.ImageInput);
    this.Resume = Boolean(init.Resume);
    this.Workspace = Boolean(init.Workspace);
    this.RunnerLogin = Boolean(init.RunnerLogin);
    this.ReviewOnly = Boolean(init.ReviewOnly);
    this.ReportOnly = Boolean(init.ReportOnly);
    this.User = init.User || {};
  }
}

/**
 * 返回指定引擎在会话根目录下对应的隐藏配置目录名。
 * @param {string} engine 引擎标识。
 * @returns {string} 目录名（.codex / .claude / .codebuddy）。
 */
function assistantEngineConfigDir(engine) {
  const { assistantEngineCodex, assistantEngineClaude } = require("./assistant_engines.js");
  switch (engine) {
    case assistantEngineCodex:
      return ".codex";
    case assistantEngineClaude:
      return ".claude";
    default:
      return ".codebuddy";
  }
}

/**
 * 全局 CLI 候选安装目录列表，在 PATH 与 ~/.local/bin 之后检查。
 */
const assistantCLIGlobalDirs = ["/usr/local/bin", "/usr/bin"];

const errAssistantCLIMissing = new Error("assistant CLI not installed");

/**
 * 表示服务器缺少目标助手 CLI 二进制文件的用户可读错误。
 */
class assistantCLIMissingError extends Error {
  /**
   * 构造 CLI 缺失错误。
   * @param {object} [init={}] 初始字段（engine、binary）。
   */
  constructor(init = {}) {
    const engine = init.engine || "";
    const binary = init.binary || "";
    const { assistantEngineLabel } = require("./assistant_engines.js");
    const label = assistantEngineLabel(engine);
    let msg;
    if (OnDemandInstallable(engine)) {
      msg = `${label}（${engine}）没有安装在当前服务器上。安装后即可在对话里使用。`;
    } else if (engine === AgentCLIZCode) {
      msg = "当前平台服务器未检测到 ZCode CLI。请管理员安装官方 ZCode CLI 并将 zcode 加入 PATH；使用 Docker 工作区时，也需在工作区镜像中预装。";
    } else {
      msg = `服务器没有安装 ${label}（${binary}）。请联系管理员安装后再使用。`;
    }
    super(msg);
    this.engine = engine;
    this.binary = binary;
  }

  /**
   * 判断是否匹配目标哨兵错误 errAssistantCLIMissing。
   * @param {Error} target 目标错误对象。
   * @returns {boolean} 是否匹配。
   */
  Is(target) {
    return target === errAssistantCLIMissing;
  }
}

/**
 * 表示非 CodeBuddy CLI 的 API Key 鉴权被拒绝错误，匹配 errAssistantCredentialRejected 以停止重试。
 */
class assistantCredentialError extends Error {
  /**
   * 构造凭据拒绝错误。
   * @param {object} [init={}] 初始字段（engine）。
   */
  constructor(init = {}) {
    const engine = init.engine || "";
    const { assistantEngineLabel } = require("./assistant_engines.js");
    const label = assistantEngineLabel(engine);
    super(`${label} 拒绝了你的 API Key（401/403），请在「设置」里检查 ${label} API Key 和 Base URL`);
    this.engine = engine;
  }

  /**
   * 判断是否匹配目标哨兵错误 errAssistantCredentialRejected。
   * @param {Error} target 目标错误对象。
   * @returns {boolean} 是否匹配。
   */
  Is(target) {
    const { errAssistantCredentialRejected } = require("./assistant_cli.js"); // 尚未转写的同包文件，保留未来路径
    return target === errAssistantCredentialRejected;
  }
}

/**
 * 构造执行机器本机登录态失效或过期的提示错误。
 * @param {string} engine 引擎标识。
 * @returns {Error} 错误对象。
 */
function assistantRunnerLoginError(engine) {
  const { assistantEngineLabel } = require("./assistant_engines.js");
  return new Error(`执行机器上的 ${assistantEngineLabel(engine)} 本机登录态无效或已过期，请检查 Runner 账户的 CLI 登录`);
}

const assistantAuthFailureRe = /\b(401|403)\b|unauthorized|invalid api key|invalid x-api-key|authentication_error|incorrect api key/i;

/**
 * 检测文本中是否包含常见的鉴权失败特征。
 * @param {string} text 待检查文本。
 * @returns {boolean} 是否命中鉴权失败特征。
 */
function assistantAuthFailureText(text) {
  return assistantAuthFailureRe.test(text || "");
}

/**
 * 按顺序（显式环境变量覆盖 → 受管清单 → PATH → 常见安装目录 → 按需安装目录）定位助手 CLI 可执行文件。
 * @param {string} engine 引擎标识。
 * @returns {string} 可执行文件完整路径；未找到时抛出 assistantCLIMissingError 或底层错误。
 */
function resolveAssistantEngineBin(engine) {
  const { assistantEngineCodeBuddy, assistantEngineClaude } = require("./assistant_engines.js");
  const { resolveCodeBuddyBin, fileExecutable } = require("./assistant_cli.js"); // 尚未转写的同包文件，保留未来路径

  if (engine === assistantEngineCodeBuddy) {
    try {
      return resolveCodeBuddyBin();
    } catch (err) {
      if (err && (err.message.includes("未找到") || err.message.includes("尚未安装"))) {
        throw new assistantCLIMissingError({ engine, binary: "codebuddy" });
      }
      throw err;
    }
  }
  let binary = "codex";
  let override = "AGENTFLOW_CODEX_BIN";
  let managed = "codex";
  if (engine === assistantEngineClaude) {
    binary = "claude";
    override = "AGENTFLOW_CLAUDE_BIN";
    managed = "claude-code";
  } else if (IsAgentCLI(engine)) {
    binary = AgentCLIBinary(engine);
    override = "AGENTFLOW_" + engine.replace(/-/g, "_").toUpperCase() + "_BIN";
    managed = engine;
  }
  const overridePath = (process.env[override] || "").trim();
  if (overridePath !== "" && fileExecutable(overridePath)) {
    return overridePath;
  }
  const managedRoot = (process.env.AGENTFLOW_MANAGED_CLI_ROOT || "").trim();
  if (managedRoot !== "" && Supports(managed)) {
    try {
      const inventory = ReadInventory(managedRoot);
      const [foundPath, ok] = inventory.BinaryFor(managed);
      if (ok) {
        return foundPath;
      }
    } catch (_) {
      // 忽略受管清单读取失败，继续尝试 PATH
    }
  }
  try {
    const lookupCmd = process.platform === "win32" ? "where" : "which";
    const resolved = execFileSync(lookupCmd, [binary], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split(/\r?\n/)[0]
      .trim();
    if (resolved !== "") {
      return resolved;
    }
  } catch (_) {
    // PATH 未命中，继续检查常见目录
  }
  let home = "";
  try {
    home = os.homedir();
  } catch (_) {
    home = "";
  }
  if (home.trim() === "") {
    home = "/root";
  }
  const candidates = [path.join(home, ".local", "bin", binary)];
  for (const dir of assistantCLIGlobalDirs) {
    candidates.push(path.join(dir, binary));
  }
  for (const candidate of candidates) {
    if (fileExecutable(candidate)) {
      return candidate;
    }
  }
  const [onDemandPath, ok] = OnDemandCLIPath(engine);
  if (ok) {
    return onDemandPath;
  }
  throw new assistantCLIMissingError({ engine, binary });
}

const claudeAssistantDisallowedTools =
  "Bash,PowerShell,Monitor,Write,Edit,MultiEdit,NotebookEdit,WebFetch,WebSearch,KillShell,CronCreate,CronList,CronDelete,EnterWorktree,ExitWorktree,Workflow,ScheduleWakeup,DesignSync,RemoteTrigger,PushNotification";

/**
 * 将平台会话 ID 稳定映射为 Claude Code 要求的 UUID v4 格式，确保 --resume 可定位同一转录。
 * @param {string} id 平台会话 ID。
 * @returns {string} UUID 字符串。
 */
function assistantClaudeSessionID(id) {
  const sum = crypto.createHash("sha256").update("agentflow-assistant/" + id, "utf8").digest();
  sum[6] = (sum[6] & 0x0f) | 0x40;
  sum[8] = (sum[8] & 0x3f) | 0x80;
  const h = sum.subarray(0, 16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * 读取会话 MCP 配置文件中的 mcpServers 映射。
 * @param {string} configPath MCP 配置文件路径。
 * @returns {object} mcpServers 映射对象；读取或解析失败时抛出错误。
 */
function readAssistantMCPServers(configPath) {
  const data = fs.readFileSync(configPath, "utf8");
  const config = JSON.parse(data);
  return (config && config.mcpServers) || {};
}

/**
 * 准备单轮 Claude Code CLI 的调用命令、MCP/权限配置文件与图片流式输入。
 * @param {assistantEngineInvocationOpts} o 调用准备选项。
 * @returns {assistantCLIInvocation} 准备完成的 CLI 调用对象；读写或编码失败时抛出错误。
 */
function prepareAssistantClaudeInvocation(o) {
  const { nativeAssistantUnlimitedTurns } = require("./assistant_cli.js"); // 尚未转写的同包文件，保留未来路径
  const servers = readAssistantMCPServers(o.Config);
  // Claude Code 不接受 CodeBuddy 的单工具 defer_loading 扩展字段。
  for (const server of Object.values(servers || {})) {
    if (server && typeof server === "object") {
      delete server.tools;
    }
  }
  const mcpPath = path.join(o.Root, "claude-mcp.json");
  const settingsPath = path.join(o.Root, "claude-settings.json");
  const mcp = JSON.stringify({ mcpServers: servers });
  const settingsDoc = o.Workspace
    ? {}
    : { permissions: { deny: claudeAssistantDisallowedTools.split(",") } };
  const settings = JSON.stringify(settingsDoc);
  fs.writeFileSync(mcpPath, mcp, { mode: 0o600 });
  fs.writeFileSync(settingsPath, settings, { mode: 0o600 });
  const sessionID = assistantClaudeSessionID(o.SessionID);
  let maxTurns = nativeAssistantUnlimitedTurns;
  let settingSources = "user";
  if (o.ReviewOnly) {
    maxTurns = "1";
    settingSources = "";
  }
  const argv = [
    o.Bin,
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--max-turns",
    maxTurns,
    "--system-prompt",
    o.SystemPrompt,
    "--mcp-config",
    mcpPath,
    "--strict-mcp-config",
    "--settings",
    settingsPath,
    "--setting-sources",
    settingSources,
    "--permission-mode",
    "bypassPermissions",
  ];
  if (o.Model !== "") {
    argv.push("--model", o.Model);
  }
  if (!o.Workspace) {
    argv.push("--disallowedTools", claudeAssistantDisallowedTools);
  }
  const effort = (o.Effort || "").trim();
  if (effort !== "") {
    argv.push("--effort", effort);
  }
  if (o.ReviewOnly || o.ReportOnly) {
    argv.push("--tools", "", "--no-session-persistence");
  }
  if (o.Resume) {
    argv.push("--resume", sessionID);
  } else {
    argv.push("--session-id", sessionID);
  }
  // --disallowedTools 为可变参数，需在提示词前使用 "--" 终止选项解析。
  argv.push("--", o.Prompt);
  let command = new CommandSpec({
    Argv: argv,
    Provider: "claude-code",
    CredentialBindings: [BindClaudeCode],
  });
  if (o.ImagePaths && o.ImagePaths.length > 0) {
    const frameLimit = o.RunnerLogin ? ClaudeLoginMaxInputLine : 0;
    command = withAssistantStreamImageInput(command, o.Prompt, o.ImagePaths, frameLimit);
  }
  command = PromptOnStdin(command, o.Prompt);
  return new assistantCLIInvocation({
    command: command.WithClaudeBypassAccepted(),
    credentials: new RunCredentials({ ClaudeCode: o.User }),
    sessionRef: sessionID,
  });
}

/**
 * 为命令附加基于 stream-json stdin 的图片输入，并在受限桥接模式下封装降级适配对象。
 * @param {CommandSpec} command 命令规范对象。
 * @param {string} prompt 文本提示词。
 * @param {string[]} imagePaths 图片本地路径列表。
 * @param {number} frameLimit 单帧字节上限（0 表示无限制）。
 * @returns {CommandSpec} 更新后的命令规范对象；编码失败或超限时抛出错误。
 */
function withAssistantStreamImageInput(command, prompt, imagePaths, frameLimit) {
  const { assistantStreamImageInput, appendNativeArgs } = require("./assistant_cli.js"); // 尚未转写的同包文件，保留未来路径
  const input = assistantStreamImageInput(prompt, imagePaths);
  const positional = command.Argv;
  // 替换末尾位置提示词参数，保留 "--" 分隔符。
  command.Argv = appendNativeArgs(positional.slice(0, positional.length - 1), "--input-format", "stream-json");
  command.Stdin = input;
  if (frameLimit === 0) {
    return command;
  }
  const limited = new assistantLimitedImageInput({
    buffer: input,
    limit: frameLimit,
    prompt,
    positional,
  });
  command.Stdin = limited;
  return limited.fit(command, "", "");
}

/**
 * 面向受管 Claude 登录桥接器的限长图片输入缓冲区包装器，支持在路径重映射超限时回退到位置参数或纯文本帧。
 */
class assistantLimitedImageInput {
  /**
   * 构造限长图片输入包装器。
   * @param {object} [init={}] 初始字段（buffer、limit、prompt、positional）。
   */
  constructor(init = {}) {
    this.buffer = init.buffer || Buffer.alloc(0);
    this.limit = init.limit || 0;
    this.prompt = init.prompt || "";
    this.positional = Array.isArray(init.positional) ? init.positional : [];
  }

  /**
   * 返回底层缓冲区的字节数据。
   * @returns {Buffer} 字节缓冲区。
   */
  Bytes() {
    if (Buffer.isBuffer(this.buffer)) {
      return this.buffer;
    }
    if (this.buffer && typeof this.buffer.Bytes === "function") {
      return this.buffer.Bytes();
    }
    return Buffer.from(String(this.buffer || ""), "utf8");
  }

  /**
   * 在路径重映射后检查帧长度是否在登录桥接器限制内，超限时回退为位置参数或纯文本 stream-json。
   * @param {CommandSpec} command 命令规范对象。
   * @param {string} source 重映射源路径前缀。
   * @param {string} target 重映射目标路径前缀。
   * @returns {CommandSpec} 适配后的命令规范对象；仍超限时抛出错误。
   */
  fit(command, source, target) {
    const { assistantStreamImageInput } = require("./assistant_cli.js"); // 尚未转写的同包文件，保留未来路径
    const delta = Buffer.byteLength(target, "utf8") - Buffer.byteLength(source, "utf8");
    const remappedSize = (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data || ""), "utf8");
      if (source === "" || target === "" || delta === 0) {
        return buf.length;
      }
      let count = 0;
      let idx = 0;
      const needle = Buffer.from(source, "utf8");
      while ((idx = buf.indexOf(needle, idx)) !== -1) {
        count++;
        idx += needle.length;
      }
      return buf.length + count * delta;
    };
    if (remappedSize(this.Bytes()) < this.limit) {
      return command;
    }
    // 提示词本身已包含暂存图片路径，CLI 可直接读取文件。
    if (PromptFitsArgv(remappedSize(Buffer.from(this.prompt, "utf8")))) {
      command.Argv = this.positional;
      command.Stdin = null;
      return command;
    }
    // 超长提示词仍需通过 stdin 的 stream-json 传入登录桥接器。
    const text = assistantStreamImageInput(this.prompt, null);
    const textBytes = Buffer.isBuffer(text) ? text : (typeof text.Bytes === "function" ? text.Bytes() : Buffer.from(String(text || ""), "utf8"));
    if (remappedSize(textBytes) >= this.limit) {
      throw new Error("Claude Code 输入超过限制");
    }
    command.Stdin = text;
    return command;
  }
}

const codexAssistantDisabledFeatures = [
  "shell_tool",
  "unified_exec",
  "apply_patch_freeform",
  "multi_agent",
  "multi_agent_v2",
  "js_repl",
  "code_mode",
  "apps",
  "plugins",
  "memories",
  "image_generation",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "in_app_browser",
  "tool_suggest",
  "skill_search",
  "view_image",
  "goals",
  "collab",
  "sleep_tool",
  "worktrees",
];

/**
 * 构造 Codex 平台 PreToolUse 拒绝钩子的命令行配置参数。
 * @param {string} guardPath 防护脚本本地路径。
 * @returns {string[]} 命令行参数切片。
 */
function codexAssistantGuardArgs(guardPath) {
  const command = "python3 " + JSON.stringify(guardPath);
  const hook = `hooks.PreToolUse=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=5}]}]`;
  return ["-c", "features.hooks=true", "-c", hook];
}

const codexConfigKeyRe = /^[A-Za-z0-9_-]+$/;

/**
 * 将会话 MCP 服务器映射转换为 Codex 命令行 -c 配置参数列表。
 * @param {object} servers MCP 服务器映射对象。
 * @returns {string[]} 命令行参数数组。
 */
function codexAssistantMCPArgs(servers) {
  const { agentToolSessionMCPStartupWait } = require("./agent_tool_gateway.js");
  const ids = [];
  for (const id of Object.keys(servers || {})) {
    if (codexConfigKeyRe.test(id)) {
      ids.push(id);
    }
  }
  ids.sort();
  const args = [];
  for (const id of ids) {
    const server = servers[id] || {};
    const prefix = "mcp_servers." + id + ".";
    if (typeof server.url === "string" && server.url.trim() !== "") {
      args.push("-c", prefix + "url=" + JSON.stringify(server.url));
    } else if (typeof server.command === "string" && server.command.trim() !== "") {
      args.push("-c", prefix + "command=" + JSON.stringify(server.command));
      if (Array.isArray(server.args) && server.args.length > 0) {
        const parts = server.args.map((value) => JSON.stringify(String(value)));
        args.push("-c", prefix + "args=[" + parts.join(",") + "]");
      }
    } else {
      continue;
    }
    // 会话网关在应答前会枚举上游工具，适当放宽启动超时并交由平台网关执行审批策略。
    const startupSec = Math.trunc(agentToolSessionMCPStartupWait / 1000);
    args.push(
      "-c",
      prefix + "startup_timeout_sec=" + String(startupSec),
      "-c",
      prefix + "tool_timeout_sec=600",
      "-c",
      prefix + 'default_tools_approval_mode="approve"'
    );
  }
  return args;
}

/**
 * 返回会话根目录下的 codex-threads.json 文件路径。
 * @param {string} root 会话工作根目录。
 * @returns {string} 线程映射文件路径。
 */
function codexThreadsPath(root) {
  return path.join(root, "codex-threads.json");
}

/**
 * 读取指定会话 ID 对应的 Codex 原生 thread ID。
 * @param {string} root 会话工作根目录。
 * @param {string} sessionID 平台会话 ID。
 * @returns {string} Codex thread ID；不存在时返回空字符串。
 */
function readCodexThread(root, sessionID) {
  let threads = {};
  try {
    const data = fs.readFileSync(codexThreadsPath(root), "utf8");
    const parsed = JSON.parse(data);
    if (parsed && typeof parsed === "object") {
      threads = parsed;
    }
  } catch (_) {
    // 文件不存在或损坏时视为空映射
  }
  return threads[sessionID] || "";
}

/**
 * 将平台会话 ID 对应的 Codex 原生 thread ID 写入 codex-threads.json。
 * @param {string} root 会话工作根目录。
 * @param {string} sessionID 平台会话 ID。
 * @param {string} threadID Codex thread ID。
 * @returns {void} 无返回值；写入失败时抛出错误。
 */
function writeCodexThread(root, sessionID, threadID) {
  let threads = {};
  try {
    const data = fs.readFileSync(codexThreadsPath(root), "utf8");
    const parsed = JSON.parse(data);
    if (parsed && typeof parsed === "object") {
      threads = parsed;
    }
  } catch (_) {
    // 文件不存在时新建映射
  }
  threads[sessionID] = threadID;
  fs.writeFileSync(codexThreadsPath(root), JSON.stringify(threads), { mode: 0o600 });
}

const errAssistantEngineUnsupported = new Error("此调用未启用 CLI 会话或单次模型调用模式");

module.exports = {
  assistantCLIInvocation,
  assistantEngineInvocationOpts,
  assistantEngineConfigDir,
  resolveAssistantEngineBin,
  assistantCLIGlobalDirs,
  errAssistantCLIMissing,
  assistantCLIMissingError,
  assistantCredentialError,
  assistantRunnerLoginError,
  assistantAuthFailureRe,
  assistantAuthFailureText,
  claudeAssistantDisallowedTools,
  assistantClaudeSessionID,
  readAssistantMCPServers,
  prepareAssistantClaudeInvocation,
  withAssistantStreamImageInput,
  assistantLimitedImageInput,
  codexAssistantDisabledFeatures,
  codexAssistantGuardArgs,
  codexConfigKeyRe,
  codexAssistantMCPArgs,
  codexThreadsPath,
  readCodexThread,
  writeCodexThread,
  errAssistantEngineUnsupported,
};
