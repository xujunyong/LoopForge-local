// agent_tool_native.js —— 对应 Go 文件：internal/httpapi/agent_tool_native.go
//
// 文件作用与职责边界：
// 提供控制面原生 CLI 会话的工具配置文件生成与安全命令行参数辅助函数：
// 生成指向内部会话网关的 `mcp.json` 与禁止危险内置工具的 `settings.json`（`writeAgentToolFiles`），
// 规范化 CLI 参数（`applyNativeToolSafety`/`appendNativeArgs`/`dropNativeArg`/`replaceArgValue`/`argvFlagValue`），
// 检测凭据泄露、脱敏网关路径并启动会话（`startAgentToolSession`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `os.MkdirTemp` 译为 `fs.mkdtempSync` + `fs.chmodSync(..., 0o700)`；
// - Go 的 `(AgentToolSession, agentToolFiles, error)` 译为成功返回 `[session, files]`、失败 `throw Error`。

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { Current } = require("../config/endpoints.js");
const { AgentToolSession, agentToolSessions } = require("./agent_tool_session.js");
const {
  submitAssistantReplyTool,
  submitClarificationTool,
  submitNotificationReportTool,
} = require("./agent_tool_terminal.js");

const nativeDisallowedTools =
  "Bash,PowerShell,Monitor,Write,Edit,MultiEdit,NotebookEdit,WebFetch,WebSearch,Task,KillShell,CronCreate,CronList,CronDelete";
const nativeAssistantUnlimitedTurns = "9007199254740991";
const nativeTerminalMaxRetries = 2;
const agentToolSessionMCPServerID = "agentflow_session";
const agentToolSessionMCPStartupWait = 30 * 1000;

/**
 * 宿主机侧为原生 CLI 会话生成的临时配置文件路径集合（对应 Go `agentToolFiles` 结构体）。
 */
class agentToolFiles {
  /**
   * 创建配置文件路径对象，按 Go 零值初始化字段。
   *
   * @param {Partial<agentToolFiles>} [init={}] 可选初始字段值。
   * @returns {agentToolFiles} 新的 `agentToolFiles` 实例。
   */
  constructor(init = {}) {
    this.Dir = init.Dir ?? "";
    this.MCPConfig = init.MCPConfig ?? "";
    this.Settings = init.Settings ?? "";
  }

  /**
   * 清理临时生成的 `mcp.json`、`settings.json` 及其父目录。
   *
   * @returns {void} 无返回值。
   */
  Cleanup() {
    if (!this.Dir) {
      return;
    }
    for (const p of [this.MCPConfig, this.Settings]) {
      try {
        if (p) {
          fs.unlinkSync(p);
        }
      } catch (_err) {
        // 忽略清理失败
      }
    }
    try {
      fs.rmdirSync(this.Dir);
    } catch (_err) {
      // 忽略清理失败
    }
  }
}

/**
 * 拼接会话级内部 MCP 网关访问 URL。
 *
 * @param {string} token 会话随机令牌。
 * @returns {string} 内部 MCP 网关 URL。
 */
function agentToolMCPURL(token) {
  return Current().AgentToolGateway + "/internal/agent-tools/" + (token ?? "").trim() + "/mcp";
}

/**
 * 在指定父目录下创建 0700 临时目录并写入 `mcp.json`（含 CodeBuddy `defer_loading: false` 关键工具置顶）与 `settings.json`。
 *
 * @param {string} parentDir 父级配置目录。
 * @param {string} token 会话令牌。
 * @returns {agentToolFiles} 生成的临时文件路径集合。
 */
function writeAgentToolFiles(parentDir, token) {
  parentDir = (parentDir ?? "").trim();
  if (parentDir === "") {
    throw new Error("empty agent tool config directory");
  }
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(parentDir, "mcp-"));
  } catch (_err) {
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    dir = fs.mkdtempSync(path.join(parentDir, "mcp-"));
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  const files = new agentToolFiles({
    Dir: dir,
    MCPConfig: path.join(dir, "mcp.json"),
    Settings: path.join(dir, "settings.json"),
  });
  try {
    const config = JSON.stringify({
      mcpServers: {
        [agentToolSessionMCPServerID]: {
          type: "http",
          url: agentToolMCPURL(token),
          tools: {
            workbench_tool_schema: { defer_loading: false },
            [submitAssistantReplyTool]: { defer_loading: false },
            [submitClarificationTool]: { defer_loading: false },
            [submitNotificationReportTool]: { defer_loading: false },
          },
        },
      },
    });
    fs.writeFileSync(files.MCPConfig, config, { mode: 0o600 });
    const settings = JSON.stringify(nativeToolSettings());
    fs.writeFileSync(files.Settings, settings, { mode: 0o600 });
    return files;
  } catch (err) {
    files.Cleanup();
    throw err;
  }
}

/**
 * 构造原生 CLI 权限拒绝配置对象（禁止控制面直接执行 Shell/文件写入等内置工具）。
 *
 * @returns {Record<string, any>} `settings.json` 内容对象。
 */
function nativeToolSettings() {
  return {
    permissions: {
      deny: nativeDisallowedTools.split(","),
    },
  };
}

/**
 * 为控制面原生 CLI 命令行注入安全选项：移除 `--tools` 白名单并补齐 `--disallowedTools` 与 `--strict-mcp-config`。
 *
 * @param {string[]} argv 原始命令行参数数组。
 * @param {string} _mode 会话工具模式（保留参数）。
 * @returns {string[]} 处理后的命令行参数数组。
 */
function applyNativeToolSafety(argv, _mode) {
  argv = dropNativeArg(argv, "--tools");
  if (!argv.includes("--disallowedTools")) {
    argv = appendNativeArgs(argv, "--disallowedTools", nativeDisallowedTools);
  }
  if (!argv.includes("--strict-mcp-config")) {
    argv = appendNativeArgs(argv, "--strict-mcp-config");
  }
  return argv;
}

/**
 * 将控制面追加的标志插入到 `--` 位置参数分隔符之前（若不存在 `--` 则追加到末尾）。
 *
 * @param {string[]} argv 原始参数数组。
 * @param {...string} args 待插入参数列表。
 * @returns {string[]} 新的参数数组。
 */
function appendNativeArgs(argv, ...args) {
  const idx = argv.indexOf("--");
  if (idx >= 0) {
    return argv.slice(0, idx).concat(args, argv.slice(idx));
  }
  return argv.concat(args);
}

/**
 * 从命令行参数数组中移除指定标志及其取值（兼容 `--flag val` 与 `--flag=val` 两种形态）。
 *
 * @param {string[]} argv 原始参数数组。
 * @param {string} flag 目标标志名。
 * @returns {string[]} 移除后的参数数组。
 */
function dropNativeArg(argv, flag) {
  const out = [];
  let skip = false;
  for (const arg of argv) {
    if (skip) {
      skip = false;
      continue;
    }
    if (arg === flag) {
      skip = true;
      continue;
    }
    if (arg.startsWith(flag + "=")) {
      continue;
    }
    out.push(arg);
  }
  return out;
}

/**
 * 替换命令行参数数组中指定标志的取值；若不存在该标志则在 `--` 前插入。
 *
 * @param {string[]} argv 原始参数数组。
 * @param {string} flag 目标标志名。
 * @param {string} value 新的取值。
 * @returns {string[]} 更新后的参数数组。
 */
function replaceArgValue(argv, flag, value) {
  const out = [];
  let replaced = false;
  let skip = false;
  for (let i = 0; i < argv.length; i++) {
    if (skip) {
      skip = false;
      continue;
    }
    if (argv[i] === flag) {
      out.push(flag, value);
      skip = true;
      replaced = true;
      continue;
    }
    out.push(argv[i]);
  }
  if (!replaced) {
    return appendNativeArgs(out, flag, value);
  }
  return out;
}

/**
 * 读取命令行参数数组中指定标志紧随其后的取值。
 *
 * @param {string[]} argv 参数数组。
 * @param {string} flag 目标标志名。
 * @returns {[string, boolean]} `[value, found]` 元组。
 */
function argvFlagValue(argv, flag) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && i + 1 < argv.length) {
      return [argv[i + 1], true];
    }
  }
  return ["", false];
}

/**
 * 检查生成的 `mcp.json` 或 CLI 命令行参数中是否意外包含鉴权头或明文会话令牌。
 *
 * @param {Object} command 命令规格对象（`runtime.CommandSpec`）。
 * @param {agentToolFiles} files 临时配置文件路径集合。
 * @param {string} token 待检查的敏感令牌。
 * @returns {boolean} 是否检测到凭据泄露。
 */
function nativeCommandContainsSecret(command, files, token) {
  let text = "";
  try {
    text = fs.readFileSync(files.MCPConfig, "utf8");
  } catch (_err) {
    text = "";
  }
  if (text.includes("Authorization") || text.toLowerCase().includes("bearer ")) {
    return true;
  }
  const joined = ((command && command.Argv) ?? []).join(" ");
  if (token && joined.includes(token)) {
    return true;
  }
  return false;
}

/**
 * 创建并注册一个新的 `AgentToolSession`，并在宿主机写入对应的临时 `mcp.json`/`settings.json`。
 *
 * @param {Object} ctx 执行上下文。
 * @param {Object} user 当前用户对象（`domain.User`）。
 * @param {string} projectID 项目 ID。
 * @param {string} mode 会话工具模式。
 * @param {Object} exec 审批执行模式（`assistantExecMode`）。
 * @param {string} issueID 关联需求 ID。
 * @param {Array<Object>} servers 会话可用的 MCP 服务器列表。
 * @param {function(): void} cancel 取消当前模型进程的回调函数。
 * @param {string} parent 临时配置父目录。
 * @returns {[AgentToolSession, agentToolFiles]} `[session, files]` 元组。
 */
function startAgentToolSession(ctx, user, projectID, mode, exec, issueID, servers, cancel, parent) {
  const { assistantControlScopeFrom } = require("./assistant_write.js"); // 尚未转写
  const session = new AgentToolSession({
    ControlScope: assistantControlScopeFrom(ctx),
    UserID: user.ID,
    ProjectID: projectID,
    Mode: mode,
    IssueID: issueID,
    ctx,
    MCPServers: servers,
    User: user,
    ExecMode: exec,
    CancelModel: cancel,
  });
  agentToolSessions.create(session);
  try {
    const files = writeAgentToolFiles(parent, session.Token);
    return [session, files];
  } catch (err) {
    session.Close();
    throw err;
  }
}

/**
 * 脱敏内部工具网关 HTTP 路径中的随机令牌段（`/internal/agent-tools/[redacted]/...`）。
 *
 * @param {string} p 原始请求路径。
 * @returns {string} 脱敏后的路径。
 */
function redactAgentToolPath(p) {
  const prefix = "/internal/agent-tools/";
  if (!(p ?? "").startsWith(prefix)) {
    return p;
  }
  const rest = p.slice(prefix.length);
  const i = rest.indexOf("/");
  if (i >= 0) {
    return prefix + "[redacted]" + rest.slice(i);
  }
  return prefix + "[redacted]";
}

/**
 * 判断原生 CLI 异常退出后是否值得发起终态补交重试（上下文已取消或凭据/401 类错误不重试）。
 *
 * @param {AbortSignal | null} ctx 执行上下文信号。
 * @param {Error | null} err 捕获的错误对象。
 * @returns {boolean} 是否应该重试。
 */
function nativeShouldRetryTerminal(ctx, err) {
  if (ctx != null && ctx.aborted) {
    return false;
  }
  if (err == null) {
    return true;
  }
  const msg = (err.message ?? "").toLowerCase();
  if (
    msg.includes("api key") ||
    msg.includes("凭据") ||
    msg.includes("未找到") ||
    msg.includes("unauthorized") ||
    msg.includes("401")
  ) {
    return false;
  }
  return true;
}

module.exports = {
  nativeDisallowedTools,
  nativeAssistantUnlimitedTurns,
  nativeTerminalMaxRetries,
  agentToolSessionMCPServerID,
  agentToolSessionMCPStartupWait,
  agentToolFiles,
  agentToolMCPURL,
  writeAgentToolFiles,
  nativeToolSettings,
  applyNativeToolSafety,
  appendNativeArgs,
  dropNativeArg,
  replaceArgValue,
  argvFlagValue,
  nativeCommandContainsSecret,
  startAgentToolSession,
  redactAgentToolPath,
  nativeShouldRetryTerminal,
};
