"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_engine_agentcli.go
 * 职责边界：准备各第三方 Agent CLI（Kimi、Cursor、DeepSeek、ZCode、OpenCode、Antigravity 等）的
 * 单轮对话调用配置（MCP 写入、系统提示词文件、命令构造、流式输出转译与原生会话 ID 持久化）。
 */

const fs = require("fs");
const path = require("path");
const {
  WriteAgentCLIMCPConfig,
  AgentCLIHome,
  AgentCLIMCPOptions,
  AgentCLIKimi,
} = require("../runtime/agent_cli.js");
const {
  WriteKimiConversationAgent,
  AgentCLICommand,
  AgentCLICommandOptions,
} = require("../runtime/provider_agentcli.js");
const { NewAgentCLITranslator } = require("../runtime/agent_cli_stream.js");
const { BindAgentCLI, RunCredentials } = require("../runtime/runtime.js");
const {
  assistantCLIInvocation,
  readAssistantMCPServers,
  codexConfigKeyRe,
} = require("./assistant_engine_cli.js");

/**
 * 准备单轮第三方 Agent CLI 的非交互调用配置，默认在非工作区模式下仅保留会话 MCP 网关并禁用原生编辑/Shell/Web 工具。
 * @param {string} kind Agent CLI 类型标识（如 "kimi"、"cursor"）。
 * @param {object} o 调用准备选项（assistantEngineInvocationOpts）。
 * @returns {assistantCLIInvocation} 准备完成的 CLI 调用对象；读取/写入失败时抛出错误。
 */
function prepareAssistantAgentCLIInvocation(kind, o) {
  const servers = readAssistantMCPServers(o.Config);
  const entries = {};
  for (const [id, server] of Object.entries(servers || {})) {
    const entry = {};
    for (const [key, value] of Object.entries(server || {})) {
      // 剔除 CodeBuddy 专用的按工具 defer_loading 扩展字段。
      if (key !== "tools") {
        entry[key] = value;
      }
    }
    if (typeof entry.url === "string" && entry.url.trim() !== "") {
      entry.type = "http";
    }
    entries[id] = entry;
  }
  WriteAgentCLIMCPConfig(
    kind,
    new AgentCLIHome({ Base: o.Root, Rel: "home" }),
    entries,
    new AgentCLIMCPOptions({ ReadOnly: !o.Workspace })
  );
  let resume = "";
  if (o.Resume) {
    resume = readAgentCLISession(o.Root, kind, o.SessionID);
    if (!agentCLISessionValid(resume)) {
      return new assistantCLIInvocation({ resumeMissing: true });
    }
  }
  const systemFile = path.join(o.Root, kind + "-system.md");
  fs.writeFileSync(systemFile, o.SystemPrompt, { mode: 0o600 });
  let agentFile = "";
  if (kind === AgentCLIKimi) {
    agentFile = path.join(o.Root, "kimi-agent.md");
    // Kimi 在会话创建时绑定 agent，保持原生工具稳定，由单次调用的 PreToolUse 钩子控制权限。
    WriteKimiConversationAgent(agentFile, o.SystemPrompt, false);
  }
  const command = AgentCLICommand(
    kind,
    new AgentCLICommandOptions({
      Binary: o.Bin,
      Model: o.Model,
      Effort: o.Effort,
      Resume: resume,
      Prompt: o.Prompt,
      SystemPrompt: o.SystemPrompt,
      SystemPromptFile: systemFile,
      Chat: true,
      Workspace: o.Workspace,
      AgentFile: agentFile,
      RunnerLogin: o.RunnerLogin,
      ImagePaths: o.ImagePaths,
      ImageInput: o.ImageInput,
    })
  );
  command.CredentialBindings = [BindAgentCLI];
  const translate = NewAgentCLITranslator(kind);
  const nativeRef = { value: "" };
  return new assistantCLIInvocation({
    command,
    credentials: new RunCredentials({ AgentCLI: { [kind]: o.User } }),
    sessionRef: resume,
    translate: (line) => {
      const out = translate(line);
      for (let i = 0; i < out.length; i++) {
        out[i] = assistantAgentCLILine(kind, out[i], nativeRef);
        if (!o.ReviewOnly && agentCLISessionValid(nativeRef.value)) {
          try {
            writeAgentCLISession(o.Root, kind, o.SessionID, nativeRef.value);
          } catch (_) {
            // 忽略实时写入原生会话映射失败
          }
        }
      }
      return out;
    },
    finish: () => {
      if (!o.ReviewOnly && agentCLISessionValid(nativeRef.value)) {
        try {
          writeAgentCLISession(o.Root, kind, o.SessionID, nativeRef.value);
        } catch (_) {
          // 忽略收尾写入原生会话映射失败
        }
      }
    },
  });
}

/**
 * 从转译后的单行事件中提取原生会话 ID，并将 is_error 的 result 行转为 error 事件行以便主管道识别。
 * @param {string} kind Agent CLI 类型标识。
 * @param {string} line 转译后的单行 JSON 文本。
 * @param {{ value: string }} nativeRef 原生会话 ID 引用容器（对应 Go `*string`）。
 * @returns {string} 处理后的单行 JSON 文本。
 */
function assistantAgentCLILine(kind, line, nativeRef) {
  const { assistantEngineLabel } = require("./assistant_engines.js");
  const { codexLine } = require("./assistant_engine_codex.js");
  let event;
  try {
    event = JSON.parse(line);
  } catch (_) {
    return line;
  }
  if (!event || typeof event !== "object") {
    return line;
  }
  const id = typeof event.session_id === "string" ? event.session_id.trim() : "";
  if (id !== "") {
    nativeRef.value = id;
  }
  if (event.type !== "result" || !event.is_error) {
    return line;
  }
  let message = typeof event.result === "string" ? event.result.trim() : "";
  if (message === "") {
    message = assistantEngineLabel(kind) + " 本轮执行失败";
  }
  return codexLine({ type: "error", error: message, session_id: nativeRef.value });
}

/**
 * 校验原生 Agent CLI 会话 ID 是否合法，防止以 "-" 开头或含非法字符的参数注入。
 * @param {string} id 原生会话 ID。
 * @returns {boolean} 是否合法。
 */
function agentCLISessionValid(id) {
  return id !== "" && id[0] !== "-" && codexConfigKeyRe.test(id);
}

/**
 * 返回指定会话根目录下的 agent-cli-sessions.json 文件路径。
 * @param {string} root 会话工作根目录。
 * @returns {string} 映射文件完整路径。
 */
function agentCLISessionsPath(root) {
  return path.join(root, "agent-cli-sessions.json");
}

/**
 * 读取指定 Agent CLI 与会话 ID 对应的原生会话 ID。
 * @param {string} root 会话工作根目录。
 * @param {string} kind Agent CLI 类型标识。
 * @param {string} sessionID 平台会话 ID。
 * @returns {string} 原生会话 ID；不存在时返回空字符串。
 */
function readAgentCLISession(root, kind, sessionID) {
  let sessions = {};
  try {
    const data = fs.readFileSync(agentCLISessionsPath(root), "utf8");
    const parsed = JSON.parse(data);
    if (parsed && typeof parsed === "object") {
      sessions = parsed;
    }
  } catch (_) {
    // 文件不存在或内容损坏时视为空映射
  }
  return sessions[kind + ":" + sessionID] || "";
}

/**
 * 将指定 Agent CLI 与会话 ID 对应的原生会话 ID 持久化到 agent-cli-sessions.json。
 * @param {string} root 会话工作根目录。
 * @param {string} kind Agent CLI 类型标识。
 * @param {string} sessionID 平台会话 ID。
 * @param {string} native 原生会话 ID。
 * @returns {void} 无返回值；写入失败时抛出错误。
 */
function writeAgentCLISession(root, kind, sessionID, native) {
  let sessions = {};
  try {
    const data = fs.readFileSync(agentCLISessionsPath(root), "utf8");
    const parsed = JSON.parse(data);
    if (parsed && typeof parsed === "object") {
      sessions = parsed;
    }
  } catch (_) {
    // 文件不存在时新建映射
  }
  sessions[kind + ":" + sessionID] = native;
  const data = JSON.stringify(sessions);
  fs.writeFileSync(agentCLISessionsPath(root), data, { mode: 0o600 });
}

module.exports = {
  prepareAssistantAgentCLIInvocation,
  assistantAgentCLILine,
  agentCLISessionValid,
  agentCLISessionsPath,
  readAgentCLISession,
  writeAgentCLISession,
};
