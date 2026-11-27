"use strict";

/**
 * @file internal/runtime/remote_sandbox.js
 * @description 对应 Go 源文件 `internal/runtime/remote_sandbox.go`。
 * 为远端 CLI Runner 任务工作区提供沙箱打开入口、任务级命令环境变量读写封装，
 * 以及向已打开沙箱绑定运行凭据的包装函数。
 *
 * Go -> JS 语法与结构差异说明：
 * - `runtime.GOOS` 在 Node.js 中由 `process.platform` 映射（`"win32"` 对应 `"windows"`）。
 * - `managedSandbox` 的并发槽位 channel 在单线程 JS 中以固定容量占位对象/字段保留结构对应。
 */

const fs = require("fs");
const { ResolveSandboxDriver } = require("../domain/assets.js");
const { createDriverSandbox, managedSandbox } = require("./sandbox_manager.js"); // 待翻译
const { mergeEnvironmentMaps } = require("./sandbox_environment.js"); // 待翻译
const { bindRunnerLoginLease } = require("./runner_login_lease.js"); // 待翻译
const { CommandSpec } = require("./runtime.js"); // 待翻译

/**
 * 在已有的 Runner 任务工作区路径上打开一个沙箱实例；
 * 与 `Manager.AcquireRun` 不同，该函数不负责挑选控制面工作区，路径与生命周期由调用方自行管理。
 *
 * @param {AbortSignal | null} signal - 取消信号（对应 Go `context.Context`）。
 * @param {string} id - 沙箱标识。
 * @param {string} workspace - Runner 任务工作区目录路径。
 * @param {object} profile - 沙箱配置（`domain.SandboxProfile`）。
 * @param {object} requirements - 沙箱需求声明（`SandboxRequirements`）。
 * @param {object} resources - 沙箱资源定义（`SandboxResources`）。
 * @returns {object} 创建好的沙箱实例（`Sandbox`）；参数无效、目录创建或驱动初始化失败时抛出 `Error`。
 */
function OpenRemoteSandbox(signal, id, workspace, profile, requirements, resources) {
  if ((workspace ?? "").trim() === "") {
    throw new Error("runner sandbox workspace is required");
  }
  const goos = process.platform === "win32" ? "windows" : process.platform;
  profile = { ...profile };
  profile.Driver = ResolveSandboxDriver(profile.Driver, goos);
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  return createDriverSandbox(signal, "runner sandbox", id, workspace, profile, requirements, resources.Dockerfile);
}

/**
 * 向已构造的命令规格中合并任务级环境变量，并同步绑定 Runner 登录租约信息，
 * 避免向外暴露 `CommandSpec` 内部执行字段。
 *
 * @param {CommandSpec} command - 原始命令规格。
 * @param {Record<string, string>} values - 待合并的任务级环境变量键值表。
 * @returns {CommandSpec} 合并环境变量并绑定登录租约后的新命令规格。
 */
function WithCommandEnvironment(command, values) {
  const bound = new CommandSpec(command);
  bound.environment = mergeEnvironmentMaps(command.environment, values);
  return bindRunnerLoginLease(bound);
}

/**
 * 返回命令规格内部任务级环境变量的浅拷贝，供不经过 `Sandbox.Exec` 绑定层的 Runner 守护进程直接拉起命令。
 *
 * @param {CommandSpec} command - 已准备好的命令规格。
 * @returns {Record<string, string>} 任务级环境变量副本。
 */
function CommandEnvironment(command) {
  return mergeEnvironmentMaps(null, command.environment);
}

/**
 * 将运行凭据绑定到已打开的执行沙箱上；调用方仍保留沙箱所有权，
 * 准备工作辅助函数不得独立于所有权方关闭该包装对象。
 *
 * @param {object | null} sandbox - 已打开的沙箱实例（`Sandbox`）。
 * @param {object} credentials - 运行凭据集合（`RunCredentials`）。
 * @returns {object | null} 绑定了凭据的沙箱实例；若 `sandbox` 为空则返回 `null`。
 */
function WithSandboxCredentials(sandbox, credentials) {
  if (sandbox == null) {
    return null;
  }
  if (sandbox instanceof managedSandbox) {
    sandbox.SetCredentials(credentials);
    return sandbox;
  }
  return new managedSandbox({
    Sandbox: sandbox,
    workspace: sandbox.Workspace(),
    credentials,
    slots: 1,
  });
}

module.exports = {
  OpenRemoteSandbox,
  WithCommandEnvironment,
  CommandEnvironment,
  WithSandboxCredentials,
};
