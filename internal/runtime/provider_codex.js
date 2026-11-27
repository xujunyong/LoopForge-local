"use strict";

/**
 * @file internal/runtime/provider_codex.js
 * @description 对应 Go 源文件 `internal/runtime/provider_codex.go`。
 * 实现 Codex 执行器的 Provider 适配，负责通过 `-c` 配置覆盖物化开发指令、技能路径、MCP 服务与钩子配置，
 * 构造无头执行命令行与沙箱模式覆盖、注入进程沙箱隔离环境变量，以及绑定 Codex JSONL 协议适配器。
 *
 * Go -> JS 语法与结构差异说明：
 * - `codexProvider` 单嵌入 `baseProvider`，按规范使用 ES 类继承 `extends baseProvider`。
 * - `in` 为 JS 保留字，`Prepare` 参数局部改名为 `inv`。
 * - Go `strconv.Quote` 在本文件中以 `JSON.stringify` 等价表达双引号转义字符串。
 */

const {
  baseProvider,
  SandboxRequirements,
  buildProviderArgs,
  positionalPrompt,
} = require("./provider.js");
const { makeProtocolAdapter, protocolCodex } = require("./protocol.js");
const { codexHookConfigArgs } = require("./hooks.js");
const { CommandSpec, BindCodex, BindGit, BindMCP } = require("./runtime.js"); // 待翻译
const { hasArg } = require("./runner.js");
const { safeID } = require("./identifier.js");
const { MCPRuntimeWorkingDirectory } = require("./mcp_provision.js");
const { resolveMap } = require("./materialize.js");

/**
 * Codex 执行器 Provider。
 * 对应 Go `codexProvider`。
 */
class codexProvider extends baseProvider {
  /**
   * 构造 Codex Provider 实例。
   *
   * @param {object} [init={}] - 透传给 `baseProvider` 的初始化字段。
   */
  constructor(init = {}) {
    super(init);
  }

  /**
   * 返回当前 Provider 的执行器类型标识 `"codex"`。
   *
   * @returns {string} 固定返回 `"codex"`。
   */
  Kind() {
    return "codex";
  }

  /**
   * 将系统指令、技能目录、MCP 服务及钩子定义渲染为 Codex `-c` 配置参数并追加至编译结果。
   *
   * @param {object} ctx - 物化上下文（`providerMaterializeContext`）。
   * @returns {void} 无返回值。
   */
  Materialize(ctx) {
    const instructions = Buffer.isBuffer(ctx.Content) ? ctx.Content.toString("utf8") : String(ctx.Content ?? "");
    ctx.Compiled.Args.push(...codexConfigArgs(instructions, ctx.SkillPaths, ctx.MCPServers));
    ctx.Compiled.Args.push(...codexHookConfigArgs(ctx.Compiled.Hooks));
  }

  /**
   * 构造 Codex 执行命令行规格：按顺序注入推理力度、钩子信任绕过、外层沙箱模式与 `resume` 子命令。
   *
   * @param {object} inv - 调用入参（`providerInvocation`，对应 Go 原参数名 `in`）。
   * @returns {CommandSpec} 构建完成的命令规格。
   */
  Prepare(inv) {
    let argv = buildProviderArgs(inv);
    argv = dropCodexResumeArgs(argv);
    // exec 选项必须位于 `resume` 子命令之前，因此思考力度配置在此处追加。
    const effort = (inv.Executor.Effort ?? "").trim();
    if (effort !== "" && !codexHasReasoningEffort(argv)) {
      argv.push("-c", "model_reasoning_effort=" + JSON.stringify(effort));
    }
    if ((inv.Compiled.Hooks ?? []).length > 0 && !hasArg(argv, "--dangerously-bypass-hook-trust")) {
      argv.push("--dangerously-bypass-hook-trust");
    }
    // 私有 CODEX_HOME 负责隔离宿主登录与配置；在 docker/bwrap 内层需关闭 Codex 自带嵌套沙箱。
    if (inv.Driver === "docker" || inv.Driver === "bwrap") {
      argv = withCodexSandboxMode(argv, "danger-full-access");
    }
    const sessionID = (inv.Options.ResumeSessionID ?? "").trim();
    if (sessionID !== "") {
      // `resume` 是 `codex exec` 的子命令，所有 exec 选项必须在其之前。
      argv.push("resume", sessionID);
    }
    return new CommandSpec({
      Argv: [...argv, positionalPrompt(inv)],
      Provider: "codex",
      CredentialBindings: [BindCodex, BindGit, BindMCP],
      PrivateHome: true,
    });
  }

  /**
   * 创建 Codex 使用的 JSONL 流式协议适配器。
   *
   * @param {object} ex - 执行器定义（`domain.ExecutorDefinition`）。
   * @param {((event: object) => void) | null} sink - 遥测事件接收回调。
   * @returns {object} 协议适配器实例（`protocolAdapter`）。
   */
  Protocol(ex, sink) {
    return makeProtocolAdapter(ex, sink, protocolCodex, "codex-jsonl-v1");
  }

  /**
   * 声明 Codex 需要独立私有 HOME 目录。
   *
   * @returns {SandboxRequirements} 沙箱需求对象。
   */
  SandboxRequirements() {
    return new SandboxRequirements({ PrivateHome: true });
  }
}

/**
 * 从参数列表中移除首次出现的 `resume` 子命令及其紧随的会话 ID 参数。
 *
 * @param {string[]} argv - 原始命令行参数数组。
 * @returns {string[]} 移除 `resume` 后的参数数组。
 */
function dropCodexResumeArgs(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "resume") {
      continue;
    }
    let end = i + 1;
    if (end < argv.length) {
      end++;
    }
    return [...argv.slice(0, i), ...argv.slice(end)];
  }
  return argv;
}

/**
 * 移除参数中原有的 `--sandbox` / `-s` 选项，并在末尾统一追加指定的沙箱模式。
 *
 * @param {string[]} argv - 原始命令行参数数组。
 * @param {string} mode - 目标沙箱模式名称（如 `"danger-full-access"`）。
 * @returns {string[]} 更新沙箱模式后的参数数组。
 */
function withCodexSandboxMode(argv, mode) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--sandbox" || arg === "-s") {
      i++;
    } else if (arg.startsWith("--sandbox=")) {
      // 跳过内联形式 --sandbox=...
    } else {
      out.push(arg);
    }
  }
  out.push("--sandbox", mode);
  return out;
}

/**
 * 检查命令行参数中是否已经包含 `model_reasoning_effort` 配置覆盖。
 *
 * @param {string[]} argv - 命令行参数数组。
 * @returns {boolean} 已包含返回 `true`，否则返回 `false`。
 */
function codexHasReasoningEffort(argv) {
  for (const arg of argv) {
    if (arg.includes("model_reasoning_effort")) {
      return true;
    }
  }
  return false;
}

/**
 * 将进程沙箱的非敏感隔离环境变量通过 `-c shell_environment_policy.set.<KEY>=...` 注入到 Codex 子进程参数中
 * （插入在末尾位置提示词之前）。因为 `inherit="core"` 仅保留 PATH/HOME/USER/SHELL/TERM/LANG，
 * ZDOTDIR 等隔离变量必须由此显式透传。
 *
 * @param {string[]} argv - 原始命令行参数数组（末尾为位置提示词）。
 * @param {Record<string, string>} overlay - 沙箱隔离环境变量映射表。
 * @returns {string[]} 注入隔离变量后的命令行参数数组。
 */
function withCodexIsolationEnv(argv, overlay) {
  if (!argv || argv.length === 0 || !overlay || Object.keys(overlay).length === 0) {
    return argv;
  }
  const keys = [];
  for (const [key, value] of Object.entries(overlay)) {
    if (!codexIsolationEnvKey(key) || (value ?? "").trim() === "") {
      continue;
    }
    keys.push(key);
  }
  if (keys.length === 0) {
    return argv;
  }
  keys.sort();
  const extra = [];
  for (const key of keys) {
    extra.push("-c", "shell_environment_policy.set." + key + "=" + JSON.stringify(overlay[key]));
  }
  return [...argv.slice(0, argv.length - 1), ...extra, argv[argv.length - 1]];
}

/**
 * 判断某个环境变量名是否允许通过 Codex `shell_environment_policy.set.*` 透传给工具子进程；
 * 拒绝含敏感词（KEY/TOKEN/SECRET/PASSWORD/AUTHORIZATION）或 CODEBUDDY_/GIT_/SSH_ 前缀的变量，
 * 但放行非敏感边界变量 `GIT_CEILING_DIRECTORIES`。
 *
 * @param {string} key - 环境变量名。
 * @returns {boolean} 允许透传返回 `true`，否则返回 `false`。
 */
function codexIsolationEnvKey(key) {
  key = (key ?? "").trim();
  if (key === "") {
    return false;
  }
  const upper = key.toUpperCase();
  if (upper === "GIT_CEILING_DIRECTORIES") {
    return true; // 非敏感的工作区边界变量，工具 Shell 需要使用
  }
  for (const needle of ["KEY", "TOKEN", "SECRET", "PASSWORD", "AUTHORIZATION"]) {
    if (upper.includes(needle)) {
      return false;
    }
  }
  if (upper.startsWith("CODEBUDDY_") || upper.startsWith("GIT_") || upper.startsWith("SSH_")) {
    return false;
  }
  return true;
}

/**
 * 将系统指令、技能路径列表及 MCP 服务列表渲染为 Codex `-c` 配置参数数组。
 *
 * @param {string} instructions - 开发者/系统指令正文。
 * @param {string[]} skillPaths - 技能目录路径列表。
 * @param {object[]} servers - MCP 服务定义列表（`domain.MCPServerDefinition[]`）。
 * @returns {string[]} 渲染后的 `-c` 参数数组。
 */
function codexConfigArgs(instructions, skillPaths, servers) {
  const args = [
    "-c",
    "developer_instructions=" + JSON.stringify(instructions),
    // core 仅保留 PATH/HOME/USER/SHELL/TERM/LANG，隔离变量在 Exec 阶段通过 set.* 重新注入。
    "-c",
    'shell_environment_policy.inherit="core"',
  ];
  if ((skillPaths ?? []).length > 0) {
    const entries = [];
    for (const skillPath of skillPaths) {
      entries.push(`{ path = ${JSON.stringify(skillPath)}, enabled = true }`);
    }
    args.push("-c", "skills.config=[" + entries.join(", ") + "]");
  }
  for (const m of servers ?? []) {
    args.push(...codexMCPServerArgs(m));
  }
  return args;
}

/**
 * 将单个 MCP 服务定义渲染为 Codex `-c mcp_servers.<id>.*` 覆盖参数；
 * 环境变量按字典序排序以保证参数顺序确定。
 *
 * @param {object} m - 单个 MCP 服务定义（`domain.MCPServerDefinition`）。
 * @returns {string[]} 该 MCP 服务对应的 `-c` 参数数组。
 */
function codexMCPServerArgs(m) {
  const args = [];
  const prefix = "mcp_servers." + safeID(m.ID) + ".";
  if (m.Transport === "http") {
    args.push("-c", prefix + "url=" + JSON.stringify(m.URL));
  } else {
    args.push("-c", prefix + "command=" + JSON.stringify(m.Command));
    const cwd = MCPRuntimeWorkingDirectory(m);
    if (cwd !== "") {
      args.push("-c", prefix + "cwd=" + JSON.stringify(cwd));
    }
    if ((m.Args ?? []).length > 0) {
      const parts = m.Args.map((value) => JSON.stringify(value));
      args.push("-c", prefix + "args=[" + parts.join(",") + "]");
    }
    const env = resolveMap(m.Environment);
    const envKeys = Object.keys(env ?? {});
    if (envKeys.length > 0) {
      envKeys.sort();
      const pairs = envKeys.map((key) => `${key} = ${JSON.stringify(env[key])}`);
      args.push("-c", prefix + "env={ " + pairs.join(", ") + " }");
    }
  }
  if (m.TimeoutSec > 0) {
    args.push("-c", `${prefix}tool_timeout_sec=${m.TimeoutSec}.0`);
  }
  return args;
}

module.exports = {
  codexProvider,
  dropCodexResumeArgs,
  withCodexSandboxMode,
  codexHasReasoningEffort,
  withCodexIsolationEnv,
  codexIsolationEnvKey,
  codexConfigArgs,
  codexMCPServerArgs,
};
