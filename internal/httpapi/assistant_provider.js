"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_provider.go
 * 职责边界：规范化与校验助手执行器与凭据、封装 Codex/Claude Code 的备选单轮命令行执行路径、
 * 提供 Codex PreToolUse 拒绝原生工具的 Python 防护脚本及 Codex JSONL 事件转译。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { IsAgentCLI, AgentCLILabel, AgentCLIUserCredentials } = require("../runtime/agent_cli.js");
const { ExtraRunCredentials } = require("../runtime/run_credentials_extra.js");
const { ResolveClaudeCode } = require("../runtime/claude_install.js");
const { ExecuteLocalCommand } = require("../runtime/sandbox_local.js");
const {
  CommandSpec,
  RunCredentials,
  ProviderCredential,
  CodeBuddyUserCredential,
  BindClaudeCode,
  BindCodex,
} = require("../runtime/runtime.js");
const { codexAssistantDisabledFeatures } = require("./assistant_engine_cli.js");
const { assistantAllowedModel, loadAssistantModels } = require("./assistant_models.js");

/**
 * Codex 原生工具防护脚本：独立于模型指令与特性开关，拒绝非 `mcp__agentflow_session__` 工具调用。
 */
const assistantCodexGuard = `import json,sys
event=json.load(sys.stdin)
name=event.get("tool_name", "")
if not name.startswith("mcp__agentflow_session__"):
    print(json.dumps({"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Use the LoopForge session MCP tools; native tools are disabled in Main Bot."}}))
    sys.exit(2)
`;

/**
 * 规范化执行器标识，为空时默认返回 "codebuddy"。
 * @param {string} id 原始执行器标识。
 * @returns {string} 规范化后的执行器标识。
 */
function assistantExecutor(id) {
  if (!id) {
    return "codebuddy";
  }
  return id.trim();
}

/**
 * 校验请求指定的执行器、用户 API Key 凭据及模型 ID 格式。
 * @param {object} req 助手对话请求对象（assistantRequest）。
 * @param {object} user 当前用户对象（domain.User）。
 * @returns {void} 无返回值；校验失败时抛出错误。
 */
function validateAssistantProvider(req, user) {
  req.Executor = assistantExecutor(req.Executor);
  let key = "";
  let label = "";
  switch (req.Executor) {
    case "codebuddy":
      key = user.CodeBuddyAPIKey || "";
      label = "CodeBuddy";
      break;
    case "codex":
      key = user.CodexAPIKey || "";
      label = "Codex";
      break;
    case "claude":
    case "claude-code":
      key = user.ClaudeCodeAPIKey || "";
      label = "Claude Code";
      break;
    default:
      if (IsAgentCLI(req.Executor)) {
        const cred = (user.AgentCLICredentials && user.AgentCLICredentials[req.Executor]) || {};
        key = cred.APIKey || "";
        label = AgentCLILabel(req.Executor);
      } else {
        throw new Error("不支持的执行器");
      }
  }
  if (key.trim() === "") {
    throw new Error(`请先在个人设置中配置 ${label} API Key`);
  }
  if (req.Executor === "codebuddy") {
    req.Model = assistantAllowedModel(req.Model, loadAssistantModels(user.CodeBuddyInternetEnvironment, user.CodeBuddyAPIKey));
  } else {
    req.Model = (req.Model || "").trim();
    if (req.Model.length > 256 || /[\r\n\x00]/.test(req.Model)) {
      throw new Error("模型 ID 无效");
    }
  }
}

/**
 * 从用户配置中组装完整的 RunCredentials 凭据集合（含 CodeBuddy/Codex/ClaudeCode/Extra/AgentCLI）。
 * @param {object} user 用户对象（domain.User）。
 * @returns {RunCredentials} 运行凭据对象。
 */
function assistantProviderCredentials(user) {
  return new RunCredentials({
    CodeBuddy: CodeBuddyUserCredential(user),
    Codex: new ProviderCredential({ APIKey: user.CodexAPIKey, BaseURL: user.CodexBaseURL }),
    ClaudeCode: new ProviderCredential({ APIKey: user.ClaudeCodeAPIKey, BaseURL: user.ClaudeCodeBaseURL }),
    Extra: ExtraRunCredentials(user.ID),
    AgentCLI: AgentCLIUserCredentials(user),
  });
}

/**
 * 准备备选 CLI（Codex exec 或 Claude Code -p）的单次只读命令规范与临时隔离配置。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} req CLI 请求对象（assistantCLIRequest）。
 * @param {string} dir 临时隔离工作目录。
 * @returns {CommandSpec} 命令规范对象；缺失二进制或读写配置失败时抛出错误。
 */
function prepareAlternateAssistantCommand(ctx, req, dir) {
  const { assistantSystemPromptText } = require("./assistant.js");
  const { agentToolSessionMCPServerID } = require("./agent_tool_gateway.js"); // 尚未转写的同包文件，保留未来路径
  const { nativeAssistantUnlimitedTurns } = require("./assistant_cli.js"); // 尚未转写的同包文件，保留未来路径

  let kind = "claude-code";
  let binding = BindClaudeCode;
  if (req.Executor === "codex") {
    kind = "codex";
    binding = BindCodex;
  }
  let bin;
  if (req.Executor === "codex") {
    try {
      const lookupCmd = process.platform === "win32" ? "where" : "which";
      bin = execFileSync(lookupCmd, ["codex"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        .split(/\r?\n/)[0]
        .trim();
      if (!bin) {
        throw new Error("codex CLI 未安装");
      }
    } catch (_) {
      throw new Error("codex CLI 未安装");
    }
  } else {
    bin = ResolveClaudeCode(ctx);
  }
  let sys = (req.SystemPrompt || "").trim();
  if (sys === "") {
    sys = assistantSystemPromptText();
  }
  let args;
  if (req.Executor === "codex") {
    const raw = fs.readFileSync(req.MCPConfig, "utf8");
    const config = JSON.parse(raw);
    const server = config && config.mcpServers && config.mcpServers[agentToolSessionMCPServerID];
    if (!server || !server.url) {
      throw new Error("missing session MCP server");
    }
    const guard = path.join(dir, "guard.py");
    fs.writeFileSync(guard, assistantCodexGuard, { mode: 0o600 });
    // Bearer URL 保存在 0600 权限的配置文件中，不出现在命令行参数里。
    const text = `[mcp_servers.agentflow_session]\nurl=${JSON.stringify(server.url)}\nrequired=true\ndefault_tools_approval_mode="approve"\n`;
    fs.mkdirSync(path.join(dir, ".codex"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, ".codex", "config.toml"), text, { mode: 0o600 });
    args = [
      "exec",
      "--json",
      "--ephemeral",
      "--skip-git-repo-check",
      "--ignore-rules",
      "--sandbox",
      "read-only",
      "-c",
      'approval_policy="never"',
      "-c",
      "developer_instructions=" + JSON.stringify(sys),
      "-c",
      'web_search="disabled"',
    ];
    for (const feature of codexAssistantDisabledFeatures) {
      args.push("-c", `features.${feature}=false`);
    }
    const guardCmd = `python3 '${guard.replace(/'/g, "'\\''")}'`;
    args.push(
      "-c",
      "features.hooks=true",
      "--dangerously-bypass-hook-trust",
      "-c",
      `hooks.PreToolUse=[{hooks=[{type="command",command=${JSON.stringify(guardCmd)},timeout=5}]}]`
    );
  } else {
    args = [
      "-p",
      "--bare",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--max-turns",
      nativeAssistantUnlimitedTurns,
      "--system-prompt",
      sys,
      "--tools",
      "",
      "--mcp-config",
      req.MCPConfig,
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--permission-mode",
      "dontAsk",
      "--allowedTools",
      "mcp__agentflow_session__*",
      "--no-session-persistence",
    ];
  }
  if (req.Model !== "" && req.Model !== "default") {
    args.push("--model", req.Model);
  }
  return new CommandSpec({
    Argv: [bin, ...args, req.Prompt],
    Provider: kind,
    CredentialBindings: [binding],
    PrivateHome: true,
  });
}

/**
 * 解析 Codex `exec --json` 输出的单行 JSONL 事件，返回最终文本与流式展示事件数组。
 * @param {string} line 单行 JSONL 文本。
 * @returns {[string, object[]|null]} [最终回答文本, 流式事件数组]。
 */
function assistantCodexEvent(line) {
  const { assistantToolStreamEvent } = require("./assistant_stream.js");
  let event;
  try {
    event = JSON.parse(line);
  } catch (_) {
    return ["", null];
  }
  if (!event || typeof event !== "object" || !event.item) {
    return ["", null];
  }
  if (event.type === "item.completed" && event.item.type === "agent_message") {
    return [event.item.text || "", [{ kind: "answer", text: event.item.text || "", full: true }]];
  }
  if (event.type === "item.started" && event.item.type === "mcp_tool_call") {
    const name = `mcp__${event.item.server || ""}__${event.item.tool || ""}`;
    const [ev, ok] = assistantToolStreamEvent(event.item.id || "", name, JSON.stringify(event.item.arguments ?? {}));
    if (ok) {
      return ["", [ev]];
    }
  }
  return ["", null];
}

/**
 * 在临时隔离目录中运行备选 CLI（Codex / Claude Code）并流式消费 stdout/stderr 事件。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} req CLI 请求对象（assistantCLIRequest）。
 * @param {object} user 当前用户对象。
 * @param {Function|null} onEvent 流式事件回调。
 * @returns {[string, string]} [解码后的最终回复, 会话 ID]；执行或解码失败时抛出错误。
 */
function runAlternateAssistantCLI(ctx, req, user, onEvent) {
  const { assistantStreamFilter, assistantStreamEvents } = require("./assistant_stream.js");
  const { decodeAssistantCLIResult } = require("./assistant_cli.js"); // 尚未转写的同包文件，保留未来路径

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `loopforge-assistant-${req.Executor}-`));
  try {
    let command = prepareAlternateAssistantCommand(ctx, req, dir);
    command = command.WithPrivateHomeDir(dir);
    fs.mkdirSync(path.join(dir, "tmp"), { recursive: true, mode: 0o700 });
    let finalText = "";
    let resultError = false;
    const filter = new assistantStreamFilter();
    const stderr = [];
    const sink = (event) => {
      if (event.Name === "process.stderr") {
        if (stderr.length < 20) {
          stderr.push(event.Message);
        }
        return;
      }
      if (event.Name !== "process.stdout") {
        return;
      }
      const line = (event.Message || "").trim();
      let events = assistantStreamEvents(line);
      if (req.Executor === "codex") {
        const [text, codexEvents] = assistantCodexEvent(line);
        events = codexEvents;
        if (text !== "") {
          finalText = text;
        }
      } else {
        try {
          const result = JSON.parse(line);
          if (result && result.type === "result") {
            finalText = result.result || "";
            resultError = Boolean(result.is_error);
          }
        } catch (_) {}
      }
      if (typeof onEvent === "function" && Array.isArray(events)) {
        for (const ev of events) {
          if (filter.accept(ev)) {
            onEvent(ev);
          }
        }
      }
    };
    try {
      ExecuteLocalCommand(ctx, dir, command, assistantProviderCredentials(user), sink);
    } catch (err) {
      throw new Error(`${req.Executor} CLI execution failed: ${err.message}`);
    }
    if (finalText.trim() === "" && req.Executor === "codex") {
      return ["", req.SessionID];
    }
    const out = decodeAssistantCLIResult(finalText, resultError, null, null);
    return [out, req.SessionID];
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {}
  }
}

module.exports = {
  assistantExecutor,
  validateAssistantProvider,
  assistantProviderCredentials,
  assistantCodexGuard,
  prepareAlternateAssistantCommand,
  assistantCodexEvent,
  runAlternateAssistantCLI,
};
