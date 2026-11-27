"use strict";

/**
 * @file internal/runtime/provider_codebuddy.js
 * @description 对应 Go 源文件 `internal/runtime/provider_codebuddy.go`。
 * 实现 CodeBuddy 执行器的 Provider 适配，负责物化共享 Hook 桥接脚本、按 Agent 隔离的
 * `codebuddy-settings.json` 配置、构造无头模式隔离参数与凭据绑定，以及绑定 Anthropic 流式协议适配器。
 *
 * Go -> JS 语法与结构差异说明：
 * - `codeBuddyProvider` 单嵌入 `baseProvider`，按规范使用 ES 类继承 `extends baseProvider`。
 * - `in` 为 JS 保留字，`Prepare` 参数局部改名为 `inv`。
 */

const path = require("path");
const { WriteCodeBuddyHookBridgeAt } = require("../observability/hooks.js"); // 待翻译
const {
  baseProvider,
  SandboxRequirements,
  buildProviderArgs,
  appendEffortArgs,
  positionalPrompt,
} = require("./provider.js");
const { materializeClaudePlugin } = require("./provider_claude.js");
const { EnsureControlDirectory, replaceRelativeSymlink } = require("./materialize.js");
const { readWorkspaceFile, writeManagedFile } = require("./managed_files.js");
const { mergeHookSettings } = require("./hooks.js");
const { makeProtocolAdapter, protocolAnthropic } = require("./protocol.js");
const { CommandSpec, BindCodeBuddy, BindGit, BindMCP } = require("./runtime.js"); // 待翻译
const { hasArg, dropArgWithValue } = require("./runner.js");

/**
 * CodeBuddy 执行器 Provider。
 * 对应 Go `codeBuddyProvider`。
 */
class codeBuddyProvider extends baseProvider {
  /**
   * 构造 CodeBuddy Provider 实例。
   *
   * @param {object} [init={}] - 透传给 `baseProvider` 的初始化字段。
   */
  constructor(init = {}) {
    super(init);
  }

  /**
   * 返回当前 Provider 的执行器类型标识 `"codebuddy"`。
   *
   * @returns {string} 固定返回 `"codebuddy"`。
   */
  Kind() {
    return "codebuddy";
  }

  /**
   * 物化 CodeBuddy 插件清单、共享 Hook 桥接目录、按 Agent 隔离的 `codebuddy-settings.json` 及软链接，
   * 并向编译参数追加 MCP、系统提示词与设置文件路径。
   *
   * @param {object} ctx - 物化上下文（`providerMaterializeContext`）。
   * @returns {void} 无返回值；目录创建、文件读写或软链接替换失败时抛出 `Error`。
   */
  Materialize(ctx) {
    materializeClaudePlugin(ctx);
    // Hook 桥接脚本由同一检出下的所有 CodeBuddy Agent 共享，并行分支可能正在执行：保留目录仅更新变化文件。
    // settings 按 Agent 隔离并合并自身 hooks，防止并行角色互相覆盖。
    EnsureControlDirectory(ctx.Workspace, "hooks", "codebuddy");
    WriteCodeBuddyHookBridgeAt(ctx.Workspace, path.join(".agentflow", "hooks", "codebuddy"));
    const base = readWorkspaceFile(ctx.Workspace, path.join(ctx.Workspace, ".agentflow", "hooks", "codebuddy-settings.json"));
    const settingsPath = path.join(ctx.ConfigRoot, "codebuddy-settings.json");
    writeManagedFile(ctx.Workspace, settingsPath, base, 0o600);
    mergeHookSettings(ctx.Workspace, settingsPath, ctx.Compiled.Hooks);
    replaceRelativeSymlink(path.join(ctx.AgentRoot, "hooks"), path.join("..", "hooks", "codebuddy"));
    replaceRelativeSymlink(
      path.join(ctx.AgentRoot, "codebuddy-settings.json"),
      path.join("..", "config", ctx.AgentID, "codebuddy-settings.json")
    );
    ctx.Compiled.Args.push(
      "--mcp-config",
      path.join(".agentflow", "config", ctx.AgentID, "mcp.json").replaceAll("\\", "/"),
      "--system-prompt-file",
      path.join(ctx.AgentRel, "agent-system.md").replaceAll("\\", "/"),
      "--settings",
      path.join(ctx.AgentRel, "codebuddy-settings.json").replaceAll("\\", "/")
    );
  }

  /**
   * 构造 CodeBuddy 无头执行所需的命令行参数、凭据绑定、Hook 输出路径与遥测选项。
   *
   * @param {object} inv - 调用入参（`providerInvocation`，对应 Go 原参数名 `in`）。
   * @returns {CommandSpec} 构建完成的命令规格。
   */
  Prepare(inv) {
    let argv = buildProviderArgs(inv);
    argv = dropArgWithValue(argv, "--resume");
    argv = isolateCodeBuddyFlagsWithSource(argv, "none");
    argv = appendEffortArgs(argv, inv.Executor.Effort);
    if (inv.Compiled.HasMCP) {
      // --tools 是内置工具白名单，CodeBuddy 也会将其作用于 MCP 工具，因此含 MCP 时需移除以免隐藏 HTTP MCP 服务。
      argv = dropArgWithValue(argv, "--tools");
    }
    if (!hasArg(argv, "--strict-mcp-config")) {
      argv.push("--strict-mcp-config");
    }
    if (inv.Compiled.HasSkills) {
      argv.push("--plugin-dir", inv.Compiled.AgentRoot);
    }
    const options = inv.Options;
    const sessionID = (inv.Options.ResumeSessionID ?? "").trim();
    if (sessionID !== "") {
      argv.push("--resume", sessionID);
    }
    return new CommandSpec({
      // CodeBuddy 将 --plugin-dir 声明为可变参数（<dirs...>），必须用 -- 终止选项解析，防止位置提示词被当成插件目录。
      Argv: [...argv, "--", positionalPrompt(inv)],
      Provider: "codebuddy",
      CredentialBindings: [BindCodeBuddy, BindGit, BindMCP],
      PrivateHome: true,
      HookOutput: inv.Compiled.HookOutput,
      Telemetry: options,
    });
  }

  /**
   * 创建 CodeBuddy 使用的 Anthropic 流式协议适配器。
   *
   * @param {object} ex - 执行器定义（`domain.ExecutorDefinition`）。
   * @param {((event: object) => void) | null} sink - 遥测事件接收回调。
   * @returns {object} 协议适配器实例（`protocolAdapter`）。
   */
  Protocol(ex, sink) {
    return makeProtocolAdapter(ex, sink, protocolAnthropic, "anthropic-stream-v1");
  }

  /**
   * 声明 CodeBuddy 需要独立私有 HOME 目录与 Bun 文件系统支持。
   *
   * @returns {SandboxRequirements} 沙箱需求对象。
   */
  SandboxRequirements() {
    return new SandboxRequirements({ PrivateHome: true, BunFS: true });
  }
}

/**
 * 隔离 CodeBuddy 无人值守运行参数，防止加载仓库项目配置或阻塞在权限确认提示（默认仅使用 `user` 配置源）。
 *
 * @param {string[]} args - 原始命令行参数数组。
 * @returns {string[]} 隔离处理后的命令行参数数组。
 */
function isolateCodeBuddyFlags(args) {
  return isolateCodeBuddyFlagsWithSource(args, "user");
}

/**
 * 移除原有的 `--setting-sources`、`--permission-mode`、`--plugin-dir` 参数，
 * 并统一补齐免交互权限标志与指定的 `--setting-sources` 值。
 *
 * @param {string[]} args - 原始命令行参数数组。
 * @param {string} settingSource - 目标配置源（如 `"none"` 或 `"user"`）。
 * @returns {string[]} 处理后的命令行参数数组。
 */
function isolateCodeBuddyFlagsWithSource(args, settingSource) {
  const out = dropArgWithValue(args, "--setting-sources", "--permission-mode", "--plugin-dir");
  if (!hasArg(out, "-y") && !hasArg(out, "--dangerously-skip-permissions")) {
    out.push("-y");
  }
  out.push("--permission-mode", "bypassPermissions");
  out.push("--setting-sources", settingSource);
  return out;
}

module.exports = {
  codeBuddyProvider,
  isolateCodeBuddyFlags,
  isolateCodeBuddyFlagsWithSource,
};
