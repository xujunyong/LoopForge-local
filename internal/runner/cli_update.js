// cli_update.js —— 对应 Go 文件：internal/runner/cli_update.go
//
// 文件作用与职责边界：
// 负责在 Runner 宿主机上检测原生安装的 Agent CLI 是否提供自更新子命令、
// 构造隔离的更新环境变量并在空闲时执行原生 CLI 自更新与版本刷新。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(d *Daemon) applyNativeCLIUpdate(...)` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `d.updateMu.TryLock()` / `Unlock()` 属于并发互斥，单线程 JS 中保留标志检查语义或通过 `try ... finally` 维持结构对应；
// - Go 的 `exec.CommandContext` 译为 `child_process.spawnSync` 并传入 `timeout`；
// - Go 的非阻塞 channel 发送 `select { case d.heartbeatWake <- struct{}{}: default: }` 译为唤醒回调/队列触发。

"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { RunnerMaintenanceResult } = require("../domain/runner_workspace.js");
const { Daemon } = require("./daemon.js"); // 待翻译

/**
 * 通过运行 `binary --help` 解析帮助文本中的命令段，判断目标 CLI 是否声明了指定的更新子命令。
 * 使用场景：执行原生 CLI 自更新前确认该二进制支持自更新子命令。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} binary CLI 可执行文件绝对路径。
 * @param {string} subcommand 期望匹配的更新子命令名（如 `update`）。
 * @returns {boolean} 帮助文本中是否包含该更新子命令。
 */
function cliListsUpdate(ctx, binary, subcommand) {
  if (ctx && ctx.aborted) {
    return false;
  }
  const res = spawnSync(binary, ["--help"], {
    cwd: os.tmpdir(),
    env: envArrayToObject(cliUpdateEnvironment(binary)),
    timeout: 4 * 1000,
    encoding: "utf8",
  });
  if (res.error || res.status !== 0) {
    return false;
  }
  const out = (res.stdout ?? "") + (res.stderr ?? "");
  let inCommands = false;
  for (const line of out.split("\n")) {
    const trimmed = line.trim();
    switch (trimmed.toLowerCase()) {
      case "commands:":
      case "available commands:":
      case "available subcommands:":
        inCommands = true;
        continue;
      case "":
        continue;
      default:
        break;
    }
    if (line === trimmed) {
      inCommands = false;
    }
    if (!inCommands) {
      continue;
    }
    const fields = trimmed.split(/\s+/);
    let name = fields[0];
    if (name === path.basename(binary) && fields.length > 1) {
      name = fields[1];
    }
    if (name.split("|").includes(subcommand)) {
      return true;
    }
  }
  return false;
}

/**
 * 构造执行 CLI `--help` 与自更新子命令时使用的环境变量白名单数组（`KEY=VALUE` 形式）。
 * 使用场景：`cliListsUpdate` 与 `applyNativeCLIUpdate` 启动子进程前准备隔离环境。
 *
 * @param {string} binary CLI 可执行文件路径。
 * @returns {string[]} 形如 `KEY=VALUE` 的环境变量列表。
 */
function cliUpdateEnvironment(binary) {
  const { extraSearchPaths } = require("./detect.js"); // 待翻译
  const paths = [path.dirname(binary), ...extraSearchPaths(), process.env.PATH ?? ""];
  const env = [`PATH=${paths.join(path.delimiter)}`, "CI=1", "NO_COLOR=1"];
  const allowKeys = [
    "HOME",
    "USERPROFILE",
    "USER",
    "LOGNAME",
    "LANG",
    "SHELL",
    "TMPDIR",
    "LOCALAPPDATA",
    "APPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
  ];
  for (const key of allowKeys) {
    if (Object.prototype.hasOwnProperty.call(process.env, key)) {
      env.push(`${key}=${process.env[key]}`);
    }
  }
  return env;
}

/**
 * 将 `KEY=VALUE` 环境变量数组转换为 Node `spawnSync` 所需的对象映射。
 *
 * @param {string[]} pairs `KEY=VALUE` 列表。
 * @returns {Object.<string, string>} 环境变量键值对象。
 */
function envArrayToObject(pairs) {
  const obj = {};
  for (const entry of pairs) {
    const idx = entry.indexOf("=");
    if (idx >= 0) {
      obj[entry.slice(0, idx)] = entry.slice(idx + 1);
    }
  }
  return obj;
}

/**
 * 返回提示用户在执行机器上按原安装方式手动更新的维护结果对象。
 * 使用场景：CLI 不支持自更新或输出表明需通过包管理器手动更新时返回。
 *
 * @returns {RunnerMaintenanceResult} 状态为 `"manual"` 的维护结果对象。
 */
function cliUpdateManualResult() {
  return new RunnerMaintenanceResult({
    Status: "manual",
    Message: "请在执行机器上使用该 CLI 原来的安装方式更新",
  });
}

/**
 * 对指定原生安装的 CLI 运行时执行自更新，更新成功后刷新宿主机运行时版本并唤醒心跳上报。
 * 使用场景：Runner 维护命令要求升级非受管原生 CLI 时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {Object} rt 当前检测到的运行时描述（`domain.RunnerRuntime`）。
 * @returns {RunnerMaintenanceResult} 更新结果（`updated` / `current` / `manual` / `failed`）。
 */
Daemon.prototype.applyNativeCLIUpdate = function applyNativeCLIUpdate(ctx, rt) {
  const { defaultProviders } = require("./detect.js"); // 待翻译
  const index = defaultProviders.findIndex((spec) => spec.Kind === rt.Provider);
  if (index < 0 || defaultProviders[index].Update === "" || rt.BinaryPath === "") {
    return cliUpdateManualResult();
  }
  const spec = defaultProviders[index];
  if (!cliListsUpdate(ctx, rt.BinaryPath, spec.Update)) {
    return cliUpdateManualResult();
  }
  if (this.updateLocked) {
    return new RunnerMaintenanceResult({ Status: "failed", Message: "机器上有运行中的工作，请空闲后重试" });
  }
  this.updateLocked = true;
  try {
    if (this.updateReady || this.runnerExecutionActive()) {
      return new RunnerMaintenanceResult({ Status: "failed", Message: "机器上有运行中的工作，请空闲后重试" });
    }
    let dir;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-cli-update-"));
    } catch {
      return new RunnerMaintenanceResult({ Status: "failed", Message: "无法创建 CLI 更新目录" });
    }
    try {
      const res = spawnSync(rt.BinaryPath, [spec.Update], {
        cwd: dir,
        env: envArrayToObject(cliUpdateEnvironment(rt.BinaryPath)),
        encoding: "utf8",
      });
      const out = (res.stdout ?? "") + (res.stderr ?? "");
      if (!(ctx && ctx.aborted) && cliUpdateRequiresManual(out)) {
        return cliUpdateManualResult();
      }
      if (res.error || res.status !== 0) {
        const err = res.error ?? new Error(`exit status ${res.status}`);
        console.log(`native CLI update (${rt.Provider}): ${err.message}`);
        return new RunnerMaintenanceResult({
          Status: "failed",
          Message: "CLI 自更新失败，请检查执行机器的网络和安装状态",
        });
      }
      this.refreshRuntimes(ctx);
      if (typeof this.wakeHeartbeat === "function") {
        this.wakeHeartbeat();
      }
      for (const updated of this.currentRuntimes()) {
        if (updated.Provider !== rt.Provider || updated.Version === "") {
          continue;
        }
        let status = "updated";
        if (updated.Version === rt.Version) {
          status = "current";
        }
        return new RunnerMaintenanceResult({ Status: status, Version: updated.Version });
      }
      return new RunnerMaintenanceResult({
        Status: "failed",
        Message: "CLI 更新后无法读取版本，请在执行机器上检查安装",
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    this.updateLocked = false;
  }
};

/**
 * 检查自更新命令输出是否包含要求通过包管理器或手动更新的典型提示文案。
 * 使用场景：`applyNativeCLIUpdate` 区分可重试错误与需人工手动更新场景。
 *
 * @param {string} output CLI 自更新命令的合并标准输出与标准错误文本。
 * @returns {boolean} 是否需要提示用户手动更新。
 */
function cliUpdateRequiresManual(output) {
  const lower = (output ?? "").toLowerCase();
  const patterns = [
    "update manually",
    "upgrade manually",
    "manual update",
    "manual upgrade",
    "update through the package manager",
    "use your package manager",
    "not supported for this installation",
    "not installed via",
    "cannot self-update",
  ];
  for (const message of patterns) {
    if (lower.includes(message)) {
      return true;
    }
  }
  return false;
}

module.exports = {
  cliListsUpdate,
  cliUpdateEnvironment,
  cliUpdateManualResult,
  cliUpdateRequiresManual,
};
