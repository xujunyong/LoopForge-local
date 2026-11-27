"use strict";

/**
 * @file internal/runtime/provider_claude.js
 * @description 对应 Go 源文件 `internal/runtime/provider_claude.go`。
 * 实现 Claude Code 执行器的 Provider 适配，负责物化插件清单与钩子配置、构造隔离宿主项目配置的
 * 命令行参数与凭据绑定、绑定 Anthropic 流式协议适配器及声明沙箱需求。
 *
 * Go -> JS 语法与结构差异说明：
 * - `claudeProvider` 单嵌入 `baseProvider`，按规范使用 ES 类继承 `extends baseProvider`。
 * - `in` 为 JS 保留字，`Prepare` 参数局部改名为 `inv`。
 * - `os.Geteuid()` 在 Node.js 中通过 `process.geteuid` 调用（非 POSIX 平台不存在时按非 root 处理）。
 */

const fs = require("fs");
const path = require("path");
const {
  baseProvider,
  SandboxRequirements,
  buildProviderArgs,
  appendEffortArgs,
  positionalPrompt,
} = require("./provider.js");
const { makeProtocolAdapter, protocolAnthropic } = require("./protocol.js");
const { CommandSpec, BindClaudeCode, BindGit, BindMCP } = require("./runtime.js"); // 待翻译
const { writeHookSettings } = require("./hooks.js");
const { replaceRelativeSymlink } = require("./materialize.js");
const { hasArg, dropArgWithValue } = require("./runner.js");

/**
 * Claude Code 执行器 Provider。
 * 对应 Go `claudeProvider`。
 */
class claudeProvider extends baseProvider {
  /**
   * 构造 Claude Code Provider 实例。
   *
   * @param {object} [init={}] - 透传给 `baseProvider` 的初始化字段。
   */
  constructor(init = {}) {
    super(init);
  }

  /**
   * 返回当前 Provider 的执行器类型标识 `"claude-code"`。
   *
   * @returns {string} 固定返回 `"claude-code"`。
   */
  Kind() {
    return "claude-code";
  }

  /**
   * 物化 Claude Code 运行所需的插件清单、MCP 配置、系统提示词与钩子设置，并追加对应 CLI 参数。
   *
   * @param {object} ctx - 物化上下文（`providerMaterializeContext`）。
   * @returns {void} 无返回值；文件写入或软链接创建失败时抛出 `Error`。
   */
  Materialize(ctx) {
    materializeClaudePlugin(ctx);
    ctx.Compiled.Args.push(
      "--mcp-config",
      path.join(ctx.AgentRel, "mcp.json").replaceAll("\\", "/"),
      "--setting-sources",
      "user",
      "--system-prompt-file",
      path.join(ctx.AgentRel, "agent-system.md").replaceAll("\\", "/")
    );
    if ((ctx.Compiled.Hooks ?? []).length > 0) {
      const settingsPath = path.join(ctx.ConfigRoot, "claude-settings.json");
      writeHookSettings(ctx.Workspace, settingsPath, ctx.Compiled.Hooks);
      ctx.Compiled.Args.push(
        "--settings",
        path.join(".agentflow", "config", ctx.AgentID, "claude-settings.json").replaceAll("\\", "/")
      );
    }
    if ((ctx.Assets.Skills ?? []).length > 0) {
      ctx.Compiled.Args.push("--plugin-dir", ctx.AgentRel.replaceAll("\\", "/"));
    }
  }

  /**
   * 构造 Claude Code 无头执行所需的命令行参数、凭据绑定及沙箱环境变量。
   *
   * @param {object} inv - 调用入参（`providerInvocation`，对应 Go 原参数名 `in`）。
   * @returns {CommandSpec} 构建完成的命令规格。
   */
  Prepare(inv) {
    let argv = buildProviderArgs(inv);
    argv = dropArgWithValue(argv, "--resume");
    argv = isolateClaudeFlags(argv, path.join(inv.Compiled.AgentRoot, "agent-system.md").replaceAll("\\", "/"));
    argv = appendEffortArgs(argv, inv.Executor.Effort);
    // 无人值守节点需要写文件并调用 submit_gate_result；dontAsk 会拒绝所有未显式放行的工具。
    argv = [...dropArgWithValue(argv, "--permission-mode"), "--permission-mode", "bypassPermissions"];
    // 较新版本的 Claude Code 在 print 模式输出 stream-json 时要求同时传入 --verbose。
    if ((hasArg(argv, "-p") || hasArg(argv, "--print")) && !hasArg(argv, "--verbose")) {
      argv.push("--verbose");
    }
    if (inv.Driver === "local" && !hasArg(argv, "--strict-mcp-config")) {
      argv.push("--strict-mcp-config");
    }
    if (inv.Compiled.HasSkills) {
      argv.push("--plugin-dir", inv.Compiled.AgentRoot);
    }
    const sessionID = (inv.Options.ResumeSessionID ?? "").trim();
    if (sessionID !== "") {
      argv.push("--resume", sessionID);
    }
    const spec = new CommandSpec({
      Argv: [...argv, positionalPrompt(inv)],
      Provider: "claude-code",
      CredentialBindings: [BindClaudeCode, BindGit, BindMCP],
      PrivateHome: true,
    });
    const isRoot = typeof process.geteuid === "function" && process.geteuid() === 0;
    if (inv.Driver === "docker" || inv.Driver === "bwrap" || inv.Driver === "seatbelt" || isRoot) {
      // root 进程下 Claude Code 拒绝 bypassPermissions，除非声明外层已有沙箱隔离边界。
      spec.environment = { IS_SANDBOX: "1" };
    }
    return spec;
  }

  /**
   * 创建 Claude Code 使用的 Anthropic 流式协议适配器。
   *
   * @param {object} ex - 执行器定义（`domain.ExecutorDefinition`）。
   * @param {((event: object) => void) | null} sink - 遥测事件接收回调。
   * @returns {object} 协议适配器实例（`protocolAdapter`）。
   */
  Protocol(ex, sink) {
    return makeProtocolAdapter(ex, sink, protocolAnthropic, "anthropic-stream-v1");
  }

  /**
   * 声明 Claude Code 需要独立私有 HOME 目录与 Bun 文件系统支持。
   *
   * @returns {SandboxRequirements} 沙箱需求对象。
   */
  SandboxRequirements() {
    return new SandboxRequirements({ PrivateHome: true, BunFS: true });
  }
}

/**
 * 当 Agent 配置了技能资产时，在配置目录下生成 `.claude-plugin/plugin.json` 清单，
 * 并在 Agent 视图目录下建立相对软链接指向该插件目录。
 *
 * @param {object} ctx - 物化上下文（`providerMaterializeContext`）。
 * @returns {void} 无返回值；目录创建、文件写入或软链接替换失败时抛出 `Error`。
 */
function materializeClaudePlugin(ctx) {
  if ((ctx.Assets.Skills ?? []).length === 0) {
    return;
  }
  const manifestDir = path.join(ctx.ConfigRoot, ".claude-plugin");
  fs.mkdirSync(manifestDir, { recursive: true, mode: 0o755 });
  const manifest = JSON.stringify(
    {
      name: "agentflow-" + ctx.AgentID,
      version: "1.0.0",
      description: "Agent-scoped AgentFlow skills",
      author: { name: "AgentFlow" },
    },
    null,
    2
  );
  fs.writeFileSync(path.join(manifestDir, "plugin.json"), manifest, { mode: 0o600 });
  replaceRelativeSymlink(
    path.join(ctx.AgentRoot, ".claude-plugin"),
    path.join("..", "config", ctx.AgentID, ".claude-plugin")
  );
}

/**
 * 清理命令行参数中原有的 `--setting-sources`、`--system-prompt-file`、`--plugin-dir` 标志，
 * 并统一附加 `--setting-sources user` 与指定的系统提示词文件路径，以屏蔽仓库级项目配置。
 *
 * @param {string[]} args - 原始命令行参数数组。
 * @param {string} systemPromptPath - 系统提示词文件路径。
 * @returns {string[]} 规范化隔离后的命令行参数数组。
 */
function isolateClaudeFlags(args, systemPromptPath) {
  let start = 0;
  if (args.length > 0 && !args[0].startsWith("-")) {
    start = 1;
  }
  const head = args.slice(0, start);
  const rest = [];
  let skipNext = false;
  for (const arg of args.slice(start)) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (arg === "--setting-sources" || arg === "--system-prompt-file" || arg === "--plugin-dir") {
      skipNext = true;
      continue;
    }
    if (
      arg.startsWith("--setting-sources=") ||
      arg.startsWith("--system-prompt-file=") ||
      arg.startsWith("--plugin-dir=")
    ) {
      continue;
    }
    rest.push(arg);
  }
  // Claude Code 不接受 CodeBuddy 的 `none` 值，仅启用宿主 user 配置并排除仓库项目/本地配置。
  rest.push("--setting-sources", "user", "--system-prompt-file", systemPromptPath);
  return [...head, ...rest];
}

module.exports = {
  claudeProvider,
  materializeClaudePlugin,
  isolateClaudeFlags,
};
