/**
 * @file internal/runtime/sandbox_process.js
 * @description 对应 Go 源文件：internal/runtime/sandbox_process.go
 *
 * 职责与边界：
 * 实现进程级原生沙箱（macOS Seatbelt 与 Linux Bubblewrap / `bwrap`）的可用性探测、策略生成、参数构建与命令执行，
 * 并提供环境变量叠加与受控基准环境过滤、Docker 宿主机上下文 socket 推断、以及 Agent CLI 状态目录挂载参数计算。
 * 不负责 Docker 容器生命周期管理（位于 `sandbox_docker.js`）或本地无隔离沙箱（位于 `sandbox_local.js`）。
 *
 * 语法差异说明：
 * - `context.Context` 译为 `AbortSignal`；`context.WithTimeout` 译为 `AbortSignal.timeout`。
 * - `sync.Mutex` 在单线程 JS 中不需要，略去 `nativeSandboxProbe` 的互斥锁。
 * - Go 多返回值 `(值, error)` 译为成功返回值、失败抛出 `Error`；仅 `error` 译为成功无返回值、失败抛出 `Error`。
 * - `map[string]bool` / `map[string]string` 译为普通对象 `{}`；`strconv.Quote` 译为 `JSON.stringify`。
 * - 与 `browser.js`、`command_binding.js`、`conversation_sandbox.js` 存在同包循环依赖，统一在函数内延迟 `require`。
 * - Go 标准库 `os/exec` 与 `syscall` 保留占位引用以维持与 `runCommand` 的 1:1 结构对照。
 */

"use strict";

const crypto = require("node:crypto"); // Go crypto/sha256, encoding/hex
const fs = require("node:fs"); // Go os
const os = require("node:os"); // Go os.UserHomeDir, os.TempDir
const path = require("node:path"); // Go path/filepath
const exec = require("os/exec"); // Go os/exec（标准库占位引用，保留原始调用形状）
const syscall = require("syscall"); // Go syscall（标准库占位引用，保留原始调用形状）

const {
  SandboxProfile,
  SandboxDriverSeatbelt,
  SandboxDriverBwrap,
  ResolveSandboxDriver,
} = require("../domain/assets.js"); // 对应 Go domain 类型、常量与函数
const { SandboxRequirements } = require("./provider.js"); // 对应 Go 同包类型
const { runCommand } = require("./process.js"); // 对应 Go 同包函数
const { CommandSpec } = require("./runtime.js"); // 对应 Go 同包类型

/**
 * 在基准 `KEY=VALUE` 环境变量列表上按顺序叠加多层键值映射，保持键首次出现顺序且后层覆盖前层。
 * 供本地、进程及 Docker 沙箱构造子进程环境。
 *
 * @param {string[]} base - 基准 `KEY=VALUE` 环境变量列表。
 * @param {...(Record<string, string> | null | undefined)} overlays - 依次覆盖的环境变量映射对象。
 * @returns {string[]} 合并后的 `KEY=VALUE` 环境变量数组。
 */
function appendEnvironment(base, ...overlays) {
  const values = {};
  const order = [];
  for (const item of base ?? []) {
    const idx = item.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const key = item.slice(0, idx);
    if (!Object.prototype.hasOwnProperty.call(values, key)) {
      order.push(key);
    }
    values[key] = item;
  }
  for (const overlay of overlays) {
    if (!overlay) {
      continue;
    }
    const keys = Object.keys(overlay).sort();
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(values, key)) {
        order.push(key);
      }
      values[key] = `${key}=${overlay[key]}`;
    }
  }
  const out = [];
  for (const key of order) {
    out.push(values[key]);
  }
  return out;
}

/**
 * 从宿主机环境变量列表中剔除可能泄露认证凭据、模型密钥、Git/SSH 配置及控制面路径的敏感项。
 * 用于本地沙箱与进程沙箱启动子进程前的环境净化。
 *
 * @param {string[]} base - 原始 `KEY=VALUE` 环境变量列表。
 * @returns {string[]} 过滤后的受控环境变量列表。
 */
function controlledBaseEnvironment(base) {
  const blocked = [
    "CODEBUDDY_API_KEY=", "CODEBUDDY_BASE_URL=",
    "OPENAI_API_KEY=", "CODEX_API_KEY=", "OPENAI_BASE_URL=",
    "ANTHROPIC_API_KEY=", "ANTHROPIC_AUTH_TOKEN=", "ANTHROPIC_BASE_URL=",
    "CLAUDE_CODE_OAUTH_TOKEN=", "CODEX_HOME=", "CLAUDE_CONFIG_DIR=",
    "CLAUDE_CODE_USE_BEDROCK=", "CLAUDE_CODE_USE_VERTEX=", "CLAUDE_CODE_USE_FOUNDRY=",
    "CODEBUDDY_INTERNET_ENVIRONMENT=",
    "AGENTFLOW_GIT_TOKEN=",
    "GH_TOKEN=",
    "GITHUB_TOKEN=",
    "AGENTFLOW_MCP_CONFIG=",
    "AGENTFLOW_BIN=",
    "GIT_CONFIG_COUNT=",
    "GIT_CONFIG_KEY_",
    "GIT_CONFIG_VALUE_",
    "GIT_ASKPASS=",
    "SSH_ASKPASS=",
    "SSH_AUTH_SOCK=",
    "GIT_SSH=",
    "GIT_SSH_COMMAND=",
    "GIT_SSH_VARIANT=",
  ];
  const filtered = [];
  for (const entry of base ?? []) {
    let drop = false;
    for (const prefix of blocked) {
      if (entry.startsWith(prefix)) {
        drop = true;
        break;
      }
    }
    if (!drop) {
      filtered.push(entry);
    }
  }
  return filtered;
}

/**
 * 进程级原生沙箱实现，封装 macOS `sandbox-exec`（seatbelt）与 Linux `bwrap` 的命令包装与执行。
 * 对应 Go `processSandbox` 结构体（同包 `sandbox_manager.js` 会在原型上挂载 `IsolationEnv`）。
 */
class processSandbox {
  /**
   * 构造进程沙箱实例，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<processSandbox>} [init={}] - 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 沙箱唯一标识 */
    this.id = init.id ?? "";
    /** @type {string} 宿主机工作区目录路径 */
    this.workspace = init.workspace ?? "";
    /** @type {string} 进程沙箱驱动名称（`"seatbelt"` 或 `"bwrap"`） */
    this.driver = init.driver ?? "";
    /** @type {SandboxProfile} 沙箱配置 */
    this.profile = init.profile ?? new SandboxProfile();
    /** @type {SandboxRequirements} 沙箱依赖与挂载需求 */
    this.requirements = init.requirements ?? new SandboxRequirements();
    /** @type {string} 宿主机沙箱可执行文件绝对路径 */
    this.binary = init.binary ?? "";
  }

  /**
   * 返回进程沙箱的唯一标识。
   *
   * @returns {string} 沙箱 ID。
   */
  ID() {
    return this.id;
  }

  /**
   * 返回进程沙箱绑定的工作区路径。
   *
   * @returns {string} 工作区目录路径。
   */
  Workspace() {
    return this.workspace;
  }

  /**
   * 返回进程沙箱的驱动名称（`"seatbelt"` 或 `"bwrap"`）。
   *
   * @returns {string} 驱动名称。
   */
  Driver() {
    return this.driver;
  }

  /**
   * 关闭进程沙箱并停止关联到该工作区的宿主机浏览器实例。
   *
   * @param {AbortSignal | null} _ctx - 取消信号（保留接口签名，当前未使用）。
   * @returns {void} 无返回值。
   */
  Close(_ctx) {
    const { stopHostBrowsers } = require("./browser.js");
    stopHostBrowsers(this.workspace);
  }

  /**
   * 在进程沙箱中构造隔离命令并执行，同时将标准输出/错误流转发给遥测事件接收器。
   *
   * @param {AbortSignal | null} ctx - 取消信号（对应 Go `context.Context`）。
   * @param {CommandSpec} command - 待执行的命令规格。
   * @param {((event: object) => void) | null} sink - 遥测事件接收回调。
   * @returns {string} 子进程合并后的输出文本；失败时抛出 `Error`。
   */
  Exec(ctx, command, sink) {
    const baseEnv = Object.entries(process.env).map(([k, v]) => `${k}=${v ?? ""}`);
    const cmd = this.command(ctx, command, controlledBaseEnvironment(baseEnv));
    return runCommand(cmd, sink, command);
  }

  /**
   * 根据当前驱动（`seatbelt` 或 `bwrap`）组装沙箱包装参数、环境变量、工作目录、进程组隔离与临时目录设置。
   * 仅供 `processSandbox.Exec`、可用性探测及同包测试调用。
   *
   * @param {AbortSignal | null} ctx - 取消信号（对应 Go `context.Context`）。
   * @param {CommandSpec} command - 待执行的命令规格。
   * @param {string[]} base - 经过滤的基准 `KEY=VALUE` 环境变量列表。
   * @returns {object} 构造完成的命令对象（对应 Go `*exec.Cmd`）；参数无效或策略生成失败时抛出 `Error`。
   */
  command(ctx, command, base) {
    const { upsertEnv } = require("./command_binding.js");
    if (!command.Argv || command.Argv.length === 0) {
      throw new Error("empty command");
    }
    let cmd;
    switch (this.driver) {
      case "seatbelt": {
        let profile = seatbeltProfileCommand(this.workspace, this.requirements);
        if (command.runnerLogin != null) {
          for (const protectedPath of command.runnerLogin.protected ?? []) {
            for (const variant of seatbeltPathVariants(protectedPath) ?? []) {
              profile += `\n(deny file-read* file-write* (subpath ${JSON.stringify(variant)}))\n`;
            }
          }
        }
        const args = ["-p", profile, ...command.Argv];
        cmd = exec.CommandContext(ctx, this.binary, ...args);
        break;
      }
      case "bwrap": {
        let args = bwrapArgsCommand(this.workspace, this.requirements);
        args = bwrapPrivateBinds(args, command.privateBinds, command.managedCLIInstall);
        if (command.runnerLogin != null) {
          // 在所有其他绑定之后隐藏宿主机源码与私有日志，托管 CLI 仅使用自己的私有 HOME 与宿主机回调。
          const masks = args.slice(0, args.length - 1);
          for (const protectedPath of command.runnerLogin.protected ?? []) {
            try {
              const info = fs.statSync(protectedPath);
              if (info.isDirectory()) {
                masks.push("--tmpfs", protectedPath, "--remount-ro", protectedPath);
              } else {
                masks.push("--ro-bind", "/dev/null", protectedPath);
              }
            } catch {
              // 目标路径不存在或不可访问时忽略，对应 Go `if info, err := os.Stat(path); err == nil`。
            }
          }
          args = [...masks, "--"];
        }
        if (command.WorkingDir !== "") {
          args = bwrapChdir(args, command.WorkingDir);
        }
        args = [...args, ...command.Argv];
        cmd = exec.CommandContext(ctx, this.binary, ...args);
        break;
      }
      default:
        throw new Error(`unsupported process sandbox ${JSON.stringify(this.driver)}`);
    }
    cmd.Dir = this.workspace;
    cmd.Env = appendEnvironment(base, this.profile.Environment, command.environment);
    cmd.Stdin = command.Stdin;
    if (command.WorkingDir !== "") {
      cmd.Env = upsertEnv(cmd.Env, "PWD", command.WorkingDir);
      if (this.driver !== "bwrap") {
        cmd.Dir = command.WorkingDir;
      }
    }
    if (command.OwnProcessGroup) {
      // 会话 CLI 需要按整个进程组停止；在 bwrap 独立 PID 命名空间下也会一并清理全部子孙进程。
      cmd.SysProcAttr = new syscall.SysProcAttr({ Setpgid: true });
      cmd.Cancel = () => {
        if (cmd.Process == null) {
          return;
        }
        syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL);
      };
    }
    switch (this.driver) {
      case "seatbelt":
        cmd.Env = upsertEnv(cmd.Env, "TMPDIR", preferredSeatbeltTemp());
        break;
      case "bwrap":
        for (const key of ["TMPDIR", "TMP", "TEMP"]) {
          cmd.Env = upsertEnv(cmd.Env, key, "/tmp");
        }
        break;
    }
    const host = processDockerHost(cmd.Env);
    if (host !== "") {
      cmd.Env = upsertEnv(cmd.Env, "DOCKER_HOST", host);
    }
    return cmd;
  }
}

/**
 * 创建 macOS Seatbelt 进程沙箱实例。
 * 供 `createDriverSandbox` 在驱动为 `"seatbelt"` 时调用。
 *
 * @param {string} id - 沙箱唯一标识。
 * @param {string} workspace - 宿主机工作区路径。
 * @param {SandboxProfile} profile - 沙箱配置。
 * @param {SandboxRequirements} requirements - 沙箱需求。
 * @returns {processSandbox} Seatbelt 进程沙箱实例；系统或二进制不满足要求时抛出 `Error`。
 */
function createSeatbelt(id, workspace, profile, requirements) {
  return createProcessSandbox("seatbelt", "darwin", "macOS", "sandbox-exec", id, workspace, profile, requirements);
}

/**
 * 创建 Linux Bubblewrap（`bwrap`）进程沙箱实例。
 * 供 `createDriverSandbox` 在驱动为 `"bwrap"` 时调用。
 *
 * @param {string} id - 沙箱唯一标识。
 * @param {string} workspace - 宿主机工作区路径。
 * @param {SandboxProfile} profile - 沙箱配置。
 * @param {SandboxRequirements} requirements - 沙箱需求。
 * @returns {processSandbox} bwrap 进程沙箱实例；系统或二进制不满足要求时抛出 `Error`。
 */
function createBwrap(id, workspace, profile, requirements) {
  return createProcessSandbox("bwrap", "linux", "Linux", "bwrap", id, workspace, profile, requirements);
}

/** 原生进程沙箱可用性探测结果的短时缓存（30 秒），避免心跳和工作区选择频繁拉起子进程。 */
const nativeSandboxProbe = {
  binary: "",
  expires: null,
  available: false,
};

/**
 * 检查宿主机是否能够实际启动请求的原生进程沙箱（仅存在二进制还不够，例如用户命名空间可能被禁用）。
 * 探测结果会短暂缓存 30 秒，供工作区驱动选择与 Runner 心跳上报复用。
 *
 * @param {string} driver - 目标沙箱驱动名称（如 `"native"`、`"seatbelt"`、`"bwrap"`）。
 * @returns {boolean} 宿主机可正常启动该进程沙箱时返回 `true`，否则返回 `false`。
 */
function NativeSandboxAvailable(driver) {
  const goos = process.platform === "win32" ? "windows" : process.platform;
  let resolved;
  try {
    resolved = ResolveSandboxDriver(driver, goos);
  } catch {
    return false;
  }
  let binary = "";
  try {
    switch (resolved) {
      case SandboxDriverSeatbelt:
        binary = processSandboxBinary("seatbelt", "darwin", "macOS", "sandbox-exec");
        break;
      case SandboxDriverBwrap:
        binary = processSandboxBinary("bwrap", "linux", "Linux", "bwrap");
        break;
      default:
        return false;
    }
  } catch {
    return false;
  }
  if (
    nativeSandboxProbe.binary !== binary ||
    nativeSandboxProbe.expires === null ||
    Date.now() > nativeSandboxProbe.expires.getTime()
  ) {
    nativeSandboxProbe.binary = binary;
    nativeSandboxProbe.available = probeNativeSandbox(resolved, binary);
    nativeSandboxProbe.expires = new Date(Date.now() + 30 * 1000);
  }
  return nativeSandboxProbe.available;
}

/**
 * 在临时目录中实际运行一次 `/usr/bin/true` 验证指定原生进程沙箱驱动能否正常工作。
 * 供 `NativeSandboxAvailable` 刷新缓存时调用。
 *
 * @param {string} driver - 已解析的驱动名称（`"seatbelt"` 或 `"bwrap"`）。
 * @param {string} binary - 沙箱可执行文件路径。
 * @returns {boolean} 探测命令成功退出时返回 `true`，否则返回 `false`。
 */
function probeNativeSandbox(driver, binary) {
  let workspace;
  try {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "loopforge-native-probe-"));
  } catch {
    return false;
  }
  try {
    const ctx = AbortSignal.timeout(2000);
    const sandbox = new processSandbox({ workspace, driver, binary });
    const cmd = sandbox.command(ctx, new CommandSpec({ Argv: ["/usr/bin/true"], OwnProcessGroup: true }), null);
    cmd.Run();
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(workspace, { recursive: true, force: true });
    } catch {
      // 忽略临时目录清理错误。
    }
  }
}

/**
 * 校验宿主机操作系统与 `PATH` 中的沙箱二进制后构造 `processSandbox` 实例。
 * 为 `createSeatbelt` 与 `createBwrap` 的公共实现。
 *
 * @param {string} driver - 驱动名称。
 * @param {string} requiredOS - 要求的目标操作系统标识（`"darwin"` 或 `"linux"`）。
 * @param {string} osName - 用于错误信息展示的操作系统名称。
 * @param {string} binaryName - 需要在 `PATH` 中查找的可执行文件名。
 * @param {string} id - 沙箱唯一标识。
 * @param {string} workspace - 宿主机工作区路径。
 * @param {SandboxProfile} profile - 沙箱配置。
 * @param {SandboxRequirements} requirements - 沙箱需求。
 * @returns {processSandbox} 构造完成的进程沙箱实例；校验失败时抛出 `Error`。
 */
function createProcessSandbox(driver, requiredOS, osName, binaryName, id, workspace, profile, requirements) {
  const binary = processSandboxBinary(driver, requiredOS, osName, binaryName);
  return new processSandbox({ id, workspace, driver, profile, requirements, binary });
}

/**
 * 校验宿主机操作系统并在 `PATH` 中查找进程沙箱所需二进制路径。
 * 供 `createProcessSandbox` 与 `NativeSandboxAvailable` 调用。
 *
 * @param {string} driver - 驱动名称。
 * @param {string} requiredOS - 要求的目标操作系统标识。
 * @param {string} osName - 操作系统可读名称。
 * @param {string} binaryName - 目标二进制文件名。
 * @returns {string} 找到的可执行文件绝对路径；系统不匹配或未找到二进制时抛出 `Error`。
 */
function processSandboxBinary(driver, requiredOS, osName, binaryName) {
  const goos = process.platform === "win32" ? "windows" : process.platform;
  if (goos !== requiredOS) {
    throw new Error(`${driver} sandbox requires ${osName}`);
  }
  try {
    return exec.LookPath(binaryName);
  } catch (err) {
    const wrapped = new Error(`${driver} sandbox unavailable: ${err.message}`);
    wrapped.cause = err;
    throw wrapped;
  }
}

/**
 * 在 `KEY=VALUE` 环境变量切片中查找指定键的值，未找到时返回空字符串。
 * 供 `processDockerHost` 及同包版本探测等模块读取子进程环境。
 *
 * @param {string[]} env - `KEY=VALUE` 字符串数组。
 * @param {string} key - 目标环境变量名。
 * @returns {string} 对应的环境变量值；不存在时返回 `""`。
 */
function lookupEnvSlice(env, key) {
  const prefix = `${key}=`;
  for (const entry of env ?? []) {
    if (entry.startsWith(prefix)) {
      return entry.slice(prefix.length);
    }
  }
  return "";
}

/**
 * 当进程沙箱将 `HOME` 重定向离开 `~/.docker` 且未显式提供 `DOCKER_HOST` 或 `DOCKER_CONFIG` 时，
 * 解析宿主机当前 Docker context 对应的 socket 端点地址。
 * 仅转发端点 URL，避免暴露宿主机 `config.json` 中的镜像仓库凭据。
 *
 * @param {string[]} env - 子进程 `KEY=VALUE` 环境变量列表。
 * @returns {string} 解析出的 Docker socket 端点地址；无需或无法解析时返回 `""`。
 */
function processDockerHost(env) {
  if (lookupEnvSlice(env, "DOCKER_HOST").trim() !== "" || lookupEnvSlice(env, "DOCKER_CONFIG").trim() !== "") {
    return "";
  }
  let hostHome = "";
  try {
    hostHome = os.homedir();
  } catch {
    return "";
  }
  if (hostHome.trim() === "") {
    return "";
  }
  const childHome = lookupEnvSlice(env, "HOME").trim();
  if (childHome === "" || childHome === hostHome) {
    return "";
  }
  const dockerDir = path.join(hostHome, ".docker");
  let contextName = lookupEnvSlice(env, "DOCKER_CONTEXT").trim();
  if (contextName === "") {
    try {
      const raw = fs.readFileSync(path.join(dockerDir, "config.json"), "utf8");
      const cfg = JSON.parse(raw);
      contextName = (cfg?.currentContext ?? "").trim();
    } catch {
      return "";
    }
  }
  if (contextName === "" || contextName === "default") {
    return "";
  }
  const sum = crypto.createHash("sha256").update(contextName).digest("hex");
  const metaPath = path.join(dockerDir, "contexts", "meta", sum, "meta.json");
  try {
    const raw = fs.readFileSync(metaPath, "utf8");
    const meta = JSON.parse(raw);
    return (meta?.Endpoints?.docker?.Host ?? "").trim();
  } catch {
    return "";
  }
}

/**
 * 收集 macOS Seatbelt 策略中应允许写入的临时目录列表（去重并解析符号链接）。
 * 将具体的 `os.tmpdir()` 放在末尾，确保 `preferredSeatbeltTemp` 优先返回具体临时目录。
 *
 * @returns {string[]} 允许写入的规范化临时目录路径列表。
 */
function seatbeltWritableTemps() {
  const seen = {};
  const paths = [];
  const candidates = ["/private/tmp"];
  const goos = process.platform === "win32" ? "windows" : process.platform;
  if (goos === "darwin") {
    // macOS 框架和原生客户端还会使用 /private/var/folders 下的用户缓存与临时兄弟目录，
    // 仅放行 os.TempDir() 会导致 Codex TLS 信任评估报 UnknownIssuer。
    candidates.push("/private/var/folders");
  }
  // 将具体 TMPDIR 放在最后，便于 preferredSeatbeltTemp 优先选用而非更宽泛的容器根目录。
  candidates.push(os.tmpdir());
  for (let candidate of candidates) {
    try {
      candidate = fs.realpathSync(candidate);
    } catch {
      // 无法解析符号链接时保留原路径。
    }
    candidate = path.normalize(path.resolve(candidate));
    if (candidate !== "." && candidate !== path.sep && !seen[candidate]) {
      seen[candidate] = true;
      paths.push(candidate);
    }
  }
  return paths;
}

/**
 * 返回 Seatbelt 沙箱中应设置的 `TMPDIR` 首选路径。
 * 供 `processSandbox.command` 写入环境变量。
 *
 * @returns {string} 首选临时目录路径。
 */
function preferredSeatbeltTemp() {
  const paths = seatbeltWritableTemps();
  if (paths.length > 1) {
    return paths[paths.length - 1];
  }
  if (paths.length === 1) {
    return paths[0];
  }
  return "/private/tmp";
}

/**
 * 返回首个解析后的 Agent CLI 状态目录路径（若无需求则返回空字符串）。
 * 供只需要主状态目录的调用方使用。
 *
 * @param {SandboxRequirements} requirements - 沙箱需求。
 * @returns {string} 首个 CLI 状态目录绝对路径或空字符串；解析用户主目录失败时抛出 `Error`。
 */
function agentStateDirectoryRequirements(requirements) {
  const directories = agentStateDirectories(requirements);
  if (!directories || directories.length === 0) {
    return "";
  }
  return directories[0].path;
}

/**
 * 已解析的 Agent CLI 宿主机状态目录及其附带状态文件名列表。
 * 对应 Go `resolvedCLIState` 结构体。
 */
class resolvedCLIState {
  /**
   * 构造已解析的 CLI 状态目录描述，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<resolvedCLIState>} [init={}] - 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 宿主机上的状态目录绝对路径 */
    this.path = init.path ?? "";
    /** @type {string[]} 需随目录一并挂载的同级状态文件名列表 */
    this.files = init.files ?? [];
  }
}

/**
 * 将 `requirements.CLIStates` 解析为去重后的宿主机绝对路径列表。
 * 供 Seatbelt 策略、bwrap 绑定与 Docker bind mount 复用。
 *
 * @param {SandboxRequirements} requirements - 沙箱需求。
 * @returns {resolvedCLIState[] | null} 解析后的 CLI 状态目录列表；无需求时返回 `null`。
 */
function agentStateDirectories(requirements) {
  const states = [...(requirements?.CLIStates ?? [])];
  if (states.length === 0) {
    return null;
  }
  const home = os.homedir();
  const result = [];
  const seen = {};
  for (const state of states) {
    const name = (state.Directory ?? "").trim();
    if (name === "" || seen[name]) {
      continue;
    }
    seen[name] = true;
    result.push(
      new resolvedCLIState({
        path: path.join(home, name),
        files: [...(state.Files ?? [])],
      })
    );
  }
  return result;
}

/**
 * 生成 macOS Seatbelt（`sandbox-exec -p`）策略脚本文本：
 * 默认拒绝全部文件写入，仅放行工作区、临时目录、CLI 状态目录、会话 home 与 `/dev/null`，
 * 并在末尾追加审批钩子保护与宿主机仓库缓存目录读写拒绝规则。
 *
 * @param {string} workspace - 宿主机工作区路径。
 * @param {SandboxRequirements} requirements - 沙箱需求。
 * @returns {string} Seatbelt 策略文本；路径解析失败时抛出 `Error`。
 */
function seatbeltProfileCommand(workspace, requirements) {
  const { conversationGuardPaths } = require("./conversation_sandbox.js");
  const root = path.resolve(workspace);
  let b = "";
  b += "(version 1)\n";
  b += "(allow default)\n";
  // 全局拒写并仅放行工作区等窄范围目录，既保持宿主机不可变又不影响正常编码 Agent 工作流。
  b += "(deny file-write*)\n";
  for (const variant of seatbeltPathVariants(root) ?? []) {
    b += `(allow file-write* (subpath ${JSON.stringify(variant)}))\n`;
  }
  for (const temp of seatbeltWritableTemps()) {
    b += `(allow file-write* (subpath ${JSON.stringify(temp)}))\n`;
  }
  const stateDirs = agentStateDirectories(requirements);
  for (const state of stateDirs ?? []) {
    for (const variant of seatbeltPathVariants(state.path) ?? []) {
      b += `(allow file-write* (subpath ${JSON.stringify(variant)}))\n`;
    }
  }
  let conversation = (requirements?.ConversationRoot ?? "").trim();
  if (conversation !== "") {
    conversation = path.resolve(conversation);
    for (const variant of seatbeltPathVariants(path.join(conversation, "home")) ?? []) {
      b += `(allow file-write* (subpath ${JSON.stringify(variant)}))\n`;
    }
  }
  b += '(allow file-write* (literal "/dev/null"))\n';
  if (conversation !== "") {
    // Seatbelt 遵循后匹配生效原则：将审批钩子文件及其父目录的拒写规则置于所有放行规则之后，防止被覆盖或重命名。
    const [parents, files] = conversationGuardPaths(conversation);
    for (const guarded of [...(parents ?? []), ...(files ?? [])]) {
      for (const variant of seatbeltPathVariants(guarded) ?? []) {
        b += `(deny file-write* (literal ${JSON.stringify(variant)}))\n`;
      }
    }
  }
  // 即使沙箱可访问宿主机临时目录，也禁止读写宿主机私有的仓库缓存目录。
  b += '(deny file-read* file-write* (regex #"^(/private)?/tmp/[.]loopforge-repository-cache-[0-9]+(/|$)"))\n';
  return b;
}

/**
 * 返回路径的绝对路径及符号链接解析变体（如 `/var` 与 `/private/var`），供 Seatbelt 规则同时覆盖。
 *
 * @param {string} targetPath - 原始路径。
 * @returns {string[] | null} 规范化路径变体列表；路径无效时返回 `null`。
 */
function seatbeltPathVariants(targetPath) {
  let abs;
  try {
    abs = path.resolve(targetPath);
  } catch {
    return null;
  }
  if (abs.trim() === "") {
    return null;
  }
  const variants = [abs];
  const resolved = seatbeltResolvePath(abs);
  if (resolved !== "" && resolved !== abs) {
    variants.push(resolved);
  }
  return variants;
}

/**
 * 解析绝对路径中的符号链接；即使目标文件尚未创建，也会向上回溯解析已存在的祖先符号链接。
 * 供 `seatbeltPathVariants` 使用。
 *
 * @param {string} abs - 绝对路径。
 * @returns {string} 解析后的物理路径。
 */
function seatbeltResolvePath(abs) {
  try {
    return fs.realpathSync(abs);
  } catch {
    // 目标路径尚不存在时继续向上解析符号链接祖先目录（如 /var -> /private/var）。
  }
  let cur = abs;
  const tail = [];
  for (;;) {
    const parent = path.dirname(cur);
    if (parent === cur) {
      return abs;
    }
    tail.push(path.basename(cur));
    cur = parent;
    try {
      let resolved = fs.realpathSync(cur);
      for (let i = tail.length - 1; i >= 0; i--) {
        resolved = path.join(resolved, tail[i]);
      }
      return resolved;
    } catch {
      // 继续向上级目录回溯。
    }
  }
}

/** Bun 编译产物 CLI（Claude Code、CodeBuddy）解析内嵌文件使用的虚拟根挂载点；定义为变量便于测试替换。 */
let bunFSMountPoint = "/$bunfs";

/**
 * 确保宿主机上存在 `bunFSMountPoint` 目录，使 `bwrap` 能挂载私有 tmpfs。
 * 由于 `bwrap` 以只读方式绑定宿主机根目录，缺失挂载点会导致整个沙箱启动失败；
 * 若当前进程无权限创建则跳过挂载，让 Bun 回退到进程内虚拟文件系统。
 *
 * @returns {boolean} 挂载点存在且为目录时返回 `true`，否则返回 `false`。
 */
function ensureBunFSMountPoint() {
  try {
    const info = fs.statSync(bunFSMountPoint);
    return info.isDirectory();
  } catch {
    // 目录不存在时尝试创建。
  }
  try {
    fs.mkdirSync(bunFSMountPoint, { mode: 0o755 });
  } catch (err) {
    if (!err || err.code !== "EEXIST") {
      return false;
    }
  }
  return true;
}

/**
 * 在 `bwrap` 参数末尾的 `"--"` 之前插入单进程私有读写绑定与只读托管 CLI 安装目录绑定。
 * 因位于 `--tmpfs /tmp` 之后，可使宿主机 `/tmp` 下的私有目录仅对当前子进程可见。
 *
 * @param {string[]} args - 原始 `bwrap` 参数列表（末尾应为 `"--"`）。
 * @param {string[]} binds - 需要读写绑定的私有目录列表。
 * @param {string} managedInstall - 需要只读绑定的托管 CLI 安装目录（可为空）。
 * @returns {string[]} 插入绑定参数后的新参数数组。
 */
function bwrapPrivateBinds(args, binds, managedInstall) {
  if (((!binds || binds.length === 0) && !managedInstall) || !args || args.length === 0 || args[args.length - 1] !== "--") {
    return args;
  }
  const out = args.slice(0, args.length - 1);
  for (const dir of binds ?? []) {
    out.push("--bind", dir, dir);
  }
  if (managedInstall) {
    out.push("--ro-bind", managedInstall, managedInstall);
  }
  out.push("--");
  return out;
}

/**
 * 将 `bwrap` 参数列表中的 `--chdir` 目标替换为指定目录，使沙箱内进程工作目录指向 `dir`。
 *
 * @param {string[]} args - 原始 `bwrap` 参数列表。
 * @param {string} dir - 新的工作目录路径。
 * @returns {string[]} 更新后的参数列表副本。
 */
function bwrapChdir(args, dir) {
  const out = [...args];
  for (let i = 0; i + 1 < out.length; i++) {
    if (out[i] === "--chdir") {
      out[i + 1] = dir;
      return out;
    }
  }
  return out;
}

/**
 * 构造 Linux `bwrap` 沙箱的基础命令行参数：
 * 启用独立 user/pid/ipc/uts 命名空间、只读绑定根文件系统、挂载私有 `/tmp`、绑定工作区、会话目录、审批只读守卫、BunFS 与 CLI 状态目录。
 *
 * @param {string} workspace - 宿主机工作区路径。
 * @param {SandboxRequirements} requirements - 沙箱需求。
 * @returns {string[]} 以 `"--"` 结尾的 `bwrap` 参数列表；解析路径或状态目录失败时抛出 `Error`。
 */
function bwrapArgsCommand(workspace, requirements) {
  const { conversationGuardPaths } = require("./conversation_sandbox.js");
  const root = path.resolve(workspace);
  const args = [
    "--die-with-parent", "--new-session",
    "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
    "--ro-bind", "/", "/",
    // 私有 /tmp 必须放在工作区绑定之前，否则会遮蔽位于宿主机 /tmp 下的工作区。
    "--tmpfs", "/tmp",
    "--bind", root, root,
    "--chdir", root,
    "--proc", "/proc",
    "--dev-bind", "/dev", "/dev",
  ];
  const conversation = requirements?.ConversationRoot ?? "";
  if (conversation !== "") {
    // 保持与 Docker 工作区一致的目录布局：原生 CLI 在两种模式下拥有相同的 HOME 与 <root>/ws。
    args.push(
      "--bind",
      path.join(conversation, "home"),
      path.join(conversation, "home"),
      "--bind",
      root,
      path.join(conversation, "ws")
    );
    // 私有 /tmp 可能会遮蔽会话根目录下的生成附件目录，因此只读挂载回来。
    const attachments = path.join(conversation, "attachments");
    args.push("--ro-bind-try", attachments, attachments);
    // 审批钩子保持只读，与 Docker 工作区行为一致。
    const [parents, files] = conversationGuardPaths(conversation);
    for (const dir of parents ?? []) {
      args.push("--bind", dir, dir);
    }
    for (const file of files ?? []) {
      args.push("--ro-bind", file, file);
    }
  }
  if (requirements?.BunFS && ensureBunFSMountPoint()) {
    args.push("--tmpfs", bunFSMountPoint);
  }
  const stateDirs = agentStateDirectories(requirements);
  for (const state of stateDirs ?? []) {
    try {
      const info = fs.statSync(state.path);
      if (info.isDirectory()) {
        args.push("--bind", state.path, state.path);
      }
    } catch (statErr) {
      if (statErr && statErr.code !== "ENOENT") {
        throw statErr;
      }
    }
  }
  args.push("--");
  return args;
}

/**
 * 为 Docker 沙箱生成 Agent CLI 状态目录及其附带状态文件的 `--mount type=bind,...` 参数列表。
 * 仅暴露本次调用所选 CLI 的状态目录，认证与会话状态保留在操作者宿主机主目录中，不拷贝到工作区或环境变量。
 *
 * @param {SandboxRequirements} requirements - 沙箱需求。
 * @returns {string[] | null} Docker `--mount` 参数数组；无状态目录需求时返回 `null`，路径类型非法时抛出 `Error`。
 */
function dockerAgentStateMountRequirements(requirements) {
  const stateDirs = agentStateDirectories(requirements);
  if (!stateDirs || stateDirs.length === 0) {
    return null;
  }
  const args = [];
  for (const state of stateDirs) {
    let info;
    try {
      info = fs.statSync(state.path);
    } catch (statErr) {
      if (statErr && statErr.code === "ENOENT") {
        continue;
      }
      throw statErr;
    }
    if (!info.isDirectory()) {
      throw new Error(`Agent CLI state path is not a directory: ${state.path}`);
    }
    const target = path.posix.join("/root", path.basename(state.path));
    args.push("--mount", `type=bind,src=${state.path},dst=${target}`);
    for (const name of state.files ?? []) {
      const stateFile = path.join(path.dirname(state.path), name);
      let fileInfo;
      try {
        fileInfo = fs.statSync(stateFile);
      } catch (fileErr) {
        if (fileErr && fileErr.code === "ENOENT") {
          continue;
        }
        throw fileErr;
      }
      if (!fileInfo.isFile()) {
        throw new Error(`Agent CLI state path is not a regular file: ${stateFile}`);
      }
      args.push("--mount", `type=bind,src=${stateFile},dst=/root/${name}`);
    }
  }
  return args;
}

module.exports = {
  appendEnvironment,
  controlledBaseEnvironment,
  processSandbox,
  createSeatbelt,
  createBwrap,
  NativeSandboxAvailable,
  probeNativeSandbox,
  createProcessSandbox,
  processSandboxBinary,
  lookupEnvSlice,
  processDockerHost,
  seatbeltWritableTemps,
  preferredSeatbeltTemp,
  agentStateDirectoryRequirements,
  resolvedCLIState,
  agentStateDirectories,
  seatbeltProfileCommand,
  seatbeltPathVariants,
  seatbeltResolvePath,
  bunFSMountPoint,
  ensureBunFSMountPoint,
  bwrapPrivateBinds,
  bwrapChdir,
  bwrapArgsCommand,
  dockerAgentStateMountRequirements,
};
