/**
 * @file internal/runtime/toolchain.js
 * @description 对应 Go 源文件：internal/runtime/toolchain.go
 *
 * 职责与边界：
 * 管理自定义 Docker 镜像沙箱使用的平台内置工具链（Node.js、npm、npx、可重定位 Python 3 及平台打包的 CLI 包）：
 * 负责将平台镜像内的工具链按构建版本一次性复制到宿主机可见的 CLI 目录、通过跨进程文件锁串行化写入、
 * 按需复制平台打包的 npm CLI 及其全部可执行符号链接、解析 ELF 动态链接器以决定容器内是否追加 `PATH`，
 * 并在 `dockerSandbox.prototype` 上挂载工具链环境变量装配方法。
 *
 * 语法差异说明：
 * - `context.Context` 译为 `AbortSignal`；`context.WithTimeout` 译为 `AbortSignal.timeout`。
 * - Go 多返回值 `(值, error)` 译为成功返回值、失败抛出 `Error`；仅 `error` 译为成功返回 `undefined`、失败抛出 `Error`；`(值, bool)` 译为 `[值, boolean]`。
 * - `defer` 译为 `try { ... } finally { ... }`；`time.Duration` 译为毫秒数。
 * - Go 标准库 `debug/elf`、`io`、`os`、`os/exec`、`path/filepath` 通过占位 `require` 保留原始调用形状，便于 1:1 对照。
 * - `sandbox_docker.js` 在函数内部延迟 `require("./toolchain.js")`，因此本文件可在顶层引入 `dockerSandbox` 并在其原型上挂载方法而不构成循环加载。
 */

"use strict";

const elf = require("debug/elf"); // Go debug/elf（标准库占位引用，保留原始调用形状）
const io = require("io"); // Go io（标准库占位引用，保留原始调用形状）
const os = require("os"); // Go os（标准库占位引用，保留原始调用形状）
const exec = require("os/exec"); // Go os/exec（标准库占位引用，保留原始调用形状）
const filepath = require("path/filepath"); // Go path/filepath（标准库占位引用，保留原始调用形状）

const { RuntimeCLIDir, fileIsExecutable } = require("./claude_install.js"); // 对应 Go 同包函数
const { dockerSandbox, isolatedRuntimeImage } = require("./sandbox_docker.js"); // 对应 Go 同包类型与函数
const { flockExclusive, unlockFile } = require("./workspace_lock.js"); // 对应 Go 同包函数，待翻译

// 自定义镜像沙箱可能缺少原生 CLI 及其钩子所需的 Node.js、npm 或 Python 3。
// 平台容器无法将自身镜像内路径直接绑定到同级容器，因此每次平台构建将 Node.js 前缀、
// 其中打包的 CLI 和可重定位 Python 复制到宿主机可见的 CLI 目录一次。
// 沙箱以只读方式挂载并追加到 PATH 末尾，从而镜像自带工具仍然优先。
const toolchainEnv = "AGENTFLOW_TOOLCHAIN";

// 平台镜像内部的工具链源路径；测试中会将其指向临时夹具目录。
let toolchainNodePrefix = "/usr/local";
let toolchainPythonDir = "/app/python";
let toolchainCommitFile = "/app/loopforge-commit";

// toolchainPathSetup 在 exec 传入工具链路径且容器内存在 node 所需 ELF 解释器时将其追加到 PATH。
// musl（Alpine）或异构架构镜像保持原 PATH 并用自身包管理器安装 CLI 和 python3，
// 因为 `command -v` 无法判断工具链二进制在该镜像中无法启动。
const toolchainPathSetup = `if [ -n "\${AGENTFLOW_TOOLCHAIN:-}" ] && [ -r "$AGENTFLOW_TOOLCHAIN/.interp" ]; then
  toolchain_interp=
  read -r toolchain_interp < "$AGENTFLOW_TOOLCHAIN/.interp" || :
  if [ -n "$toolchain_interp" ] && [ -e "$toolchain_interp" ]; then
    PATH=$PATH:$AGENTFLOW_TOOLCHAIN/bin:$AGENTFLOW_TOOLCHAIN/python/bin
    export PATH
  fi
  unset toolchain_interp
fi
`;

// toolchainLockTimeout 限制等待其他进程复制工具链的最长时间（15 分钟，毫秒数）；
// 在慢速数据目录上冷复制工具链可能需要数分钟。
const toolchainLockTimeout = 15 * 60 * 1000;

// toolchainBeforeLock 允许测试观察已通过无锁快速路径、即将等待文件锁的调用方。
let toolchainBeforeLock = function () {};

/**
 * 在共享 CLI 目录的所有平台进程之间串行化工具链写入操作。
 * 写入方在加锁后会重新检查就绪标记，确保其他进程已发布的目录不会被覆盖。
 *
 * @param {string} parent - 工具链版本目录的父目录路径（锁文件 `.lock` 所在目录）。
 * @returns {Function} 解锁函数 `() => void`，调用后释放并关闭文件锁。
 * @throws {Error} 目录创建失败、锁文件打开失败或等待排他锁超时/失败时抛出错误。
 */
function lockToolchain(parent) {
  toolchainBeforeLock();
  try {
    os.MkdirAll(parent, 0o755);
  } catch (err) {
    throw new Error(`准备工具链目录失败：${err.message}`, { cause: err });
  }
  const f = os.OpenFile(filepath.Join(parent, ".lock"), os.O_CREATE | os.O_RDWR, 0o644);
  const ctx = AbortSignal.timeout(toolchainLockTimeout);
  try {
    flockExclusive(ctx, f);
  } catch (err) {
    try {
      f.Close();
    } catch (_) {
      // 忽略关闭错误，保留加锁失败原因
    }
    throw new Error(`等待工具链锁失败：${err.message}`, { cause: err });
  }
  return function () {
    try {
      unlockFile(f);
    } catch (_) {
      // 忽略解锁错误
    }
  };
}

/**
 * 返回当前平台构建对应的工具链副本目录，首次使用时自动创建并原子发布。
 * 当未配置 CLI 目录或进程未运行在平台镜像中时返回空字符串 `""`。
 *
 * @returns {string} 已就绪的工具链目录路径；未启用或不可用时返回 `""`。
 * @throws {Error} 加锁、暂存目录创建、复制工具链、写入 `.ready` 标记或原子重命名失败时抛出错误。
 */
function RuntimeToolchainDir() {
  const [dir, ok] = toolchainLocation();
  if (!ok) {
    return "";
  }
  const parent = filepath.Dir(dir);
  const ready = filepath.Join(dir, ".ready");
  try {
    os.Stat(ready);
    return dir;
  } catch (_) {
    // 尚未发布，进入加锁准备流程
  }
  const unlock = lockToolchain(parent);
  try {
    try {
      os.Stat(ready);
      return dir;
    } catch (_) {
      // 持锁二次检查仍未就绪，开始复制到暂存目录
    }
    let stage;
    try {
      stage = os.MkdirTemp(parent, ".stage-");
    } catch (err) {
      throw new Error(`准备工具链目录失败：${err.message}`, { cause: err });
    }
    try {
      os.Chmod(stage, 0o755);
      try {
        copyToolchain(stage);
      } catch (err) {
        throw new Error(`复制工具链失败：${err.message}`, { cause: err });
      }
      os.WriteFile(filepath.Join(stage, ".ready"), null, 0o644);
      // 能进入此处说明目标目录从未获得过 .ready 标记，可以安全清理。
      os.RemoveAll(dir);
      try {
        os.Rename(stage, dir);
      } catch (err) {
        throw new Error(`启用工具链失败：${err.message}`, { cause: err });
      }
      return dir;
    } finally {
      os.RemoveAll(stage);
    }
  } finally {
    unlock();
  }
}

/**
 * 计算当前平台构建对应的工具链目标目录路径。
 * 当 CLI 目录未配置或平台镜像内不存在可执行 `node` 时返回 `["", false]`。
 *
 * @returns {[string, boolean]} 二元组 `[dir, ok]`：`dir` 为工具链目标目录，`ok` 表示当前环境支持工具链。
 */
function toolchainLocation() {
  const root = RuntimeCLIDir();
  if (root === "" || !fileIsExecutable(filepath.Join(toolchainNodePrefix, "bin", "node"))) {
    return ["", false];
  }
  return [filepath.Join(root, "toolchain", toolchainKey()), true];
}

/**
 * 仅在当前构建的工具链已经发布就绪时返回其目录路径。
 * 该函数从不触发复制，避免普通沙箱命令因工具链准备而阻塞或失败。
 *
 * @returns {string} 已发布的工具链目录路径；未就绪或不可用时返回 `""`。
 */
function readyToolchainDir() {
  const [dir, ok] = toolchainLocation();
  if (!ok) {
    return "";
  }
  try {
    os.Stat(filepath.Join(dir, ".ready"));
  } catch (_) {
    return "";
  }
  return dir;
}

/**
 * 生成当前平台构建的工具链版本键。
 * 优先读取平台镜像提交记录文件；其次回退为 `node_modules` 目录修改时间戳；最后回退为 `"default"`。
 *
 * @returns {string} 用作工具链子目录名的版本键字符串。
 */
function toolchainKey() {
  try {
    const data = os.ReadFile(toolchainCommitFile);
    const key = String(data).trim();
    if (key !== "" && !/[/\\ \t\r\n]/.test(key)) {
      return key;
    }
  } catch (_) {
    // 提交记录文件不可读时继续尝试修改时间
  }
  try {
    const info = os.Stat(filepath.Join(toolchainNodePrefix, "lib", "node_modules"));
    return "mtime-" + String(info.ModTime().Unix());
  } catch (_) {
    // 回退到默认键
  }
  return "default";
}

/**
 * 将平台镜像中的 node、npm、npx 与可重定位 Python 复制到暂存目录。
 * 打包的各 CLI 体积达数百 MB，改由 `EnsureToolchainCLI` 按需复制；前缀中的其他文件（如 docker CLI）不复制。
 *
 * @param {string} stage - 暂存目录绝对路径。
 * @returns {void} 无返回值。
 * @throws {Error} 目录创建、文件复制或写入 `.interp` 失败时抛出错误。
 */
function copyToolchain(stage) {
  const bin = filepath.Join(stage, "bin");
  const modules = filepath.Join(stage, "lib", "node_modules");
  os.MkdirAll(bin, 0o755);
  os.MkdirAll(modules, 0o755);
  const prefixBin = filepath.Join(toolchainNodePrefix, "bin");
  copyPreserving(bin, filepath.Join(prefixBin, "node"), filepath.Join(prefixBin, "npm"), filepath.Join(prefixBin, "npx"));
  copyPreserving(modules, filepath.Join(toolchainNodePrefix, "lib", "node_modules", "npm"));
  // 若缺少 .interp，沙箱启动脚本将不会把工具链加入 PATH。
  const interp = elfInterpreter(filepath.Join(prefixBin, "node"));
  if (interp !== "") {
    os.WriteFile(filepath.Join(stage, ".interp"), Buffer.from(interp + "\n", "utf8"), 0o644);
  }
  try {
    const info = os.Stat(toolchainPythonDir);
    if (info.IsDir()) {
      copyPreserving(stage, toolchainPythonDir);
    }
  } catch (_) {
    // 平台镜像未内置 Python 目录时跳过
  }
}

/**
 * 将平台镜像中打包的指定 CLI 所属 npm 包及其全部启动器符号链接复制到 `dir` 工具链目录。
 * 平台镜像未打包的二进制会被忽略，交由沙箱内安装器处理。
 *
 * @param {string} dir - 已发布的工具链根目录路径。
 * @param {string} binary - CLI 可执行文件名（不含路径分隔符）。
 * @returns {void} 无返回值。
 * @throws {Error} 获取工具链锁、复制 npm 包或创建启动器符号链接失败时抛出错误。
 */
function EnsureToolchainCLI(dir, binary) {
  if (dir === "" || binary === "" || /[/\\]/.test(binary)) {
    return;
  }
  const prefixBin = filepath.Join(toolchainNodePrefix, "bin");
  let target;
  try {
    target = os.Readlink(filepath.Join(prefixBin, binary));
  } catch (_) {
    return;
  }
  const [pkg, ok] = toolchainPackage(target);
  if (!ok) {
    return;
  }
  const launcher = filepath.Join(dir, "bin", binary);
  if (fileIsExecutable(launcher)) {
    return;
  }
  const unlock = lockToolchain(filepath.Dir(dir));
  try {
    if (fileIsExecutable(launcher)) {
      return;
    }
    installToolchainPackage(dir, binary, pkg);
    linkToolchainLaunchers(dir, pkg);
  } finally {
    unlock();
  }
}

/**
 * 通过暂存目录将平台镜像中的 npm 包 `pkg` 复制到工具链目录 `dir`，替换已有旧副本。
 *
 * @param {string} dir - 工具链根目录路径。
 * @param {string} binary - CLI 名称，仅用于构造复制失败时的错误文案。
 * @param {string} pkg - npm 包名（`"name"` 或 `"@scope/name"`）。
 * @returns {void} 无返回值。
 * @throws {Error} 暂存目录操作、复制或原子替换失败时抛出错误。
 */
function installToolchainPackage(dir, binary, pkg) {
  const modules = filepath.Join(dir, "lib", "node_modules");
  const dest = filepath.Join(modules, filepath.FromSlash(pkg));
  os.MkdirAll(filepath.Dir(dest), 0o755);
  const stage = os.MkdirTemp(filepath.Dir(dest), ".stage-");
  try {
    os.Chmod(stage, 0o755);
    try {
      copyPreserving(stage, filepath.Join(toolchainNodePrefix, "lib", "node_modules", filepath.FromSlash(pkg)));
    } catch (err) {
      throw new Error(`复制 ${binary} 失败：${err.message}`, { cause: err });
    }
    os.RemoveAll(dest);
    os.Rename(filepath.Join(stage, filepath.Base(dest)), dest);
  } finally {
    os.RemoveAll(stage);
  }
}

/**
 * 扫描平台镜像 `bin` 目录，将所有指向 `pkg` 的启动器符号链接创建到 `dir/bin` 下（覆盖旧链接）。
 *
 * @param {string} dir - 工具链根目录路径。
 * @param {string} pkg - 目标 npm 包名（`"name"` 或 `"@scope/name"`）。
 * @returns {void} 无返回值。
 * @throws {Error} 读取目录或创建符号链接失败时抛出错误。
 */
function linkToolchainLaunchers(dir, pkg) {
  const prefixBin = filepath.Join(toolchainNodePrefix, "bin");
  const entries = os.ReadDir(prefixBin);
  for (const entry of entries) {
    let link;
    try {
      link = os.Readlink(filepath.Join(prefixBin, entry.Name()));
    } catch (_) {
      continue;
    }
    const [other, ok] = toolchainPackage(link);
    if (!ok || other !== pkg) {
      continue;
    }
    const linkPath = filepath.Join(dir, "bin", entry.Name());
    try {
      os.Remove(linkPath);
    } catch (_) {
      // 忽略旧链接不存在的错误
    }
    os.Symlink(link, linkPath);
  }
}

/**
 * 解析 npm 启动器符号链接指向的包名（`"name"` 或 `"@scope/name"`）。
 * 不属于 `../lib/node_modules/` 或指向 `npm` 自身时返回 `["", false]`。
 *
 * @param {string} link - `bin` 目录下符号链接的目标路径。
 * @returns {[string, boolean]} 二元组 `[pkg, ok]`：`pkg` 为解析出的包名，`ok` 表示解析是否有效。
 */
function toolchainPackage(link) {
  if (!link.startsWith("../lib/node_modules/")) {
    return ["", false];
  }
  const rest = link.slice("../lib/node_modules/".length);
  const parts = rest.split("/");
  if (parts[0].startsWith("@")) {
    if (parts.length < 3) {
      return ["", false];
    }
    return [parts[0] + "/" + parts[1], true];
  }
  if (parts.length < 2 || parts[0] === "npm") {
    return ["", false];
  }
  return [parts[0], true];
}

/**
 * 读取动态链接 ELF 可执行文件请求的解释器路径（如 `/lib/ld-linux-aarch64.so.1`）。
 * 若目标文件不是动态 ELF 文件或读取失败，则返回空字符串 `""`。
 *
 * @param {string} filePath - 可执行文件路径。
 * @returns {string} 解释器绝对路径；非动态 ELF 或解析失败时返回 `""`。
 */
function elfInterpreter(filePath) {
  let f;
  try {
    f = elf.Open(filePath);
  } catch (_) {
    return "";
  }
  try {
    for (const prog of f.Progs) {
      if (prog.Type !== elf.PT_INTERP) {
        continue;
      }
      let data;
      try {
        data = io.ReadAll(prog.Open());
      } catch (_) {
        return "";
      }
      const interp = String(data).replace(/\x00+$/, "");
      if (!interp.startsWith("/") || /[\r\n]/.test(interp)) {
        return "";
      }
      return interp;
    }
    return "";
  } finally {
    f.Close();
  }
}

/**
 * 调用 `cp -a` 将一个或多个源路径以保留权限、时间戳与符号链接的方式复制到目标目录。
 *
 * @param {string} dst - 目标目录路径。
 * @param {...string} sources - 待复制的源路径列表。
 * @returns {void} 无返回值。
 * @throws {Error} `cp` 命令执行失败时抛出包含命令输出的错误。
 */
function copyPreserving(dst, ...sources) {
  const args = ["-a", ...sources, dst + "/"];
  try {
    exec.Command("cp", ...args).CombinedOutput();
  } catch (err) {
    const out = err.output ? String(err.output).trim() : "";
    throw new Error(`${err.message}: ${out}`, { cause: err });
  }
}

/**
 * 返回自定义镜像沙箱应使用的工具链目录；使用平台镜像的沙箱已自带这些工具，返回 `""`。
 *
 * @this {dockerSandbox}
 * @returns {string} 工具链目录路径，或不需要时返回 `""`。
 * @throws {Error} 创建或准备工具链目录失败时抛出错误。
 */
dockerSandbox.prototype.sandboxToolchain = function sandboxToolchain() {
  if (isolatedRuntimeImage(this.dockerfile) !== "") {
    return "";
  }
  return RuntimeToolchainDir();
};

/**
 * 为沙箱 `docker exec` 命令生成已发布工具链的环境变量参数（`["-e", "AGENTFLOW_TOOLCHAIN=..."]`）。
 * 工具链仅作回退方案，因此本方法不会触发复制，也绝不因工具链缺失而报错；由原生 CLI 准备流程负责创建。
 *
 * @this {dockerSandbox}
 * @returns {string[] | null} `docker exec` 的 `-e` 参数数组；不需要或未就绪时返回 `null`。
 */
dockerSandbox.prototype.toolchainExecEnv = function toolchainExecEnv() {
  if (isolatedRuntimeImage(this.dockerfile) !== "") {
    return null;
  }
  const dir = readyToolchainDir();
  if (dir === "") {
    return null;
  }
  return ["-e", toolchainEnv + "=" + dir];
};

/**
 * 在原生 CLI 准备阶段按需创建工具链并确保平台打包的 `binary` 已复制到位，返回对应的 `docker exec` 环境变量参数。
 *
 * @this {dockerSandbox}
 * @param {string} binary - 待确保可用的 CLI 二进制名。
 * @returns {string[] | null} `docker exec` 的 `-e` 参数数组；无需工具链时返回 `null`。
 * @throws {Error} 准备工具链目录或复制指定 CLI 失败时抛出错误。
 */
dockerSandbox.prototype.toolchainCLIExecEnv = function toolchainCLIExecEnv(binary) {
  const dir = this.sandboxToolchain();
  if (dir === "") {
    return null;
  }
  EnsureToolchainCLI(dir, binary);
  return ["-e", toolchainEnv + "=" + dir];
};

/**
 * 将待直接由 `docker exec` 启动的参数数组包装在加载 `toolchainPathSetup` 后的 `sh -c` 中执行。
 * 适用于未通过登录 Shell 启动的容器命令。
 *
 * @param {string[]} argv - 原始命令及参数数组。
 * @returns {string[]} 包装后的 `sh -c ...` 参数数组。
 */
function withToolchainPath(argv) {
  return ["sh", "-c", toolchainPathSetup + 'exec "$0" "$@"', ...argv];
}

module.exports = {
  toolchainEnv,
  toolchainNodePrefix,
  toolchainPythonDir,
  toolchainCommitFile,
  toolchainPathSetup,
  toolchainLockTimeout,
  toolchainBeforeLock,
  lockToolchain,
  RuntimeToolchainDir,
  toolchainLocation,
  readyToolchainDir,
  toolchainKey,
  copyToolchain,
  EnsureToolchainCLI,
  installToolchainPackage,
  linkToolchainLaunchers,
  toolchainPackage,
  elfInterpreter,
  copyPreserving,
  withToolchainPath,
};
