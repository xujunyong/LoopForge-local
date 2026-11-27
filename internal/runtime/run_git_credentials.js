"use strict";

/**
 * @file internal/runtime/run_git_credentials.js
 * @description 对应 Go 源文件 `internal/runtime/run_git_credentials.go`。
 * 为 SOP 命令与 Runner 进程提供命令级短生命周期的 Git HTTPS 凭据内存转发绑定，
 * 并在执行结束后清理工作区与私有 HOME 中的 Git 秘密信息、对遥测事件消息中的 Git 令牌做脱敏。
 *
 * Go -> JS 语法与结构差异说明：
 * - `startConversationRelay` 在 `conversation_process.js` 中为异步函数，因此 `prepareRunGitBinding` 与 `RunGitEnvironment` 按 `async` 表达，成功返回二元组 `[结果, closeRelay]`，失败抛出 `Error`。
 * - `context.WithoutCancel(ctx)` 在 JS `AbortSignal` 语义下等价于传入 `null`（不可取消信号）。
 * - `gitCredentialReply` 在 `git_credential_helper.js` 中未导出，此处直接构造与之 JSON 字段完全一致的对象字面量。
 */

const crypto = require("crypto");
const path = require("path");
const { HTTPSHostScope } = require("../gitwork/https_host.js"); // 待翻译
const { SessionGatewayEnv, GitHostsEnv, gitCredentialMethod } = require("./git_credential_helper.js");
const { workspaceGitHosts, bindWorkspaceGitEnvironment } = require("./command_binding.js");
const { WithCommandEnvironment, CommandEnvironment } = require("./remote_sandbox.js");
const { startConversationRelay } = require("./conversation_process.js");
const { ScrubWorkspaceGitSecrets } = require("./git_workspace_scrub.js");
const { sandboxDriver } = require("./runner.js");
const { CommandSpec, BindGit } = require("./runtime.js"); // 待翻译

/** 需要在 Runner Git 环境中显式置空的常见 Git/CLI 令牌环境变量清单。 */
const workspaceGitSecretEnvironment = [
  "AGENTFLOW_GIT_TOKEN",
  "AGENTFLOW_GIT_HTTP_USER",
  "AGENTFLOW_GIT_HTTP_PASSWORD",
  "AGENTFLOW_GIT_HTTP_HOST",
  "AGENTFLOW_GIT_HTTP_URL_HOST",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GITLAB_TOKEN",
  "GLAB_TOKEN",
  "TEA_TOKEN",
  "CNB_TOKEN",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_CONFIG_PARAMETERS",
];

/**
 * 为声明了 `BindGit` 的 SOP 命令准备短生命周期的内存 Git 凭据中继，
 * 使令牌仅驻留内存而不落入环境变量或传递给下游节点的工作区快照。
 *
 * @param {AbortSignal | null} signal - 取消信号（对应 Go `context.Context`）。
 * @param {object} sandbox - 目标执行沙箱（`Sandbox`）。
 * @param {CommandSpec} command - 原始命令规格。
 * @param {object} credentials - 运行凭据集合（`RunCredentials`）。
 * @returns {Promise<[CommandSpec, () => void]>} 返回 `[绑定后的命令规格, 关闭中继的清理函数]`；失败时抛出 `Error`。
 */
async function prepareRunGitBinding(signal, sandbox, command, credentials) {
  const noop = () => {};
  let bind = false;
  for (const binding of command.CredentialBindings ?? []) {
    if (binding === BindGit) {
      bind = true;
    }
  }
  if (!bind) {
    return [command, noop];
  }
  let bound = new CommandSpec(command);
  if (!bound.PrivateHome && (!bound.environment || !bound.environment["HOME"])) {
    bound.PrivateHome = true;
  }
  const hosts = {};
  const secrets = {};
  for (const [host, credential] of Object.entries(credentials.GitHTTPCredentials ?? {})) {
    if (credential && credential.Token !== "") {
      hosts[host] = credential.Platform;
      secrets[host] = credential;
    }
  }
  // 将主机平台列表与密钥快照分离，保持 SOP BindGit 与对话 BindGitWorkspace 的语义区分。
  credentials = { ...credentials, GitHTTPHosts: hosts };
  bound = WithCommandEnvironment(bound, { [GitHostsEnv]: workspaceGitHosts(hosts) });
  if (Object.keys(secrets).length === 0) {
    return [bound, noop];
  }
  const token = crypto.randomBytes(24).toString("hex");
  const [base, closeRelay] = await startConversationRelay(
    signal,
    token,
    (reqSignal, _toolName, raw) => {
      let result = { username: "", password: "", password_expiry_utc: 0, platform: "" };
      const rawBuf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ""), "utf8");
      let request = null;
      if (rawBuf.length <= 4096) {
        try {
          request = JSON.parse(rawBuf.toString("utf8"));
        } catch {
          request = null;
        }
      }
      if (
        request != null &&
        request.method === gitCredentialMethod &&
        request.params != null &&
        request.params.Protocol === "https"
      ) {
        try {
          const host = HTTPSHostScope(request.params.Host);
          if (!reqSignal || !reqSignal.aborted) {
            const credential = secrets[host];
            if (credential != null) {
              const username =
                typeof credential.GitUsername === "function" ? credential.GitUsername() : credential.Username ?? "";
              result = {
                username,
                password: credential.Token,
                password_expiry_utc: 0,
                platform: credential.Platform,
              };
              if (credential.ExpiresAt instanceof Date && !Number.isNaN(credential.ExpiresAt.getTime())) {
                result.password_expiry_utc = Math.floor(credential.ExpiresAt.getTime() / 1000);
              }
            }
          }
        } catch {
          // 非法主机名或取消信号时返回空凭据，由客户端按未配置处理。
        }
      }
      return Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), "utf8");
    },
    sandboxDriver(sandbox) === "docker"
  );
  bound = WithCommandEnvironment(bound, {
    [SessionGatewayEnv]: base + "/internal/agent-tools/" + token + "/mcp",
  });
  return [bound, closeRelay];
}

/**
 * 为已由守护进程准备好执行器凭据的 Runner 进程构建短生命周期 Git 凭据环境变量与中继，
 * 显式清空宿主机可能遗留的 Git 令牌环境变量并绑定工作区 Git 配置。
 *
 * @param {AbortSignal | null} signal - 取消信号（对应 Go `context.Context`）。
 * @param {object} sandbox - 目标执行沙箱（`Sandbox`）。
 * @param {string} workspace - 工作区目录路径。
 * @param {object} credentials - 运行凭据集合（`RunCredentials`）。
 * @returns {Promise<[Record<string, string>, () => void]>} 返回 `[Git 环境变量映射表, 关闭中继的清理函数]`；失败时抛出 `Error`。
 */
async function RunGitEnvironment(signal, sandbox, workspace, credentials) {
  const [command, closeRelay] = await prepareRunGitBinding(
    signal,
    sandbox,
    new CommandSpec({ CredentialBindings: [BindGit] }),
    credentials
  );
  const credsCopy = { ...credentials, GitHTTPHosts: runGitHosts(credentials) };
  const env = CommandEnvironment(command);
  for (const key of workspaceGitSecretEnvironment) {
    env[key] = "";
  }
  try {
    bindWorkspaceGitEnvironment(signal, sandbox, workspace, env, credsCopy);
  } catch (err) {
    closeRelay();
    throw err;
  }
  return [env, closeRelay];
}

/**
 * 在命令结束后使用不可取消的上下文清理工作区及位于工作区内的私有 HOME 中的 Git 凭据文件。
 *
 * @param {AbortSignal | null} _signal - 原始取消信号（清理阶段忽略取消，对应 Go `context.WithoutCancel`）。
 * @param {object} sandbox - 执行沙箱实例。
 * @param {string} workspace - 宿主机工作区路径。
 * @param {CommandSpec} command - 已执行的命令规格。
 * @param {object} _credentials - 运行凭据集合（保留与 Go 一致的函数签名）。
 * @returns {void} 无返回值。
 */
function scrubRunGitCredentials(_signal, sandbox, workspace, command, _credentials) {
  let home = (command.environment ?? {})["HOME"] ?? "";
  if (sandboxDriver(sandbox) === "docker" && home.startsWith("/workspace/")) {
    home = path.join(workspace, ...home.slice("/workspace/".length).split("/"));
  }
  const homes = [];
  if (home !== "") {
    const rel = path.relative(workspace, home);
    if (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) {
      homes.push(home);
    }
  }
  // 对应 Go context.WithoutCancel(ctx)：清理动作不受原请求取消影响。
  ScrubWorkspaceGitSecrets(null, homes, workspace);
}

/**
 * 从运行凭据中提取所有非空令牌对应的 Git 主机到平台类型映射表。
 *
 * @param {object} credentials - 运行凭据集合（`RunCredentials`）。
 * @returns {Record<string, string>} 主机名到平台标识的映射表。
 */
function runGitHosts(credentials) {
  const hosts = {};
  for (const [host, credential] of Object.entries(credentials.GitHTTPCredentials ?? {})) {
    if (credential && credential.Token !== "") {
      hosts[host] = credential.Platform;
    }
  }
  return hosts;
}

/**
 * 对文本中出现的 Git 令牌明文、URL 查询/路径编码形式及无填充 Basic Base64 形式统一替换为 `[redacted]`。
 *
 * @param {string} text - 待脱敏的原始文本。
 * @param {object} credentials - 运行凭据集合（`RunCredentials`）。
 * @returns {string} 脱敏后的文本。
 */
function redactRunGitSecrets(text, credentials) {
  for (const credential of Object.values(credentials.GitHTTPCredentials ?? {})) {
    if (!credential || credential.Token === "") {
      continue;
    }
    const username =
      typeof credential.GitUsername === "function" ? credential.GitUsername() : credential.Username ?? "";
    const queryEscaped = encodeURIComponent(credential.Token).replaceAll("%20", "+");
    const pathEscaped = encodeURIComponent(credential.Token);
    const basicRaw = Buffer.from(username + ":" + credential.Token, "utf8")
      .toString("base64")
      .replace(/=+$/, "");
    for (const secret of [credential.Token, queryEscaped, pathEscaped, basicRaw]) {
      if (secret !== "") {
        text = text.replaceAll(secret, "[redacted]");
      }
    }
  }
  return text;
}

/**
 * 包装遥测事件接收回调，在转发前自动对每条事件的 `Message` 字段执行 Git 令牌脱敏。
 *
 * @param {((event: object) => void) | null} sink - 原始遥测事件回调。
 * @param {object} credentials - 运行凭据集合（`RunCredentials`）。
 * @returns {((event: object) => void) | null} 包装后的脱敏回调；当 `sink` 为空时返回 `null`。
 */
function runGitEventSink(sink, credentials) {
  if (sink == null) {
    return null;
  }
  return (event) => {
    const redacted = { ...event, Message: redactRunGitSecrets(event.Message ?? "", credentials) };
    sink(redacted);
  };
}

module.exports = {
  prepareRunGitBinding,
  RunGitEnvironment,
  workspaceGitSecretEnvironment,
  scrubRunGitCredentials,
  runGitHosts,
  redactRunGitSecrets,
  runGitEventSink,
};
