"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_diagnostic_environment.go
 * 职责边界：采集当前 API 实例的诊断运行环境信息（版本、操作系统、架构、实例 ID 等），
 * 并在每次 CLI 尝试启动前记录二进制来源、目标端点、协议与思考强度等脱敏诊断配置。
 */

const path = require("path");
const { AssistantDiagnosticEnvironment } = require("../domain/assistant_diagnostics.js");
const { newAssistantSessionID } = require("./assistant_session.js"); // 尚未转写的同包文件，保留未来路径

/**
 * 当前 API 进程实例的静态诊断环境基线。
 * 注：Go 使用 runtime.Version()/GOOS/GOARCH，JS 侧以 process.version/platform/arch 对应。
 */
const assistantDiagnosticInstance = new AssistantDiagnosticEnvironment({
  PlatformVersion: "development",
  GoVersion: process.version,
  OS: process.platform,
  Arch: process.arch,
  InstanceID: "api-" + newAssistantSessionID(),
  InstanceStartedAt: new Date(),
});

/**
 * 返回当前实例的诊断环境信息副本。
 * 注：Go 侧会尝试通过 debug.ReadBuildInfo 读取主模块版本与 VCS 修订信息，JS 环境无对应构建元数据时沿用默认实例信息。
 * @returns {AssistantDiagnosticEnvironment} 当前实例的诊断环境对象。
 */
function assistantDiagnosticEnvironment() {
  const e = new AssistantDiagnosticEnvironment({ ...assistantDiagnosticInstance });
  return e;
}

/**
 * 在开始执行 CLI 前，记录当前尝试的端点、协议、二进制来源与思考强度等诊断元数据。
 * 跨文件方法，挂载于 assistantDiagnosticAttempt.prototype。
 * @param {string} bin 实际执行的 CLI 二进制路径。
 * @param {object} req 助手 CLI 请求对象（assistantCLIRequest）。
 * @returns {void} 无返回值。
 */
function configureAttempt(bin, req) {
  if (!this) {
    return;
  }
  const { assistantModelEngine, assistantRequestModel } = require("./assistant_engines.js");
  const { sanitizeAssistantDiagnostic } = require("./assistant_diagnostics.js");
  const [engine] = assistantModelEngine(assistantRequestModel(req.Executor, req.Model));
  let endpoint = "";
  let protocol = "stream-json";
  switch (engine) {
    case "codex":
      endpoint = this.user.CodexBaseURL;
      protocol = "responses / app-server JSON-RPC";
      if (endpoint === "") {
        endpoint = "https://api.openai.com/v1";
      }
      break;
    case "claude-code":
      endpoint = this.user.ClaudeCodeBaseURL;
      protocol = "messages / stream-json";
      if (endpoint === "") {
        endpoint = "https://api.anthropic.com";
      }
      break;
    case "codebuddy": {
      // CLI 内部自行选择端点，不猜测主机名。
      let env = (this.user.CodeBuddyInternetEnvironment || "").trim();
      if (env === "") {
        env = "default";
      }
      endpoint = "CLI-managed (" + env + ")";
      break;
    }
    default: {
      const credential = (this.user.AgentCLICredentials && this.user.AgentCLICredentials[engine]) || {};
      endpoint = credential.BaseURL || "";
      protocol = credential.Protocol || "";
      break;
    }
  }
  // 网关可能在路径中包含密钥（/v1/<key>/...），仅保留协议与主机即可定位目标服务。
  if (endpoint !== "") {
    try {
      const u = new URL(endpoint);
      if (u.host !== "") {
        endpoint = u.protocol + "//" + u.host;
      }
    } catch (_) {
      // 非标准 URL 保持原值，后续统一脱敏。
    }
  }
  let binarySource = "discovered";
  let key = "AGENTFLOW_" + engine.replace(/-/g, "_").toUpperCase() + "_BIN";
  if (engine === "claude-code") {
    key = "AGENTFLOW_CLAUDE_BIN";
  }
  if (!req.RemoteBinary) {
    const overrideBin = (process.env[key] || "").trim();
    const managedRoot = (process.env.AGENTFLOW_MANAGED_CLI_ROOT || "").trim();
    if (overrideBin === bin) {
      binarySource = "explicit_override";
    } else if (managedRoot !== "" && bin.startsWith(path.normalize(managedRoot) + path.sep)) {
      binarySource = "managed_inventory";
    }
  }
  this.update((attempt) => {
    attempt.VersionSource = "not_reported";
    attempt.BinarySource = binarySource;
    attempt.Endpoint = sanitizeAssistantDiagnostic(endpoint, this.user, 300);
    attempt.Protocol = sanitizeAssistantDiagnostic(protocol, this.user, 80);
    attempt.Effort = sanitizeAssistantDiagnostic(req.Effort, this.user, 40);
  });
}

/**
 * 将本文件的诊断环境配置方法挂载到 assistantDiagnosticAttempt 原型上。
 * @param {Function} AttemptClass assistantDiagnosticAttempt 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantDiagnosticEnvironmentMethods(AttemptClass) {
  AttemptClass.prototype.configure = configureAttempt;
}

module.exports = {
  assistantDiagnosticInstance,
  assistantDiagnosticEnvironment,
  attachAssistantDiagnosticEnvironmentMethods,
};
