// detect.js —— 对应 Go 文件：internal/runner/detect.go
//
// 文件作用与职责边界：
// 负责在 Runner 宿主机上扫描与探测可用的 Agent CLI 运行时及其版本号（包括内置 mock 与 terminal 能力、
// 受管 CLI 清单与显式覆盖路径），并提供按供应商解析二进制路径及构造非交互命令行参数的能力。
//
// Go 与 JS 语法差异说明：
// - Go 的 `exec.LookPath` 译为遍历 `PATH` 环境变量并检查可执行权限位；
// - Go 的 `exec.CommandContext` 译为 `child_process.spawnSync` 并附加超时控制；
// - Go 的 `(string, bool)` 双返回值译为 `[string, boolean]` 二元组；
// - Go 的 `([]string, error)` 译为成功返回字符串数组、失败 `throw Error`；
// - Go 的 `map[string]bool` / `map[string]string` 译为普通对象 `{}`。

"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  RunnerRuntime,
  RuntimeCapabilityManagedUpdate,
  RuntimeCapabilityNativeUpdate,
  RuntimeStatusDisabled,
  RuntimeStatusOnline,
} = require("../domain/runner.js");
const {
  AutoUpdateEnvironment,
  EnabledProviders,
} = require("../managedcli/providers.js");

/**
 * 供应商规格描述（对应 Go `providerSpec` 结构体）。
 * 将平台执行器类型映射到本地需探测的 CLI 可执行文件、自更新子命令及版本探测前置参数。
 */
class providerSpec {
  /**
   * 构造 `providerSpec` 实例，按 Go 零值初始化各字段。
   * 使用场景：声明默认供应商列表或由 `extraBinaries` 动态生成探测规格时调用。
   *
   * @param {Partial<providerSpec>} [init={}] 可选初始字段值。
   * @returns {providerSpec} 新的 `providerSpec` 实例。
   */
  constructor(init = {}) {
    this.Kind = init.Kind ?? "";
    this.Binary = init.Binary ?? "";
    this.Update = init.Update ?? "";
    this.VersionFlags = init.VersionFlags ?? [];
  }
}

// defaultProviders 列出 Runner 以非交互模式驱动的默认 Agent CLI 列表。
const defaultProviders = [
  new providerSpec({ Kind: "claude-code", Binary: "claude", Update: "update" }),
  new providerSpec({ Kind: "codex", Binary: "codex", Update: "update" }),
  new providerSpec({ Kind: "codebuddy", Binary: "codebuddy", Update: "update" }),
  new providerSpec({ Kind: "opencode", Binary: "opencode", Update: "upgrade" }),
  new providerSpec({ Kind: "cursor", Binary: "cursor-agent", Update: "update" }),
  new providerSpec({ Kind: "agy", Binary: "agy", Update: "update" }),
  new providerSpec({ Kind: "kimi", Binary: "kimi" }),
  new providerSpec({ Kind: "pi", Binary: "pi" }),
  new providerSpec({ Kind: "dsh", Binary: "dsh" }),
  new providerSpec({
    Kind: "zcode",
    Binary: "zcode",
    VersionFlags: ["--output-format", "stream-json", "--mode", "yolo"],
  }),
];

// terminalProviderKind 表示内置远程终端能力，用于在本机执行验证门禁及沙箱侧命令。
const terminalProviderKind = "terminal";

// mockProviderKind 表示进程内模拟供应商，用于无真实 Agent CLI 时的端到端链路测试。
const mockProviderKind = "mock";

/**
 * 返回用户本地常见的额外 CLI 搜索目录（覆盖 launchd/systemd 精简 PATH 中常缺失的目录）。
 * 使用场景：`lookupCLI` 与原生 CLI 更新环境构造时补充搜索路径。
 *
 * @returns {string[] | null} 搜索目录路径数组；无法获取用户主目录时返回 `null`。
 */
function extraSearchPaths() {
  let home = "";
  try {
    home = os.homedir();
  } catch {
    return null;
  }
  if ((home ?? "").trim() === "") {
    return null;
  }
  const paths = [
    path.join(home, ".local", "bin"),
    path.join(home, "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  try {
    const nvmNodeDir = path.join(home, ".nvm", "versions", "node");
    const entries = fs.readdirSync(nvmNodeDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        paths.push(path.join(nvmNodeDir, entry.name, "bin"));
      }
    }
  } catch {
    // 忽略不存在的 nvm 目录
  }
  return paths;
}

/**
 * 按名称解析 CLI 可执行文件绝对路径：先检索 `PATH`，未命中时再扫描 `extraSearchPaths()`。
 * 使用场景：运行时探测及对话/任务进程启动前定位 CLI 二进制文件。
 *
 * @param {string} binary 目标可执行文件名或路径。
 * @returns {[string, boolean]} 二元组 `[找到的路径, 是否找到]`；未找到时返回 `["", false]`。
 */
function lookupCLI(binary) {
  if ((binary ?? "").trim() !== "") {
    if (binary.includes("/") || binary.includes(path.sep)) {
      try {
        const info = fs.statSync(binary);
        if (!info.isDirectory() && (info.mode & 0o111) !== 0) {
          return [binary, true];
        }
      } catch {
        // 忽略无效路径
      }
    } else {
      for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
        if (!dir) {
          continue;
        }
        const candidate = path.join(dir, binary);
        try {
          const info = fs.statSync(candidate);
          if (!info.isDirectory() && (info.mode & 0o111) !== 0) {
            return [candidate, true];
          }
        } catch {
          // 忽略不可访问条目
        }
      }
    }
  }
  for (const dir of extraSearchPaths() ?? []) {
    const candidate = path.join(dir, binary);
    try {
      const info = fs.statSync(candidate);
      if (!info.isDirectory() && (info.mode & 0o111) !== 0) {
        return [candidate, true];
      }
    } catch {
      // 忽略不存在或无权限条目
    }
  }
  return ["", false];
}

/**
 * 扫描宿主机上已安装的已知 Agent CLI 并探测版本号，返回可上报的运行时列表。
 * 使用场景：非受管模式下 Daemon 刷新本机可用运行时列表时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {Object.<string, string> | null} extraBinaries 按供应商覆盖的自定义二进制名映射。
 * @returns {RunnerRuntime[]} 探测到的可用运行时数组（始终包含内置 `mock` 与 `terminal`）。
 */
function DetectRuntimes(ctx, extraBinaries) {
  return detectRuntimes(ctx, extraBinaries, null);
}

/**
 * 结合默认规格、自定义二进制覆盖与可选受管 CLI 清单，执行完整的运行时探测逻辑。
 * 使用场景：`DetectRuntimes` 与受管 CLI 探测路径的共享核心实现。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {Object.<string, string> | null} extraBinaries 按供应商覆盖的自定义二进制名映射。
 * @param {Object | null} inventory 受管 CLI 清单对象（`managedcli.Inventory`），为空时表示非受管模式。
 * @returns {RunnerRuntime[]} 探测到的运行时对象数组。
 */
function detectRuntimes(ctx, extraBinaries, inventory) {
  const specs = runtimeProviderSpecs(extraBinaries);
  let enabledProviders = [];
  if (inventory != null) {
    try {
      enabledProviders = EnabledProviders();
    } catch (err) {
      console.log(`managed CLI updates disabled: ${err.message}`);
    }
  }
  const out = [...builtinRuntimes()];
  for (const spec of specs) {
    let binary = "";
    let managed = false;
    if (inventory != null && typeof inventory.BinaryFor === "function") {
      [binary, managed] = inventory.BinaryFor(spec.Kind);
    }
    if (!managed) {
      binary = spec.Binary;
    }
    const explicit = extraBinaries ? (extraBinaries[spec.Kind] ?? "").trim() : "";
    if (explicit !== "") {
      binary = explicit;
      managed = false;
    }
    const [binPath, ok] = lookupCLI(binary);
    if (!ok) {
      continue;
    }
    let env = null;
    if (managed) {
      env = AutoUpdateEnvironment(spec.Kind);
    }
    const version = probeVersion(ctx, binPath, spec.VersionFlags, env);
    if (version === "" && (spec.VersionFlags ?? []).length > 0) {
      continue;
    }
    const capabilities = ["non_interactive"];
    if (managed && enabledProviders.includes(spec.Kind)) {
      capabilities.push(RuntimeCapabilityManagedUpdate);
    } else if (!managed && spec.Update !== "") {
      capabilities.push(RuntimeCapabilityNativeUpdate);
    }
    out.push(
      new RunnerRuntime({
        Provider: spec.Kind,
        BinaryPath: binPath,
        Version: version,
        Capabilities: capabilities,
        Status: RuntimeStatusOnline,
      }),
    );
  }
  return out;
}

/**
 * 构造待探测的供应商规格列表：先按声明顺序加入 `defaultProviders`，再按字典序追加仅在 `extraBinaries` 中出现的供应商。
 * 使用场景：`detectRuntimes` 遍历宿主机 CLI 前生成去重规格列表。
 *
 * @param {Object.<string, string> | null} extraBinaries 额外配置的供应商到二进制名映射。
 * @returns {providerSpec[]} 有序且去重的供应商规格数组。
 */
function runtimeProviderSpecs(extraBinaries) {
  const specs = [];
  const seen = {};
  for (const spec of defaultProviders) {
    specs.push(spec);
    seen[spec.Kind] = true;
  }
  const kinds = extraBinaries ? Object.keys(extraBinaries).sort() : [];
  for (const kind of kinds) {
    if (!seen[kind]) {
      specs.push(new providerSpec({ Kind: kind, Binary: extraBinaries[kind] }));
      seen[kind] = true;
    }
  }
  return specs;
}

/**
 * 返回所有 Runner 无条件上报的进程内内置运行时（`mock` 与 `terminal`）。
 * 使用场景：`detectRuntimes` 组装上报列表的基础项。
 *
 * @returns {RunnerRuntime[]} 内置运行时对象数组。
 */
function builtinRuntimes() {
  return [
    new RunnerRuntime({
      Provider: mockProviderKind,
      BinaryPath: "(builtin)",
      Capabilities: ["non_interactive"],
      Status: RuntimeStatusOnline,
    }),
    new RunnerRuntime({
      Provider: terminalProviderKind,
      BinaryPath: "(builtin)",
      Capabilities: ["terminal"],
      Status: RuntimeStatusOnline,
    }),
  ];
}

/**
 * 以 5 秒超时执行 `<path> [...flags] --version` 并截取首行（最多 128 字符）作为版本字符串。
 * 使用场景：`detectRuntimes` 校验并读取已安装 CLI 的版本号。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} binPath CLI 可执行文件路径。
 * @param {string[] | null} flags 附加在 `--version` 之前的探测参数。
 * @param {...(Object.<string, string> | null)} environments 可选追加环境变量映射（仅取首个非空映射）。
 * @returns {string} 探测到的版本号首行；超时或执行失败时返回空字符串 `""`。
 */
function probeVersion(ctx, binPath, flags, ...environments) {
  if (ctx && ctx.aborted) {
    return "";
  }
  const argv = [...(flags ?? []), "--version"];
  let env;
  if (environments.length > 0 && environments[0] && Object.keys(environments[0]).length > 0) {
    env = { ...process.env, ...environments[0] };
  }
  const res = spawnSync(binPath, argv, {
    env,
    timeout: 5 * 1000,
    encoding: "utf8",
  });
  if (res.error || res.status !== 0) {
    return "";
  }
  let line = (res.stdout ?? "").trim();
  const idx = line.indexOf("\n");
  if (idx >= 0) {
    line = line.slice(0, idx).trim();
  }
  if (line.length > 128) {
    line = line.slice(0, 128);
  }
  return line;
}

/**
 * 从当前运行时清单中按供应商名称（忽略大小写）查找处于非禁用状态的二进制路径。
 * 使用场景：任务执行或对话进程解析供应商对应的本地 CLI 路径时调用。
 *
 * @param {RunnerRuntime[]} runtimes 当前运行时列表。
 * @param {string} provider 目标供应商名称。
 * @returns {[string, boolean]} 二元组 `[二进制路径, 是否找到]`；未找到时返回 `["", false]`。
 */
function providerBinaryPath(runtimes, provider) {
  const target = (provider ?? "").toLowerCase();
  for (const rt of runtimes ?? []) {
    if ((rt.Provider ?? "").toLowerCase() === target && rt.Status !== RuntimeStatusDisabled) {
      return [rt.BinaryPath, true];
    }
  }
  return ["", false];
}

/**
 * 构造非交互模式调用指定 Agent CLI 的完整参数数组，并将 `prompt` 置于末尾位置参数。
 * 使用场景：旧版直接按 `provider` 执行非工作流任务时组装子进程命令行。
 *
 * @param {string} provider 供应商名称（支持 `claude-code`、`codex`、`codebuddy`）。
 * @param {string} binary CLI 可执行文件路径。
 * @param {string} prompt 任务提示词文本。
 * @param {string[] | null} extraArgs 附加命令行参数列表。
 * @returns {string[]} 完整命令行 `argv` 数组；不支持该供应商时抛出错误。
 */
function providerArgv(provider, binary, prompt, extraArgs) {
  const args = [...(extraArgs ?? [])];
  switch ((provider ?? "").trim()) {
    case "claude-code":
      return [binary, ...args, "-p", "--output-format", "text", prompt];
    case "codex":
      return [binary, ...args, "exec", "--skip-git-repo-check", prompt];
    case "codebuddy":
      return [
        binary,
        ...args,
        "-y",
        "--permission-mode",
        "bypassPermissions",
        "--setting-sources",
        "user",
        "--",
        prompt,
      ];
    default:
      throw new Error(`provider ${JSON.stringify(provider)} is not supported by this runner (${process.platform}/${process.arch})`);
  }
}

module.exports = {
  DetectRuntimes,
  providerSpec,
  defaultProviders,
  terminalProviderKind,
  mockProviderKind,
  extraSearchPaths,
  lookupCLI,
  detectRuntimes,
  runtimeProviderSpecs,
  builtinRuntimes,
  probeVersion,
  providerBinaryPath,
  providerArgv,
};
