/**
 * @file internal/runtime/runtime.js
 * @description 对应 Go 源文件：internal/runtime/runtime.go
 *
 * 职责与边界：
 * 定义运行时核心契约类型与常量，包括遥测事件回调（`EventSink`）、凭据绑定类型常量（`CredentialBinding`）、
 * 内存态运行凭据（`CodeBuddyCredential`、`ProviderCredential`、`RunCredentials`）、调用上下文选项（`InvocationOptions`）、
 * 进程启动契约（`CommandSpec` 及其链式配置方法）以及沙箱抽象接口（`Sandbox`）。
 * 不包含具体沙箱驱动实现或凭据落地绑定逻辑。
 *
 * 语法差异说明：
 * - Go `struct` 译为带 `constructor(init = {})` 的类，字段严格按 Go 零值初始化（`""`、`0`、`false`、`null`、`[]`、`{}`）。
 * - Go 值接收者方法（`CommandSpec.WithPrivateHomeDir` 等）在 JS 中浅拷贝并返回新 `CommandSpec` 实例，保持不修改原对象的语义。
 * - Go `map[string]V` 译为普通对象 `{}`；`time.Duration` 译为毫秒数；`context.Context` 译为 `AbortSignal`。
 * - Go 接口 `Sandbox` 与函数类型 `EventSink` 以 JSDoc `@typedef` 表达。
 */

"use strict";

const fs = require("node:fs"); // Go os
const path = require("node:path"); // Go path/filepath

const { AgentCLIOptions } = require("./agent_cli.js"); // 对应 Go 同包类型

/**
 * 遥测事件接收回调类型，对应 Go `type EventSink func(event domain.TelemetryEvent)`。
 *
 * @typedef {(event: import("../domain/run.js").TelemetryEvent) => void} EventSink
 */

/**
 * 凭据绑定标识类型，对应 Go `type CredentialBinding string`。
 *
 * @typedef {string} CredentialBinding
 */

/** CodeBuddy 凭据绑定标识。 */
const BindCodeBuddy = "codebuddy";

/** Codex 凭据绑定标识。 */
const BindCodex = "codex";

/** Claude Code 凭据绑定标识。 */
const BindClaudeCode = "claude-code";

/** Git 仓库凭据绑定标识。 */
const BindGit = "git";

/** MCP 服务凭据绑定标识。 */
const BindMCP = "mcp";

/**
 * Agent CLI 凭据绑定标识：注入责任用户的 Agent CLI 密钥，
 * 并将该 CLI 的模型配置写入其私有 HOME 目录。
 */
const BindAgentCLI = "agent-cli";

/**
 * 对话工作区 Git 凭据绑定标识：为会话工作区 CLI 提供请求者自行克隆任意仓库所需的 Git 凭据；
 * Git 凭据助手与 gh/glab 包装器在回合运行期间向会话网关按精确 HTTPS 主机获取令牌，
 * SSH 则按已配置主机使用请求者密钥而不暴露明文。
 */
const BindGitWorkspace = "git-workspace";

/**
 * 扩展凭据绑定标识：将 `RunCredentials.Extra` 中的凭据按 `CommandSpec.ExtraCredentialEnv`
 * 映射的环境变量名导出；空值导出为空字符串，防止子进程继承宿主机进程自身变量。
 */
const BindExtra = "extra";

/**
 * CodeBuddy 供应商运行凭据。
 * 当责任用户未配置个人密钥而使用平台共享密钥时，`Sponsored` 为 `true` 并受 `SponsoredModels` 限制。
 */
class CodeBuddyCredential {
  /**
   * 构造 CodeBuddy 凭据对象，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<CodeBuddyCredential>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} API 密钥 */
    this.APIKey = init.APIKey ?? "";
    /** @type {string} 自定义接口基础 URL */
    this.BaseURL = init.BaseURL ?? "";
    /** @type {string} 网络环境标识 */
    this.InternetEnvironment = init.InternetEnvironment ?? "";
    /** @type {boolean} 是否使用平台赞助共享密钥 */
    this.Sponsored = init.Sponsored ?? false;
    /** @type {string[]} 平台赞助模式下允许使用的模型列表（默认模型排首位） */
    this.SponsoredModels = init.SponsoredModels ?? [];
  }
}

/**
 * 从领域用户对象提取其个人的 CodeBuddy 凭据。
 * 在构造运行沙箱的内存态 `RunCredentials` 时调用。
 *
 * @param {import("../domain/user.js").User} user 领域用户对象。
 * @returns {CodeBuddyCredential} 提取出的个人 CodeBuddy 凭据实例。
 */
function CodeBuddyUserCredential(user) {
  return new CodeBuddyCredential({
    APIKey: user.CodeBuddyAPIKey,
    BaseURL: user.CodeBuddyBaseURL,
    InternetEnvironment: user.CodeBuddyInternetEnvironment,
  });
}

/**
 * 运行凭据集合，仅驻留在内存态沙箱句柄中，
 * 永不序列化到领域对象、`run-context.json` 或工作区文件中。
 */
class RunCredentials {
  /**
   * 构造运行凭据集合，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<RunCredentials>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {CodeBuddyCredential} CodeBuddy 凭据 */
    this.CodeBuddy = init.CodeBuddy ?? new CodeBuddyCredential();
    /** @type {ProviderCredential} Codex 凭据 */
    this.Codex = init.Codex ?? new ProviderCredential();
    /** @type {ProviderCredential} Claude Code 凭据 */
    this.ClaudeCode = init.ClaudeCode ?? new ProviderCredential();
    /** @type {Record<string, ProviderCredential>} 各 Agent CLI 供应商凭据映射 */
    this.AgentCLI = init.AgentCLI ?? {};
    /** @type {Record<string, string>} 仓库级 Git SSH 私钥映射 */
    this.GitSSHKeys = init.GitSSHKeys ?? {};
    /** @type {Record<string, string>} 会话工作区按 `"host:port"` 映射的请求者 SSH 私钥，仅经已认证控制连接在 CLI 启动请求中下发 */
    this.GitSSHHostKeys = init.GitSSHHostKeys ?? {};
    /** @type {Record<string, string>} 请求者暴露给工作区的 HTTPS 主机到平台类型映射（不含令牌，由助手按主机拉取） */
    this.GitHTTPHosts = init.GitHTTPHosts ?? {};
    /** @type {Record<string, import("../domain/user.js").GitHTTPExecutionCredential>} 仅随已认证执行下发传递的 Git HTTP 凭据，供 SOP 命令通过临时中继获取 */
    this.GitHTTPCredentials = init.GitHTTPCredentials ?? {};
    /** @type {string} Git 提交作者名 */
    this.GitUserName = init.GitUserName ?? "";
    /** @type {string} Git 提交作者邮箱 */
    this.GitUserEmail = init.GitUserEmail ?? "";
    /** @type {import("../domain/assets.js").MCPServerDefinition[]} MCP 服务定义列表 */
    this.MCPServers = init.MCPServers ?? [];
    /** @type {Record<string, string>} 部署注册的扩展凭据映射，仅驻留内存态沙箱句柄 */
    this.Extra = init.Extra ?? {};
  }
}

/**
 * 通用模型/Agent 供应商凭据，包含密钥、接口地址、协议及用户保存的模型目录。
 */
class ProviderCredential {
  /**
   * 构造供应商凭据对象，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<ProviderCredential>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} API 密钥 */
    this.APIKey = init.APIKey ?? "";
    /** @type {string} 接口基础 URL */
    this.BaseURL = init.BaseURL ?? "";
    /** @type {string} 接口协议类型 */
    this.Protocol = init.Protocol ?? "";
    /** @type {import("../domain/user.js").CLIModel[]} 用户为该 Agent CLI 保存的模型目录 */
    this.Models = init.Models ?? [];
  }
}

/**
 * 单次供应商/命令调用的上下文与遥测选项。
 */
class InvocationOptions {
  /**
   * 构造调用选项对象，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<InvocationOptions>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 运行 ID */
    this.RunID = init.RunID ?? "";
    /** @type {string} 节点 ID */
    this.NodeID = init.NodeID ?? "";
    /** @type {string} 续跑会话 ID */
    this.ResumeSessionID = init.ResumeSessionID ?? "";
    /** @type {string} 门禁结果文件路径 */
    this.GateResultPath = init.GateResultPath ?? "";
    /** @type {import("../domain/workflow.js").RepositoryContext[]} 关联仓库上下文列表 */
    this.Repositories = init.Repositories ?? [];
    /** @type {boolean} 是否使用 Runner 托管登录态 */
    this.RunnerLogin = init.RunnerLogin ?? false;
    /** @type {import("../domain/assets.js").MCPServerDefinition | null} 仅在执行宿主机解析的浏览器 MCP 定义，不下发至 Runner */
    this.BrowserMCP = init.BrowserMCP ?? null;
  }
}

/**
 * 供应商/引擎与沙箱之间的封闭进程启动契约。
 * 调用方可声明已知凭据绑定与运行时特性，但不能随意注入任意环境变量。
 */
class CommandSpec {
  /**
   * 构造命令启动规格对象，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<CommandSpec>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 持久化对话进程使用的工作目录（宿主机与 Docker 模式下挂载在相同绝对路径） */
    this.WorkingDir = init.WorkingDir ?? "";
    /** @type {boolean} 是否为持久化对话进程分配独立进程组 */
    this.OwnProcessGroup = init.OwnProcessGroup ?? false;
    /** @type {string[]} 启动命令及参数数组 */
    this.Argv = init.Argv ?? [];
    /** @type {string} 供应商标识 */
    this.Provider = init.Provider ?? "";
    /** @type {CredentialBinding[]} 需绑定的凭据类型列表 */
    this.CredentialBindings = init.CredentialBindings ?? [];
    /** @type {boolean} 是否启用按次隔离的私有 HOME 目录 */
    this.PrivateHome = init.PrivateHome ?? false;
    /** @type {string} 私有 HOME 目录键名；为空时回退使用 `Provider` */
    this.PrivateHomeKey = init.PrivateHomeKey ?? "";
    /** @type {AgentCLIOptions} `BindAgentCLI` 除凭据外所需的附加选项 */
    this.AgentCLI = init.AgentCLI ?? new AgentCLIOptions();
    /** @type {string} 钩子输出路径 */
    this.HookOutput = init.HookOutput ?? "";
    /** @type {InvocationOptions | null} 遥测与调用上下文选项 */
    this.Telemetry = init.Telemetry ?? null;
    /** @type {Record<string, string>} 环境变量名到 `RunCredentials.Extra` 键名的映射（仅配合 `BindExtra` 生效） */
    this.ExtraCredentialEnv = init.ExtraCredentialEnv ?? {};
    /** @type {string[]} 由 `bindCommand` 记录的来自扩展凭据的环境变量名，用于遥测按来源脱敏 */
    this.credentialEnvKeys = init.credentialEnvKeys ?? [];
    /** @type {object | null} 转发给本地、Docker 与远程会话进程的标准输入流（对应 Go `io.Reader`） */
    this.Stdin = init.Stdin ?? null;
    /** @type {Record<string, string>} 内部环境变量映射 */
    this.environment = init.environment ?? {};
    /** @type {string[]} 仅绑定给当前单次 `bwrap` 进程的宿主机私有目录列表 */
    this.privateBinds = init.privateBinds ?? [];
    /** @type {string} 仅向 `bwrap` 的 `/tmp` 暴露的选定托管 CLI 安装目录 */
    this.managedCLIInstall = init.managedCLIInstall ?? "";
    /** @type {boolean} 标记会话准备阶段是否已完成凭据绑定 */
    this.bindingsPrepared = init.bindingsPrepared ?? false;
    /** @type {object | null} Runner 托管登录租约（不进入序列化调用） */
    this.runnerLogin = init.runnerLogin ?? null;
    /** @type {string} Runner 托管登录提示词 */
    this.runnerLoginPrompt = init.runnerLoginPrompt ?? "";
    /** @type {boolean} 是否需要初始化 Runner 托管登录 */
    this.runnerLoginInitialize = init.runnerLoginInitialize ?? false;
  }

  /**
   * 为命令指定持久化的私有 HOME 目录，使 CodeBuddy/Claude/Codex 与操作者 HOME 隔离，
   * 同时保留历史对话记录供 `--resume` 复用。
   * 对应 Go 值接收者方法，返回包含更新后环境变量的新 `CommandSpec` 副本。
   *
   * @param {string} dir 目标私有 HOME 目录路径。
   * @returns {CommandSpec} 更新后的 `CommandSpec` 实例（`dir` 为空时返回原对象）。
   */
  WithPrivateHomeDir(dir) {
    dir = dir.trim();
    if (dir === "") {
      return this;
    }
    const env = {};
    for (const [key, value] of Object.entries(this.environment ?? {})) {
      env[key] = value;
    }
    env["HOME"] = dir;
    env["TMPDIR"] = path.join(dir, "tmp");
    try {
      fs.mkdirSync(env["TMPDIR"], { recursive: true, mode: 0o700 });
    } catch {
      // Go：_ = os.MkdirAll(...)
    }
    if (this.Provider === "codex") {
      env["CODEX_HOME"] = path.join(dir, ".codex");
      try {
        fs.mkdirSync(env["CODEX_HOME"], { recursive: true, mode: 0o700 });
      } catch {
        // Go：_ = os.MkdirAll(...)
      }
    }
    if (this.Provider === "claude-code") {
      env["CLAUDE_CONFIG_DIR"] = path.join(dir, ".claude");
      try {
        fs.mkdirSync(env["CLAUDE_CONFIG_DIR"], { recursive: true, mode: 0o700 });
      } catch {
        // Go：_ = os.MkdirAll(...)
      }
    }
    if (this.Provider === "codebuddy") {
      env["CODEBUDDY_CONFIG_DIR"] = path.join(dir, ".codebuddy");
      try {
        fs.mkdirSync(env["CODEBUDDY_CONFIG_DIR"], { recursive: true, mode: 0o700 });
      } catch {
        // Go：_ = os.MkdirAll(...)
      }
    }
    const next = new CommandSpec(this);
    next.environment = env;
    next.PrivateHome = false;
    return next;
  }

  /**
   * 为 Claude Code 命令注入 `IS_SANDBOX=1`，允许以 root 身份在宿主机启动带 `--permission-mode bypassPermissions` 的进程。
   * 对应 Go 值接收者方法，返回包含更新后环境变量的新 `CommandSpec` 副本。
   *
   * @returns {CommandSpec} 更新后的 `CommandSpec` 实例（非 `claude-code` 供应商时直接返回原对象）。
   */
  WithClaudeBypassAccepted() {
    if (this.Provider !== "claude-code") {
      return this;
    }
    const env = {};
    for (const [key, value] of Object.entries(this.environment ?? {})) {
      env[key] = value;
    }
    env["IS_SANDBOX"] = "1";
    const next = new CommandSpec(this);
    next.environment = env;
    return next;
  }

  /**
   * 为 CodeBuddy `-p` 无头进程设置首次模型请求前等待常驻工具 MCP 服务就绪的最长超时（毫秒）。
   * 对应 Go 值接收者方法，返回包含更新后环境变量的新 `CommandSpec` 副本。
   *
   * @param {number} timeout 等待超时时长（毫秒，对应 Go `time.Duration`）。
   * @returns {CommandSpec} 更新后的 `CommandSpec` 实例（非 `codebuddy` 或 `timeout <= 0` 时直接返回原对象）。
   */
  WithMCPStartupWait(timeout) {
    if (this.Provider !== "codebuddy" || timeout <= 0) {
      return this;
    }
    const env = {};
    for (const [key, value] of Object.entries(this.environment ?? {})) {
      env[key] = value;
    }
    env[codeBuddyMCPStartupWaitEnv] = String(Math.trunc(timeout));
    const next = new CommandSpec(this);
    next.environment = env;
    return next;
  }
}

/** CodeBuddy 首次运行等待 MCP 服务启动超时的环境变量名。 */
const codeBuddyMCPStartupWaitEnv = "CODEBUDDY_FIRST_RUN_MCP_PREWAIT_TIMEOUT_MS";

/**
 * 运行时沙箱抽象接口，对应 Go `type Sandbox interface`。
 *
 * @typedef {object} Sandbox
 * @property {() => string} ID 返回沙箱唯一标识。
 * @property {() => string} Workspace 返回沙箱绑定的工作区路径。
 * @property {(ctx: AbortSignal | null, command: CommandSpec, sink: EventSink | null) => string} Exec 在沙箱内执行命令并返回合并输出；失败时抛出 `Error`。
 * @property {(ctx: AbortSignal | null) => void} Close 关闭并清理沙箱资源；失败时抛出 `Error`。
 */

module.exports = {
  BindCodeBuddy,
  BindCodex,
  BindClaudeCode,
  BindGit,
  BindMCP,
  BindAgentCLI,
  BindGitWorkspace,
  BindExtra,
  CodeBuddyCredential,
  CodeBuddyUserCredential,
  RunCredentials,
  ProviderCredential,
  InvocationOptions,
  CommandSpec,
  codeBuddyMCPStartupWaitEnv,
};
