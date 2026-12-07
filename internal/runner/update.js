// update.js —— 对应 Go 文件：internal/runner/update.go
//
// 文件作用与职责边界：
// 负责 Runner 主程序、Gate MCP 伴随二进制以及 Docker Git/MCP 辅助二进制的元数据拉取、
// SHA-256 校验下载、ELF 可执行格式校验、空闲检查与原子替换更新流程。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(d *Daemon) ...` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `debug/elf`、`net/http` 保留原始包路径 `require` 与调用形状，不做假实现；
// - Go 的 `defer` 译为 `try ... finally`；
// - Go 的 `(val, error)` / `(val1, val2, error)` 译为成功返回值（或二元组）、失败 `throw err`；
// - Go 的 `select` 等待 `d.dockerHelperSyncDone` 译为 `Promise.race` 异步等待；
// - Go 的 `runtime.GOOS` / `runtime.GOARCH` 映射为 Node.js 平台与架构字符串（`win32` -> `windows`，`x64` -> `amd64`）。

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const elf = require("debug/elf"); // 对应 Go 标准库 debug/elf
const http = require("net/http"); // 对应 Go 标准库 net/http

const {
  DockerRunnerHelperPath,
  WithDockerRunnerHelperWait,
} = require("../runtime/mcp_call.js");
const { Daemon } = require("./daemon.js"); // 待翻译
const { runnerMaintenanceKey } = require("./maintenance.js"); // 待翻译

// 对应 Go runtime.GOOS 与 runtime.GOARCH
const runtimeGOOS = process.platform === "win32" ? "windows" : process.platform;
const runtimeGOARCH = process.arch === "x64" ? "amd64" : process.arch;

/**
 * 通知入口进程已安装新版本二进制并准备重启（`exec`）。
 */
const ErrUpdateReady = new Error("runner update ready");

const maxRunnerBinarySize = 512 * 1024 * 1024;

/**
 * 在领取新任务前检查 Gate MCP 伴随程序与 Runner 主程序是否有可用更新。
 * 使用场景：Daemon 主循环每次准备领取任务之前调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @returns {void} 无返回值。
 */
Daemon.prototype.checkUpdatesBeforeClaim = function checkUpdatesBeforeClaim(ctx) {
  try {
    this.checkGateMCPUpdates(ctx);
  } catch (err) {
    if (!ctx || !ctx.aborted) {
      console.log(`gate MCP update: ${err}`);
    }
  }
  let binary;
  try {
    binary = currentRunnerExecutable();
  } catch (err) {
    console.log(`runner update: locate executable: ${err}`);
    return;
  }
  try {
    this.checkForUpdate(ctx, binary);
  } catch (err) {
    if (!ctx || !ctx.aborted) {
      console.log(`runner update: ${err}`);
    }
  }
};

/**
 * 检查并更新 Gate MCP 伴随可执行文件。
 * macOS 上的 Runner 若配置了含 `{os}` 占位符的路径模式，也会同步更新供 Docker 沙箱使用的 Linux 版本。
 * 使用场景：由 `checkUpdatesBeforeClaim` 在 Runner 空闲时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @returns {void} 无返回值；任一目标平台更新失败时抛出 `Error`。
 */
Daemon.prototype.checkGateMCPUpdates = function checkGateMCPUpdates(ctx) {
  const pattern = String(process.env.AGENTFLOW_GATE_MCP_BINARY || "").trim();
  if (pattern === "" || this.running !== 0) {
    return;
  }
  const targetOSes = [runtimeGOOS];
  if (runtimeGOOS === "darwin" && pattern.includes("{os}")) {
    targetOSes.push("linux");
  }
  for (const targetOS of targetOSes) {
    const targetPath = pattern.replaceAll("{os}", targetOS).replaceAll("{arch}", runtimeGOARCH);
    const endpoint = `${this.client.base}/runners/agentflow-gate-mcp?os=${targetOS}&arch=${runtimeGOARCH}`;
    try {
      this.checkCompanionBinaryUpdate(ctx, "gate MCP", endpoint, targetPath, null, true);
    } catch (err) {
      throw new Error(`${targetOS}/${runtimeGOARCH}: ${err.message || err}`, { cause: err });
    }
  }
};

/**
 * 刷新供 Docker 沙箱使用的 Linux Git/MCP 辅助二进制。
 * 在首次同步成功前，重扫必须重试版本检查，即使本地已有旧版可用辅助程序。
 * 使用场景：Runner 启动初始化或后台周期刷新 Docker 辅助程序时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {boolean} repairOnly 为 `true` 时若本地已有校验通过的辅助程序则跳过远端检查。
 * @returns {boolean} 刷新成功返回 `true`，失败记录日志并返回 `false`。
 */
Daemon.prototype.refreshDockerRunnerHelper = function refreshDockerRunnerHelper(ctx, repairOnly) {
  try {
    this.checkDockerRunnerHelperUpdate(ctx, repairOnly);
    return true;
  } catch (err) {
    if (!ctx || !ctx.aborted) {
      console.log(`Docker Git/MCP helper update: ${err}`);
    }
    return false;
  }
};

/**
 * 检查并按需下载安装 Docker Git/MCP 辅助二进制。
 * 沙箱会将该可执行文件复制到工作区中，因此原子替换可以与活跃任务及等待首次下载的请求并行进行。
 * 使用场景：由 `refreshDockerRunnerHelper` 调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {boolean} repairOnly 为 `true` 时仅在本地文件缺失或损坏时下载修复。
 * @returns {void} 无返回值；失败时抛出 `Error`。
 */
Daemon.prototype.checkDockerRunnerHelperUpdate = function checkDockerRunnerHelperUpdate(ctx, repairOnly) {
  const helperPath = DockerRunnerHelperPath();
  const validateInstalled = (p) => {
    validateDockerRunnerHelper(p, false);
  };
  if (repairOnly) {
    try {
      validateInstalled(helperPath);
      return;
    } catch (_) {
      // 校验未通过则继续执行下载修复
    }
  }
  try {
    fs.mkdirSync(path.dirname(helperPath), { recursive: true, mode: 0o755 });
  } catch (err) {
    throw new Error(`create Docker Git/MCP helper directory: ${err.message || err}`, { cause: err });
  }
  this.checkCompanionBinaryUpdate(
    ctx,
    "Docker Git/MCP helper",
    this.runnerUpdateEndpoint("linux"),
    helperPath,
    validateInstalled,
    false
  );
};

/**
 * 向上下文注入 Docker 辅助二进制同步等待钩子，供沙箱初始化阶段按需等待首次下载完成。
 * 使用场景：处理工作区请求或启动任务前包装上下文。
 *
 * @param {AbortSignal | null} ctx 原始上下文取消信号（`context.Context`）。
 * @returns {AbortSignal | null} 注入等待回调后的上下文（若尚未创建同步完成信号则原样返回）。
 */
Daemon.prototype.withDockerRunnerHelperWait = function withDockerRunnerHelperWait(ctx) {
  if (this.dockerHelperSyncDone === null || this.dockerHelperSyncDone === undefined) {
    return ctx;
  }
  return WithDockerRunnerHelperWait(ctx, this.waitForDockerRunnerHelper.bind(this));
};

/**
 * 等待后台 Docker 辅助二进制首次同步完成，最长等待 5 秒。
 * 若本地已有可用于工作区复制的合法辅助文件，则直接放行而不阻塞；请求超时放弃时不会中断后台下载。
 * 使用场景：作为 `WithDockerRunnerHelperWait` 注册的等待回调在沙箱准备时触发。
 *
 * @param {AbortSignal | null} ctx 请求上下文取消信号（`context.Context`）。
 * @param {string} helperPath 辅助二进制本地路径。
 * @returns {Promise<void>} 同步就绪或本地可用时正常返回；超时或上下文取消时抛出 `Error`。
 */
Daemon.prototype.waitForDockerRunnerHelper = async function waitForDockerRunnerHelper(ctx, helperPath) {
  if (this.dockerHelperSyncDone && this.dockerHelperSyncDone.closed) {
    return;
  }
  // 复制进工作区的副本会自行设置可执行权限
  try {
    validateDockerRunnerHelper(helperPath, true);
    return;
  } catch (_) {
    // 本地不可用时进入限时等待
  }
  // 工作区请求可提前超时放弃，但绝不控制后台下载器的截止时间
  let timer = null;
  let onAbort = null;
  try {
    await new Promise((resolve, reject) => {
      if (ctx && ctx.aborted) {
        reject(new Error(`Docker Git/MCP helper is still syncing: ${ctx.reason || "context canceled"}`));
        return;
      }
      onAbort = () => {
        reject(new Error(`Docker Git/MCP helper is still syncing: ${ctx.reason || "context canceled"}`));
      };
      if (ctx) {
        ctx.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => {
        reject(new Error("Docker Git/MCP helper is still syncing: context deadline exceeded"));
      }, 5 * 1000);
      Promise.resolve(this.dockerHelperSyncDone).then(() => resolve());
    });
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (ctx && onAbort !== null) {
      ctx.removeEventListener("abort", onAbort);
    }
  }
};

/**
 * 校验 Docker Git/MCP 辅助二进制是否为当前架构下完整且包含可执行加载段的 Linux 64 位小端 ELF 文件。
 * 当 `forWorkspace` 为 `true` 时，允许以 `#!` 开头的本地自定义脚本包装器并放宽宿主机可执行位检查。
 * 使用场景：下载新版本辅助程序校验、修复检查以及工作区等待放行前验证。
 *
 * @param {string} helperPath 辅助文件路径。
 * @param {boolean} forWorkspace 是否用于工作区复制场景（放宽可执行位并允许 `#!` 脚本包装器）。
 * @returns {void} 校验通过无返回值；不符合要求时抛出 `Error`。
 */
function validateDockerRunnerHelper(helperPath, forWorkspace) {
  let machine;
  switch (runtimeGOARCH) {
    case "arm64":
      machine = elf.EM_AARCH64;
      break;
    case "amd64":
      machine = elf.EM_X86_64;
      break;
    default:
      throw new Error(`unsupported Linux helper architecture ${runtimeGOARCH}`);
  }
  const info = fs.statSync(helperPath);
  if (!info.isFile()) {
    throw new Error(`expected regular Linux/${runtimeGOARCH} helper file`);
  }
  if (!forWorkspace && (info.mode & 0o111) === 0) {
    throw new Error(`expected executable Linux/${runtimeGOARCH} helper`);
  }
  const fd = fs.openSync(helperPath, "r");
  try {
    if (forWorkspace) {
      // 与安装脚本一致允许本地自定义包装脚本；平台分发产物必须为 ELF
      const header = Buffer.alloc(2);
      try {
        const bytesRead = fs.readSync(fd, header, 0, 2, 0);
        if (bytesRead === 2 && header[0] === 0x23 && header[1] === 0x21) {
          return;
        }
      } catch (_) {
        // 读取头失败时继续走 ELF 解析
      }
    }
    let file;
    try {
      file = elf.NewFile(fd);
    } catch (err) {
      throw new Error(`expected Linux/${runtimeGOARCH} ELF helper: ${err.message || err}`, { cause: err });
    }
    if (
      file.Class !== elf.ELFCLASS64 ||
      file.Data !== elf.ELFDATA2LSB ||
      file.Machine !== machine ||
      (file.OSABI !== elf.ELFOSABI_NONE && file.OSABI !== elf.ELFOSABI_LINUX) ||
      (file.Type !== elf.ET_EXEC && file.Type !== elf.ET_DYN)
    ) {
      throw new Error(
        `expected Linux/${runtimeGOARCH} executable, got ELF ${file.Class} ${file.Data} ${file.Machine} ${file.OSABI} ${file.Type}`
      );
    }
    const size = info.size;
    let hasExecutableSegment = false;
    for (const segment of file.Progs || []) {
      if (
        segment.Type !== elf.PT_NULL &&
        segment.Filesz > 0 &&
        (segment.Off > size || segment.Filesz > size - segment.Off)
      ) {
        throw new Error(`incomplete Linux/${runtimeGOARCH} ELF helper segment`);
      }
      if (segment.Type === elf.PT_LOAD) {
        if (segment.Filesz > segment.Memsz) {
          throw new Error(`invalid Linux/${runtimeGOARCH} ELF helper load segment`);
        }
        hasExecutableSegment = hasExecutableSegment || (segment.Filesz > 0 && (segment.Flags & elf.PF_X) !== 0);
      }
    }
    if (!hasExecutableSegment) {
      throw new Error(`Linux/${runtimeGOARCH} ELF helper has no executable load segment`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 通用的伴随二进制更新流程：拉取远端元数据、比对本地 SHA-256、下载并校验临时文件、
 * 可选要求 Runner 处于空闲状态并二次校验本地文件未被篡改后原子重命名替换。
 * 使用场景：供 Gate MCP 与 Docker Git/MCP 辅助二进制更新复用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} name 伴随程序可读名称（用于日志与错误信息）。
 * @param {string} endpoint 二进制下载与元数据接口地址。
 * @param {string} targetPath 本地安装路径。
 * @param {((filePath: string) => void) | null} validate 可选的文件内容校验回调（失败抛出 `Error`）。
 * @param {boolean} requireIdle 是否要求替换前 Runner 处于空闲状态。
 * @returns {void} 无返回值；下载、校验或替换失败时抛出 `Error`。
 */
Daemon.prototype.checkCompanionBinaryUpdate = function checkCompanionBinaryUpdate(
  ctx,
  name,
  endpoint,
  targetPath,
  validate,
  requireIdle
) {
  const metadata = runnerBinaryMetadata(ctx, endpoint);
  let localHash = "";
  try {
    localHash = hashFile(targetPath);
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw err;
    }
  }
  if (localHash.toLowerCase() === metadata.SHA256.toLowerCase()) {
    let valid = true;
    if (typeof validate === "function") {
      try {
        validate(targetPath);
      } catch (_) {
        valid = false;
      }
    }
    if (valid) {
      return;
    }
  }
  const tmp = downloadRunnerBinary(ctx, endpoint, targetPath, metadata.SHA256);
  try {
    if (typeof validate === "function") {
      try {
        validate(tmp);
      } catch (err) {
        throw new Error(`validate ${name}: ${err.message || err}`, { cause: err });
      }
    }
    let unlocked = false;
    if (requireIdle) {
      if (!this.updateMu.TryLock()) {
        return;
      }
      unlocked = true;
    }
    try {
      if (requireIdle && this.runnerExecutionActive()) {
        return;
      }
      if (this.updateReady.Load() || (ctx && ctx.aborted)) {
        return;
      }
      let current = "";
      try {
        current = hashFile(targetPath);
      } catch (err) {
        if (err.code !== "ENOENT") {
          throw err;
        }
      }
      if (current !== localHash) {
        throw new Error(`${name} executable changed during update`);
      }
      try {
        fs.renameSync(tmp, targetPath);
      } catch (err) {
        throw new Error(`replace ${name} executable: ${err.message || err}`, { cause: err });
      }
      console.log(`${name} update installed (${metadata.SHA256.slice(0, 12)}) at ${targetPath}`);
    } finally {
      if (unlocked) {
        this.updateMu.Unlock();
      }
    }
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {
      // 替换成功后临时文件已不存在，忽略清理错误
    }
  }
};

/**
 * 定位当前运行中的 Runner 可执行文件真实路径（自动解析符号链接）。
 * 使用场景：自更新检查与维护接口获取当前二进制路径。
 *
 * @returns {string} 可执行文件绝对路径；定位失败时抛出 `Error`。
 */
function currentRunnerExecutable() {
  const binary = process.execPath;
  if (!binary) {
    throw new Error("unable to locate runner executable");
  }
  try {
    return fs.realpathSync(binary);
  } catch (_) {
    return binary;
  }
}

const errRunnerUpdateBusy = new Error("runner is busy");

/**
 * 拼接指定目标操作系统的 Runner 二进制更新下载地址。
 * 使用场景：查询主程序或 Linux Docker 辅助程序元数据与下载文件。
 *
 * @param {string} targetOS 目标操作系统名（如 `linux`、`darwin`、`windows`）。
 * @returns {string} 完整的下载接口 URL。
 */
Daemon.prototype.runnerUpdateEndpoint = function runnerUpdateEndpoint(targetOS) {
  return `${this.client.base}/runners/agentflow-runner?os=${targetOS}&arch=${runtimeGOARCH}`;
};

/**
 * 计算本地 Runner 可执行文件的 SHA-256，并向控制面拉取远端期望的 SHA-256。
 * 使用场景：自更新安装及维护检查接口比对本地与远端版本。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} binary 本地 Runner 可执行文件路径。
 * @returns {[string, string]} 返回 `[local, expected]` 二元组；读取本地文件或远端元数据失败时抛出 `Error`。
 */
Daemon.prototype.runnerUpdateHashes = function runnerUpdateHashes(ctx, binary) {
  const local = hashFile(binary);
  const remote = runnerBinaryMetadata(ctx, this.runnerUpdateEndpoint(runtimeGOOS));
  return [local, remote.SHA256];
};

/**
 * 尝试安装 Runner 主程序更新，并将“Runner 忙碌”视为可忽略的正常跳过。
 * 使用场景：由 `checkUpdatesBeforeClaim` 调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} binary 本地 Runner 可执行文件路径。
 * @returns {void} 无返回值；发生非忙碌错误时抛出 `Error`。
 */
Daemon.prototype.checkForUpdate = function checkForUpdate(ctx, binary) {
  try {
    this.installRunnerUpdate(ctx, binary);
  } catch (err) {
    if (err === errRunnerUpdateBusy || err.cause === errRunnerUpdateBusy) {
      return;
    }
    throw err;
  }
};

/**
 * 判断 Runner 当前是否正忙于 CLI 维护或任意任务/会话/终端/检查点传输执行。
 * 使用场景：Runner 主程序自更新下载前与替换前的空闲检查。
 *
 * @returns {boolean} 有活跃维护或执行工作时返回 `true`。
 */
Daemon.prototype.runnerWorkActive = function runnerWorkActive() {
  const updatingCLI = this.maintenance.active !== "" && this.maintenance.active !== runnerMaintenanceKey;
  return updatingCLI || this.runnerExecutionActive();
};

/**
 * 判断 Runner 当前是否存在活跃的任务执行、会话进程、工作区终端或检查点传输。
 * 使用场景：原生 CLI 更新、伴随程序更新与主程序更新的空闲门禁检查。
 *
 * @returns {boolean} 存在活跃执行时返回 `true`。
 */
Daemon.prototype.runnerExecutionActive = function runnerExecutionActive() {
  return (
    this.running !== 0 ||
    this.conversationProcesses.Active() ||
    this.workspaceTerminals.Active() ||
    this.checkpointTransfers.Active()
  );
};

/**
 * 在领取围栏外下载并校验新版 Runner 二进制，替换前再次加锁确认空闲且排除新的工作区请求。
 * 替换成功后将 `d.updateReady` 置为 `true`，触发外层主循环优雅重启。
 * 使用场景：由 `checkForUpdate` 或维护接口手动触发 Runner 更新。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} binary 本地 Runner 可执行文件路径。
 * @returns {boolean} 已安装新版本或之前已就绪返回 `true`，本地已是最新返回 `false`；忙碌或出错时抛出 `Error`。
 */
Daemon.prototype.installRunnerUpdate = function installRunnerUpdate(ctx, binary) {
  if (this.runnerWorkActive() || !this.updateDownloadMu.TryLock()) {
    throw errRunnerUpdateBusy;
  }
  try {
    if (this.updateReady.Load()) {
      return true;
    }
    const [localHash, expectedHash] = this.runnerUpdateHashes(ctx, binary);
    if (localHash.toLowerCase() === expectedHash.toLowerCase()) {
      return false;
    }
    const tmp = downloadRunnerBinary(ctx, this.runnerUpdateEndpoint(runtimeGOOS), binary, expectedHash);
    try {
      if (!this.updateMu.TryLock()) {
        throw errRunnerUpdateBusy;
      }
      try {
        if (this.runnerWorkActive()) {
          throw errRunnerUpdateBusy;
        }
        if (ctx && ctx.aborted) {
          throw ctx.reason || new Error("context canceled");
        }
        // 下载期间可能发生了人工手动升级，替换前再次比对当前文件哈希
        let current;
        try {
          current = hashFile(binary);
        } catch (err) {
          throw new Error(`check runner executable before update: ${err.message || err}`, { cause: err });
        }
        if (current !== localHash) {
          throw new Error("runner executable changed during update");
        }
        try {
          fs.renameSync(tmp, binary);
        } catch (err) {
          throw new Error(`replace runner executable: ${err.message || err}`, { cause: err });
        }
        this.updateReady.Store(true);
        console.log(`runner update installed (${expectedHash.slice(0, 12)}); restarting`);
        return true;
      } finally {
        this.updateMu.Unlock();
      }
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch (_) {
        // 替换成功后临时文件已不存在，忽略清理错误
      }
    }
  } finally {
    this.updateDownloadMu.Unlock();
  }
};

/**
 * 远端二进制校验元数据（对应 Go `binaryMetadata` 结构体）。
 */
class binaryMetadata {
  /**
   * 创建二进制元数据实例，按 Go 零值初始化字段。
   *
   * @param {Partial<binaryMetadata>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 二进制文件的十六进制 SHA-256 校验和。 */
    this.SHA256 = init.SHA256 ?? init.sha256 ?? "";
  }
}

/**
 * 向指定接口请求 `&metadata=1` 元数据 JSON，并校验其中的 64 位十六进制 SHA-256 摘要格式。
 * 使用场景：伴随程序更新与主程序自更新前获取远端期望校验和。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} endpoint 二进制下载接口基础地址。
 * @returns {binaryMetadata} 解析并校验通过的元数据对象；网络失败、状态码非 200 或摘要非法时抛出 `Error`。
 */
function runnerBinaryMetadata(ctx, endpoint) {
  const request = http.NewRequestWithContext(ctx, http.MethodGet, endpoint + "&metadata=1", null);
  const client = new http.Client({ Timeout: 2 * 60 * 1000 });
  const resp = client.Do(request);
  try {
    if (resp.StatusCode !== http.StatusOK) {
      throw new Error(`runner metadata: HTTP ${resp.StatusCode}`);
    }
    let raw;
    try {
      raw = resp.ReadJSON(1 << 20);
    } catch (err) {
      throw new Error(`decode runner metadata: ${err.message || err}`, { cause: err });
    }
    const metadata = new binaryMetadata(raw);
    if (metadata.SHA256.length !== 64) {
      throw new Error("invalid runner checksum");
    }
    if (!/^[0-9a-fA-F]{64}$/.test(metadata.SHA256)) {
      throw new Error("invalid runner checksum: invalid hex string");
    }
    return metadata;
  } finally {
    resp.Body.Close();
  }
}

/**
 * 从控制面下载二进制文件到目标目录同分区的临时文件，流式校验长度上限与 SHA-256，
 * 并设置 `0755` 权限与落盘同步后返回临时文件路径。
 * 使用场景：下载新版 Runner 主程序或伴随二进制，供调用方进一步校验与原子重命名替换。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} endpoint 二进制下载接口 URL。
 * @param {string} binary 目标安装文件路径（临时文件将创建在其同级目录以保证原子重命名）。
 * @param {string} expectedHash 期望的 64 位十六进制 SHA-256 摘要。
 * @returns {string} 已校验落盘的临时文件绝对路径；下载、大小或校验和异常时抛出 `Error`。
 */
function downloadRunnerBinary(ctx, endpoint, binary, expectedHash) {
  const request = http.NewRequestWithContext(ctx, http.MethodGet, endpoint, null);
  const client = new http.Client({ Timeout: 5 * 60 * 1000 });
  const resp = client.Do(request);
  try {
    if (resp.StatusCode !== http.StatusOK) {
      throw new Error(`download runner: HTTP ${resp.StatusCode}`);
    }
    const dir = path.dirname(binary);
    const tmpPath = path.join(dir, `.agentflow-runner-update-${crypto.randomBytes(6).toString("hex")}`);
    const fd = fs.openSync(tmpPath, "wx", 0o600);
    let remove = true;
    let closed = false;
    try {
      const hash = crypto.createHash("sha256");
      const data = resp.ReadBytes(maxRunnerBinarySize + 1);
      const n = data.length;
      if (n === 0 || n > maxRunnerBinarySize) {
        throw new Error("runner binary is empty or too large");
      }
      fs.writeSync(fd, data, 0, n);
      hash.update(data);
      const got = hash.digest("hex");
      if (got.toLowerCase() !== expectedHash.toLowerCase()) {
        throw new Error(`runner checksum mismatch: expected ${expectedHash}, got ${got}`);
      }
      fs.fchmodSync(fd, 0o755);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      closed = true;
      remove = false;
      return tmpPath;
    } finally {
      if (!closed) {
        try {
          fs.closeSync(fd);
        } catch (_) {
          // 忽略关闭错误
        }
      }
      if (remove) {
        try {
          fs.unlinkSync(tmpPath);
        } catch (_) {
          // 忽略清理错误
        }
      }
    }
  } finally {
    resp.Body.Close();
  }
}

/**
 * 计算指定本地文件的十六进制 SHA-256 摘要。
 * 使用场景：更新前比对本地二进制与远端元数据、替换前二次确认文件未被外部修改。
 *
 * @param {string} filePath 本地文件路径。
 * @returns {string} 小写十六进制 SHA-256 字符串；读取文件失败时抛出 `Error`。
 */
function hashFile(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const hash = crypto.createHash("sha256");
    const buf = Buffer.alloc(64 * 1024);
    for (;;) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {
  ErrUpdateReady,
  validateDockerRunnerHelper,
  currentRunnerExecutable,
  errRunnerUpdateBusy,
  binaryMetadata,
  runnerBinaryMetadata,
  downloadRunnerBinary,
  hashFile,
};
