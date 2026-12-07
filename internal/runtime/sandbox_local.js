/**
 * @file internal/runtime/sandbox_local.js
 * @description 对应 Go 源文件：internal/runtime/sandbox_local.go
 *
 * 职责与边界：
 * 实现宿主机本地沙箱（`localSandbox`）及控制面本地命令执行入口（`ExecuteLocalCommand`）：
 * 校验工作区目录、构造受控环境变量与独立进程组、绑定命令级 Git HTTPS/SSH 凭据与临时私有 HOME，
 * 并在执行完成后清理凭据与脱敏输出。
 * 不负责容器或进程级隔离（位于 `sandbox_docker.js`、`sandbox_process.js`）及沙箱锁/并发槽管理（位于 `sandbox_manager.js`）。
 *
 * 语法差异说明：
 * - `context.Context` 译为 `AbortSignal`。
 * - Go 多返回值 `(string, error)` / `(*exec.Cmd, error)` 按约定译为成功返回值、失败抛出 `Error`；仅 `error` 译为成功无返回值、失败抛出 `Error`。
 * - `defer` 按 Go 后进先出（LIFO）语义译为嵌套 `try ... finally`。
 * - `prepareRunGitBinding` 在 `run_git_credentials.js` 中为异步函数，因此 `ExecuteLocalCommand` 使用 `async/await`。
 * - 与 `browser.js`、`command_binding.js` 存在同包循环引用，统一在函数内延迟 `require`。
 * - Go 标准库 `os/exec` 与 `syscall` 保留占位引用以维持与 `runCommand` 的 1:1 结构对照。
 */

"use strict";

const fs = require("node:fs"); // Go os
const os = require("node:os"); // Go os.MkdirTemp 基准目录
const path = require("node:path"); // Go path/filepath
const exec = require("os/exec"); // Go os/exec（标准库占位引用，保留原始调用形状）
const syscall = require("syscall"); // Go syscall（标准库占位引用，保留原始调用形状）

const { errProcessNotStarted, runCommand } = require("./process.js"); // 对应 Go 同包哨兵错误与函数
const { appendEnvironment, controlledBaseEnvironment } = require("./sandbox_process.js"); // 对应 Go 同包函数
const {
  prepareRunGitBinding,
  runGitHosts,
  scrubRunGitCredentials,
  runGitEventSink,
  redactRunGitSecrets,
} = require("./run_git_credentials.js"); // 对应 Go 同包函数
const { bindCommandGitSSH } = require("./git_ssh.js"); // 对应 Go 同包函数
const { CommandSpec, RunCredentials } = require("./runtime.js"); // 对应 Go 同包类型

/**
 * 宿主机本地沙箱实现，直接在宿主机工作区目录下执行命令，不启用容器或系统调用隔离。
 * 对应 Go `localSandbox` 结构体（同包 `sandbox_manager.js` 会在原型上挂载 `IsolationEnv`）。
 */
class localSandbox {
  /**
   * 构造本地沙箱实例，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<localSandbox>} [init={}] - 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 沙箱唯一标识 */
    this.id = init.id ?? "";
    /** @type {string} 沙箱绑定的工作区目录路径 */
    this.workspace = init.workspace ?? "";
    /** @type {Record<string, string>} 沙箱级附加环境变量映射 */
    this.environment = init.environment ?? {};
    /** @type {string} 驱动名称（为空时默认返回 `"local"`） */
    this.driver = init.driver ?? "";
  }

  /**
   * 返回本地沙箱的唯一标识。
   * 用于日志记录、凭据绑定及外部识别当前沙箱实例。
   *
   * @returns {string} 沙箱 ID。
   */
  ID() {
    return this.id;
  }

  /**
   * 返回本地沙箱绑定的工作区路径。
   * 用于命令执行与工作区文件操作定位根目录。
   *
   * @returns {string} 工作区目录路径。
   */
  Workspace() {
    return this.workspace;
  }

  /**
   * 返回本地沙箱的驱动名称；未显式设置时默认返回 `"local"`。
   * 用于区分本地沙箱与其他隔离驱动。
   *
   * @returns {string} 沙箱驱动名称。
   */
  Driver() {
    if (this.driver !== "") {
      return this.driver;
    }
    return "local";
  }

  /**
   * 关闭本地沙箱并停止关联到该工作区的宿主机浏览器实例。
   * 在沙箱生命周期结束时调用。
   *
   * @param {AbortSignal | null} _ctx - 取消信号（保留接口签名，当前未使用）。
   * @returns {void} 无返回值。
   */
  Close(_ctx) {
    const { stopHostBrowsers } = require("./browser.js");
    stopHostBrowsers(this.workspace);
  }

  /**
   * 在本地沙箱中准备受控环境并执行指定命令。
   * 若命令构造阶段失败，则包装 `errProcessNotStarted` 抛出。
   *
   * @param {AbortSignal | null} ctx - 取消信号（对应 Go `context.Context`）。
   * @param {CommandSpec} command - 待执行的命令规格。
   * @param {((event: object) => void) | null} sink - 遥测事件接收回调。
   * @returns {string} 子进程合并后的输出文本；失败时抛出 `Error`。
   */
  Exec(ctx, command, sink) {
    const baseEnv = Object.entries(process.env).map(([k, v]) => `${k}=${v ?? ""}`);
    let cmd;
    try {
      cmd = this.command(ctx, command, controlledBaseEnvironment(baseEnv));
    } catch (err) {
      const wrapped = new Error(`${errProcessNotStarted.message}: ${err.message}`);
      wrapped.cause = err;
      throw wrapped;
    }
    return runCommand(cmd, sink, command);
  }

  /**
   * 构造本地执行的 `*exec.Cmd` 对象，校验工作区存在性、拼装受控环境变量并按需配置独立进程组。
   * 仅供 `localSandbox.Exec` 及同包测试/版本探测调用。
   *
   * @param {AbortSignal | null} ctx - 取消信号（对应 Go `context.Context`）。
   * @param {CommandSpec} command - 待执行的命令规格。
   * @param {string[]} base - 经过滤的基准 `KEY=VALUE` 环境变量列表。
   * @returns {object} 构造完成的命令对象（对应 Go `*exec.Cmd`）；参数无效或工作区缺失时抛出 `Error`。
   */
  command(ctx, command, base) {
    const { upsertEnv } = require("./command_binding.js");
    if (!command.Argv || command.Argv.length === 0) {
      throw new Error("empty command");
    }
    let workspace;
    try {
      workspace = path.resolve(this.workspace);
    } catch (err) {
      const wrapped = new Error(`sandbox workspace: ${err.message}`);
      wrapped.cause = err;
      throw wrapped;
    }
    let info;
    try {
      info = fs.statSync(workspace);
    } catch (err) {
      const wrapped = new Error(`sandbox workspace missing ${workspace}: ${err.message}`);
      wrapped.cause = err;
      throw wrapped;
    }
    if (!info.isDirectory()) {
      throw new Error(`sandbox workspace missing ${workspace}: not a directory`);
    }
    const cmd = exec.CommandContext(ctx, command.Argv[0], ...command.Argv.slice(1));
    cmd.Dir = workspace;
    cmd.Env = appendEnvironment(base, this.environment, command.environment);
    cmd.Env = upsertEnv(cmd.Env, "PWD", workspace);
    cmd.Env = upsertEnv(cmd.Env, "GIT_CEILING_DIRECTORIES", path.dirname(workspace));
    cmd.Stdin = command.Stdin;
    if (command.WorkingDir !== "") {
      cmd.Dir = command.WorkingDir;
      cmd.Env = upsertEnv(cmd.Env, "PWD", command.WorkingDir);
    }
    if (command.OwnProcessGroup) {
      cmd.SysProcAttr = new syscall.SysProcAttr({ Setpgid: true });
      cmd.Cancel = () => {
        if (cmd.Process == null) {
          return;
        }
        syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL);
      };
    }
    return cmd;
  }
}

/**
 * 使用与受管沙箱一致的封闭凭据绑定机制在本地执行一条已准备好的命令。
 * 通过临时私有 HOME 隔离控制面工具（如需求澄清等），避免读写操作者的 CLI 状态或污染被检仓库。
 *
 * @param {AbortSignal | null} ctx - 取消信号（对应 Go `context.Context`）。
 * @param {string} workspace - 命令执行所在的工作区目录路径。
 * @param {CommandSpec} command - 待执行的命令规格。
 * @param {RunCredentials} credentials - 本次运行携带的凭据集合。
 * @param {((event: object) => void) | null} sink - 遥测事件接收回调。
 * @returns {Promise<string>} 经过 Git 密钥脱敏后的命令输出文本；失败时抛出 `Error`。
 */
async function ExecuteLocalCommand(ctx, workspace, command, credentials, sink) {
  const { bindCommand } = require("./command_binding.js");
  const sandbox = new localSandbox({ id: "control-plane", workspace });
  const [preparedCommand, closeGit] = await prepareRunGitBinding(ctx, sandbox, command, credentials);
  command = preparedCommand;
  try {
    if (credentials.GitHTTPCredentials != null) {
      credentials.GitHTTPHosts = runGitHosts(credentials);
    }
    let cleanup = null;
    if (command.PrivateHome) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentflow-private-home-"));
      cleanup = () => {
        try {
          fs.rmSync(root, { recursive: true, force: true });
        } catch {
          // 忽略临时目录清理错误，对应 Go `_ = os.RemoveAll(root)`。
        }
      };
      command.PrivateHome = false;
      const env = {};
      for (const [key, value] of Object.entries(command.environment ?? {})) {
        env[key] = value;
      }
      env["HOME"] = root;
      env["TMPDIR"] = path.join(root, "tmp");
      command.environment = env;
      try {
        fs.mkdirSync(command.environment["TMPDIR"], { recursive: true, mode: 0o700 });
      } catch (err) {
        cleanup();
        throw err;
      }
    }
    try {
      const bound = bindCommand(ctx, sandbox, workspace, command, credentials);
      const stopSSH = bindCommandGitSSH(ctx, sandbox, workspace, bound, credentials);
      try {
        const out = sandbox.Exec(ctx, bound, runGitEventSink(sink, credentials));
        return redactRunGitSecrets(out, credentials);
      } finally {
        try {
          scrubRunGitCredentials(ctx, sandbox, workspace, bound, credentials);
        } finally {
          stopSSH();
        }
      }
    } finally {
      if (cleanup !== null) {
        cleanup();
      }
    }
  } finally {
    closeGit();
  }
}

module.exports = {
  localSandbox,
  ExecuteLocalCommand,
};
