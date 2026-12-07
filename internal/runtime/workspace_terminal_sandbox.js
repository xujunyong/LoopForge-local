// workspace_terminal_sandbox.js —— 对应 Go 文件：internal/runtime/workspace_terminal_sandbox.go
//
// 文件作用与职责边界：
// 负责在具体沙箱驱动（`localSandbox`、`processSandbox`、`dockerSandbox`）上构造交互式终端启动命令、
// 绑定终端专属 Git 凭证中继、计算与探测沙箱执行环境代际标识（`SandboxEnvironmentIdentity` /
// `ReadSandboxEnvironmentIdentity`）、以及按根目录边界安全清理终端临时家目录和 Docker 容器内残留进程。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(*exec.Cmd, string, error)` 译为成功返回 `[cmd, home]`、失败 `throw Error`；
// - Go 的 `sync.Map`（`terminalGitRelays`）译为 `Map`；`sync.OnceValue` 译为闭包缓存函数；
// - `dockerSandbox` 类型定义于 `sandbox_docker.js`，其 `terminalCommand` 方法按约定挂载于 `dockerSandbox.prototype`；
// - `os/exec` 按约定直接 `require("os/exec")` 以保持与 Go 原文结构一致。

"use strict";

const crypto = require("node:crypto"); // 对应 Go 标准库 crypto/rand、crypto/sha256 与 encoding/hex
const fs = require("node:fs"); // 对应 Go 标准库 os
const os = require("node:os"); // 对应 Go 标准库 os.TempDir
const path = require("node:path"); // 对应 Go 标准库 path/filepath
const exec = require("os/exec"); // 对应 Go 标准库 os/exec

const { EnsureControlDirectory } = require("./materialize.js"); // 对应 Go 同包函数
const { CommandSpec, BindGit, RunCredentials } = require("./runtime.js"); // 对应 Go 同包类型与常量，runtime.js 待翻译
const { managedSandbox } = require("./sandbox_manager.js"); // 对应 Go 同包类型，sandbox_manager.js 待翻译
const { localSandbox } = require("./sandbox_local.js"); // 对应 Go 同包类型，sandbox_local.js 待翻译
const { processSandbox, appendEnvironment } = require("./sandbox_process.js"); // 对应 Go 同包类型与函数，sandbox_process.js 待翻译
const { dockerSandbox, dockerWorkspaceExecArgv } = require("./sandbox_docker.js"); // 对应 Go 同包类型与函数，sandbox_docker.js 待翻译
const { prepareRunGitBinding, runGitHosts } = require("./run_git_credentials.js"); // 对应 Go 同包函数，run_git_credentials.js 待翻译
const { bindCommand } = require("./command_binding.js"); // 对应 Go 同包函数，command_binding.js 待翻译
const { sandboxDriver } = require("./runner.js"); // 对应 Go 同包函数，runner.js 待翻译

const terminalGitRelays = new Map(); // 终端目录名 -> Git 凭证中继关闭回调（对应 Go sync.Map）

/**
 * 构造交互式终端所需的基础环境变量数组（`PATH`、`HOME`、`TERM`、`LANG`）。
 *
 * @param {string} home 终端专属临时家目录路径。
 * @returns {string[]} 形如 `KEY=VALUE` 的环境变量字符串数组。
 */
function terminalBaseEnvironment(home) {
  return [
    "PATH=" + (process.env.PATH ?? ""),
    "HOME=" + home,
    "TERM=xterm-256color",
    "LANG=C.UTF-8",
  ];
}

// 在沙箱内选择合适的交互式 Shell：优先使用 Bash（提供补全与历史编辑）并跳过可能覆盖提示符的启动脚本，
// 精简镜像无 Bash 时回退至 `/bin/sh`。
const terminalShellLaunch = `if command -v bash >/dev/null 2>&1; then
  SHELL=$(command -v bash)
  PS1='\\u@\${AGENTFLOW_TERMINAL_HOST:-\\h} \\w \\$ '
  export SHELL PS1
  exec "$SHELL" --noprofile --norc -i
fi
terminal_user=$(id -un 2>/dev/null || printf user)
terminal_host=\${AGENTFLOW_TERMINAL_HOST:-$(hostname 2>/dev/null || printf workspace)}
terminal_symbol='$'
[ "$(id -u)" = 0 ] && terminal_symbol='#'
SHELL=/bin/sh
PS1="$terminal_user@$terminal_host "'$PWD'" $terminal_symbol "
export SHELL PS1
exec "$SHELL" -i
`;

/**
 * 为指定沙箱构造不带额外 Git 绑定的交互式终端命令。
 * 仅支持已知的具体平台沙箱驱动，未知类型严格拒绝执行以防静默降级到宿主机 Shell。
 *
 * @param {AbortSignal | null} ctx 取消控制上下文信号。
 * @param {Object | null} sandbox 目标沙箱实例（`Sandbox`）。
 * @returns {[Object, string]} 二元组 `[cmd, home]`，分别为待启动命令对象与临时家目录；失败时抛出 `Error`。
 */
function sandboxTerminalCommand(ctx, sandbox) {
  return sandboxTerminalCommandWithBinding(ctx, sandbox, null, null);
}

/**
 * 为指定沙箱准备临时家目录与环境变量，并按需绑定 Git HTTPS 凭证及额外命令绑定回调，
 * 返回可直接启动 PTY 的命令对象和临时家目录路径。
 *
 * @param {AbortSignal | null} ctx 取消控制上下文信号。
 * @param {Object | null} sandbox 目标沙箱实例（`Sandbox`）。
 * @param {Record<string, Object> | null} https 调用方 Git HTTPS 执行凭证映射。
 * @param {((command: Object) => void) | null} bind 可选命令绑定回调（如挂载 Git SSH）。
 * @returns {[Object, string]} 二元组 `[cmd, home]`；校验失败、取消或驱动不支持时抛出 `Error`。
 */
function sandboxTerminalCommandWithBinding(ctx, sandbox, https, bind) {
  if (sandbox === null || sandbox === undefined) {
    throw new Error("工作区执行环境不可用");
  }
  if (ctx && ctx.aborted) {
    throw ctx.reason || new Error("context canceled");
  }
  const workspace = sandbox.Workspace();
  let info;
  try {
    info = fs.statSync(workspace);
  } catch (_) {
    throw new Error("工作区不可用");
  }
  if (!info.isDirectory()) {
    throw new Error("工作区不可用");
  }
  const random = crypto.randomBytes(16);
  const home = EnsureControlDirectory(workspace, "private-home", "terminal-" + random.toString("hex"));
  const command = new CommandSpec({
    Argv: ["/bin/sh", "-c", terminalShellLaunch],
    environment: {
      HOME: home,
      TERM: "xterm-256color",
      LANG: "C.UTF-8",
      AGENTFLOW_TERMINAL_ID: path.basename(home),
      AGENTFLOW_TERMINAL_HOST: sandbox.ID(),
    },
  });
  if (sandboxDriver(sandbox) === "docker") {
    let rel;
    try {
      rel = path.relative(workspace, home);
    } catch (relErr) {
      try {
        removeTerminalHome(home);
      } catch (_) {
        // 忽略清理错误
      }
      throw relErr;
    }
    command.environment.HOME = path.join("/workspace", rel).split(path.sep).join("/");
    command.Argv[2] =
      `umask 077\nprintf '%s\\n' "$$" > "$HOME/.terminal-pid" || exit\n` + terminalShellLaunch;
  }
  let cmd;
  try {
    cmd = sandboxTerminalCommandBound(ctx, sandbox, command, terminalBaseEnvironment(home), https, bind);
  } catch (err) {
    try {
      removeTerminalHome(home);
    } catch (_) {
      // 忽略清理错误
    }
    throw err;
  }
  if (ctx && ctx.aborted) {
    try {
      removeTerminalHome(home);
    } catch (_) {
      // 忽略清理错误
    }
    throw ctx.reason || new Error("context canceled");
  }
  return [cmd, home];
}

/**
 * 将运行级 Git 作者信息、调用方 Git HTTPS 凭证中继及自定义绑定应用到终端命令规格，
 * 并按底层具体沙箱类型分发生成可执行的命令对象。
 *
 * @param {AbortSignal | null} ctx 取消控制上下文信号。
 * @param {Object} sandbox 目标沙箱实例（`Sandbox`）。
 * @param {Object} command 终端命令规格（`CommandSpec`）。
 * @param {string[]} base 基础环境变量数组。
 * @param {Record<string, Object> | null} https 调用方 Git HTTPS 执行凭证映射。
 * @param {((command: Object) => void) | null} bind 可选命令绑定回调。
 * @returns {Object} 可直接启动 PTY 的命令对象（`*exec.Cmd`）；绑定或驱动不支持时抛出 `Error`。
 */
function sandboxTerminalCommandBound(ctx, sandbox, command, base, https, bind) {
  // 复用当前运行的环境与 Git 作者默认值，但认证凭证仅来自终端调用方而非共享沙箱凭证。
  const credentials = new RunCredentials({ GitHTTPCredentials: https ?? {} });
  const isManaged = sandbox instanceof managedSandbox;
  if (isManaged) {
    credentials.GitUserName = sandbox.credentials.GitUserName;
    credentials.GitUserEmail = sandbox.credentials.GitUserEmail;
    sandbox = sandbox.Sandbox;
  }
  if (isManaged || (https && Object.keys(https).length > 0)) {
    command.CredentialBindings = [BindGit];
    const [prepared, closeGit] = prepareRunGitBinding(null, sandbox, command, credentials);
    credentials.GitHTTPHosts = runGitHosts(credentials);
    try {
      command = bindCommand(ctx, sandbox, sandbox.Workspace(), prepared, credentials);
    } catch (err) {
      closeGit();
      throw err;
    }
    terminalGitRelays.set(command.environment.AGENTFLOW_TERMINAL_ID, closeGit);
  }
  if (bind !== null && bind !== undefined) {
    bind(command);
  }
  if (sandbox instanceof localSandbox) {
    return sandbox.command(null, command, base);
  }
  if (sandbox instanceof processSandbox) {
    return sandbox.command(null, command, base);
  }
  if (sandbox instanceof dockerSandbox) {
    sandbox.ensureStarted(ctx);
    return sandbox.terminalCommand(command);
  }
  throw new Error("工作区沙箱不支持交互终端；不能降级为宿主机终端");
}

/**
 * 为 Docker 沙箱构造 `docker exec -it` 交互终端命令，并仅为宿主机 `docker` 客户端传递必要的连接环境变量。
 *
 * @param {Object} command 终端命令规格（`CommandSpec`）。
 * @returns {Object} 配置完成的 `docker exec` 命令对象（`*exec.Cmd`）。
 */
dockerSandbox.prototype.terminalCommand = function terminalCommand(command) {
  const args = ["exec", "-it"];
  for (const value of appendEnvironment(null, this.profile.Environment, command.environment)) {
    args.push("-e", value);
  }
  args.push(this.name);
  args.push(...dockerWorkspaceExecArgv(command.Argv));
  const cmd = exec.Command("docker", ...args);
  // Docker 客户端自身需要宿主机的上下文/套接字配置；容器内部仅接收上方显式传入的 -e 列表，绝不透传宿主机 HOME。
  cmd.Env = [];
  for (const key of [
    "PATH",
    "HOME",
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "DOCKER_CERT_PATH",
    "DOCKER_TLS_VERIFY",
    "XDG_RUNTIME_DIR",
  ]) {
    if (Object.prototype.hasOwnProperty.call(process.env, key)) {
      cmd.Env.push(`${key}=${process.env[key]}`);
    }
  }
  return cmd;
};

/**
 * 获取沙箱当前执行环境的代际标识；对于 Docker 沙箱会确保容器已启动，
 * 若本地缓存已失效（如容器在外部被停止或删除）则刷新缓存并重新启动后再读取标识。
 *
 * @param {AbortSignal | null} ctx 取消控制上下文信号。
 * @param {Object} sandbox 目标沙箱实例（`Sandbox`）。
 * @returns {string} 哈希后的环境代际标识字符串（如 `docker:<sha256>`）；失败时抛出 `Error`。
 */
function SandboxEnvironmentIdentity(ctx, sandbox) {
  if (sandbox instanceof managedSandbox) {
    return SandboxEnvironmentIdentity(ctx, sandbox.Sandbox);
  }
  if (sandbox instanceof dockerSandbox) {
    sandbox.ensureStarted(ctx);
    try {
      return ReadSandboxEnvironmentIdentity(ctx, sandbox);
    } catch (err) {
      if (ctx && ctx.aborted) {
        throw err;
      }
      // started 标志仅为进程内缓存；容器在外部被停止或清理时必须失效重检，否则后续准备会持续失败。
      sandbox.invalidate();
      sandbox.ensureStarted(ctx);
    }
  }
  return ReadSandboxEnvironmentIdentity(ctx, sandbox);
}

/**
 * 只读探测已有执行环境的代际标识，不创建也不启动容器。
 * 供状态查询路径在不干扰其他运行中成员的前提下校验准备收据是否仍有效。
 *
 * @param {AbortSignal | null} ctx 取消控制上下文信号。
 * @param {Object} sandbox 目标沙箱实例（`Sandbox`）。
 * @returns {string} 哈希后的环境代际标识字符串；容器未运行或驱动不支持时抛出 `Error`。
 */
function ReadSandboxEnvironmentIdentity(ctx, sandbox) {
  if (sandbox instanceof managedSandbox) {
    return ReadSandboxEnvironmentIdentity(ctx, sandbox.Sandbox);
  }
  if (sandbox instanceof dockerSandbox) {
    let output;
    try {
      output = exec
        .CommandContext(
          ctx,
          "docker",
          "inspect",
          "--format",
          "{{.State.Running}}|{{.Id}}|{{.State.StartedAt}}",
          sandbox.name
        )
        .Output();
    } catch (err) {
      throw new Error(`inspect workspace environment: ${err.message}`, { cause: err });
    }
    const outputBuf = Buffer.isBuffer(output) ? output : Buffer.from(String(output), "utf8");
    if (!outputBuf.toString("utf8").trim().startsWith("true|")) {
      throw new Error("workspace execution environment is not running");
    }
    const overlay = Buffer.from(JSON.stringify(sandbox.profile.Environment), "utf8");
    const sum = crypto.createHash("sha256").update(Buffer.concat([outputBuf, overlay])).digest("hex");
    return "docker:" + sum;
  }
  if (sandbox instanceof localSandbox) {
    return filesystemEnvironmentIdentity(sandbox.Workspace(), sandbox.Driver(), sandbox.environment);
  }
  if (sandbox instanceof processSandbox) {
    return filesystemEnvironmentIdentity(sandbox.Workspace(), sandbox.Driver(), sandbox.profile.Environment);
  }
  throw new Error("unsupported workspace environment identity");
}

/**
 * 基于工作区目录的设备号、inode、规范化路径、环境覆盖配置及当前进程代际标识计算文件系统环境代际哈希。
 *
 * @param {string} workspace 工作区根目录路径。
 * @param {string} driver 沙箱驱动名称。
 * @param {Record<string, string>} environment 沙箱环境覆盖映射。
 * @returns {string} 形如 `<driver>:<sha256>` 的环境代际标识；目录不可读时抛出 `Error`。
 */
function filesystemEnvironmentIdentity(workspace, driver, environment) {
  const info = fs.statSync(workspace);
  if (info.dev === undefined || info.ino === undefined) {
    throw new Error("workspace filesystem identity unavailable");
  }
  const data = JSON.stringify({
    Driver: driver,
    Workspace: path.normalize(workspace),
    Device: Number(info.dev),
    Inode: Number(info.ino),
    Environment: environment,
    ProcessEpoch: terminalProcessEnvironmentEpoch(),
  });
  const sum = crypto.createHash("sha256").update(data, "utf8").digest("hex");
  return driver + ":" + sum;
}

/**
 * 按根目录边界安全删除终端临时家目录，并先关闭该终端关联的 Git 凭证中继。
 * 严格校验目录必须位于 `<workspace>/.agentflow/private-home/terminal-*` 或系统临时目录下的
 * `agentflow-terminal-home-*`，防止工作区内符号链接诱导误删宿主机文件。
 *
 * @param {string} home 终端临时家目录路径。
 * @returns {void} 无返回值；路径非法或删除失败时抛出 `Error`。
 */
function removeTerminalHome(home) {
  const base = path.basename(home);
  if (terminalGitRelays.has(base)) {
    const closeGit = terminalGitRelays.get(base);
    terminalGitRelays.delete(base);
    closeGit();
  }
  if (home === "") {
    return;
  }
  const parent = path.dirname(home);
  if (
    base.startsWith("terminal-") &&
    path.basename(parent) === "private-home" &&
    path.basename(path.dirname(parent)) === ".agentflow"
  ) {
    const workspace = path.dirname(path.dirname(parent));
    const target = path.join(workspace, ".agentflow", "private-home", base);
    fs.rmSync(target, { recursive: true, force: true });
    return;
  }
  // 旧版仅限本地的终端只在系统 TempDir 下以固定前缀创建家目录。
  const tempRoot = path.resolve(os.tmpdir());
  const absolute = path.resolve(home);
  if (path.dirname(absolute) !== tempRoot || !path.basename(absolute).startsWith("agentflow-terminal-home-")) {
    throw new Error(`invalid terminal home ${JSON.stringify(home)}`);
  }
  fs.rmSync(path.join(tempRoot, path.basename(absolute)), { recursive: true, force: true });
}

// 本地工具安装可持久化在磁盘上，但后台服务会随当前执行进程重启而消失；
// 同一进程内共享一个代际标识，服务或 runner 重启后强制重新校验准备状态。
const terminalProcessEnvironmentEpoch = (() => {
  let cached = null;
  /**
   * 惰性生成并缓存当前进程的唯一环境代际标识。
   *
   * @returns {string} 进程级环境代际标识字符串。
   */
  return function terminalProcessEnvironmentEpoch() {
    if (cached !== null) {
      return cached;
    }
    try {
      cached = crypto.randomBytes(16).toString("hex");
    } catch (_) {
      cached = `${process.pid}-${Date.now() * 1e6}`;
    }
    return cached;
  };
})();

/**
 * 清理沙箱内残留的终端会话进程；对 Docker 沙箱会进入容器核对 `.terminal-pid` 与
 * `AGENTFLOW_TERMINAL_ID` 后再向目标 Shell 及前台进程组发送挂断/强杀信号。
 *
 * @param {Object | null} sandbox 目标沙箱实例（`Sandbox`）。
 * @param {string} home 终端临时家目录路径。
 * @returns {void} 无返回值。
 */
function sandboxTerminalCleanup(sandbox, home) {
  if (sandbox instanceof managedSandbox) {
    sandboxTerminalCleanup(sandbox.Sandbox, home);
    return;
  }
  if (sandbox instanceof dockerSandbox) {
    let rel;
    try {
      rel = path.relative(sandbox.workspace, home);
    } catch (_) {
      return;
    }
    const pidFilePath = path.join("/workspace", rel, ".terminal-pid").split(path.sep).join("/");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      // Docker exec 客户端退出并不会自动挂断容器内 Shell；核对唯一终端令牌后再发信号，
      // 避免陈旧或被篡改的 pid 文件误杀其他成员进程。
      exec
        .CommandContext(
          controller.signal,
          "docker",
          "exec",
          sandbox.name,
          "sh",
          "-c",
          dockerTerminalStopScript,
          "terminal-stop",
          pidFilePath,
          path.basename(home)
        )
        .Run();
    } catch (_) {
      // 忽略清理命令超时或容器已退出等错误
    } finally {
      clearTimeout(timer);
    }
  }
}

const dockerTerminalStopScript = `pid=$(cat "$1" 2>/dev/null) || exit 0
case "$pid" in ''|*[!0-9]*) exit 0;; esac
[ "$pid" -gt 1 ] || exit 0
matches() {
  [ -r "/proc/$pid/environ" ] && tr '\\000' '\\n' < "/proc/$pid/environ" | grep -Fxq "AGENTFLOW_TERMINAL_ID=$2"
}
matches "$@" || exit 0
# The shell session's current foreground job may have its own process group.
stat=$(cat "/proc/$pid/stat" 2>/dev/null) || exit 0
set -- "\${stat##*) }" "$2"
fields=$1
token=$2
set -- $fields
session=$4
foreground=$6
if [ "$session" = "$pid" ]; then
 case "$foreground" in ''|*[!0-9]*) ;; *)
  [ "$foreground" -gt 1 ] && kill -HUP "-$foreground" 2>/dev/null
 ;; esac
fi
kill -HUP "$pid" 2>/dev/null
sleep 0.1
# A foreground command can ignore HUP. Recheck its session before killing its
# group so a recycled PID cannot target an unrelated member's process.
case "$foreground" in ''|*[!0-9]*) ;; *)
 if [ "$foreground" -gt 1 ] && [ -r "/proc/$foreground/stat" ]; then
  childstat=$(cat "/proc/$foreground/stat" 2>/dev/null)
  set -- \${childstat##*) }
  [ "$4" = "$pid" ] && kill -KILL "-$foreground" 2>/dev/null
 fi
;; esac
if [ -r "/proc/$pid/environ" ] && tr '\\000' '\\n' < "/proc/$pid/environ" | grep -Fxq "AGENTFLOW_TERMINAL_ID=$token"; then
 kill -KILL "$pid" 2>/dev/null
fi
exit 0
`;

module.exports = {
  terminalGitRelays,
  terminalBaseEnvironment,
  terminalShellLaunch,
  sandboxTerminalCommand,
  sandboxTerminalCommandWithBinding,
  sandboxTerminalCommandBound,
  SandboxEnvironmentIdentity,
  ReadSandboxEnvironmentIdentity,
  filesystemEnvironmentIdentity,
  removeTerminalHome,
  terminalProcessEnvironmentEpoch,
  sandboxTerminalCleanup,
  dockerTerminalStopScript,
};
