// config.js —— 对应 Go 文件：internal/preview/config.go
//
// 文件作用与职责边界：
// 定义控制面预览服务策略配置（`Config`）及全部默认与硬上限常量（文件数、压缩/解压体积、保留期、
// 归档超时、会话 TTL），提供从环境变量读取并裁剪合法范围的 `LoadConfig` 与公开地址解析 `SplitPublicURL`。
//
// Go 与 JS 语法差异说明：
// - Go 的 `time.Duration` 统一译为毫秒数；
// - Go 的 `2 << 30` 在 JS 位运算中会按 32 位有符号整数溢出为负数，故使用 `2 * 1024 * 1024 * 1024` 保持 2 GiB 语义；
// - Go 的 `(scheme, host string, ok bool)` 译为三元组 `[scheme, host, ok]`。

"use strict";

const DefaultMaxFiles = 20_000;
const DefaultMaxCompressed = 100 << 20;
const DefaultMaxExpanded = 500 << 20;
const HardMaxFiles = 50_000;
const HardMaxCompressed = 500 << 20;
const HardMaxExpanded = 2 * 1024 * 1024 * 1024;
const DefaultRetention = 30 * 24 * 60 * 60 * 1000;
const MaxRetention = 30 * 24 * 60 * 60 * 1000;
const DefaultFinalizeAfter = 15 * 60 * 1000;
const DefaultSessionTTL = 30 * 60 * 1000;
const DefaultIdleGCInterval = 60 * 1000;

/**
 * 控制面预览服务策略配置（对应 Go `Config` 结构体）。
 */
class Config {
  /**
   * 创建预览策略配置对象，按 Go 零值初始化字段。
   *
   * @param {Partial<Config>} [init={}] 可选初始字段值。
   * @returns {Config} 新的 `Config` 实例。
   */
  constructor(init = {}) {
    this.PublicHost = init.PublicHost ?? "";
    this.PublicScheme = init.PublicScheme ?? "";
    this.PublicURL = init.PublicURL ?? "";
    this.FrameAncestors = init.FrameAncestors ?? "";
    this.MaxFiles = init.MaxFiles ?? 0;
    this.MaxCompressed = init.MaxCompressed ?? 0;
    this.MaxExpanded = init.MaxExpanded ?? 0;
    this.DefaultRetention = init.DefaultRetention ?? 0;
    this.FinalizationTimeout = init.FinalizationTimeout ?? 0;
    this.SessionTTL = init.SessionTTL ?? 0;
  }
}

/**
 * 从环境变量加载预览服务配置，对超限或非法值回退为保守默认值，并按 `PublicURL` 拆分公开协议与主机。
 * 使用场景：控制面启动装配 `preview.Service` 时调用。
 *
 * @returns {Config} 规范化后的预览配置实例。
 */
function LoadConfig() {
  const cfg = new Config({
    PublicScheme: (process.env.AGENTFLOW_PREVIEW_PUBLIC_SCHEME ?? "").trim(),
    PublicURL: (process.env.AGENTFLOW_PREVIEW_PUBLIC_URL ?? "").trim(),
    FrameAncestors: (process.env.AGENTFLOW_PREVIEW_FRAME_ANCESTORS ?? "").trim(),
    MaxFiles: intFromEnv("AGENTFLOW_PREVIEW_MAX_FILES", DefaultMaxFiles),
    MaxCompressed: int64FromEnv("AGENTFLOW_PREVIEW_MAX_COMPRESSED", DefaultMaxCompressed),
    MaxExpanded: int64FromEnv("AGENTFLOW_PREVIEW_MAX_EXPANDED", DefaultMaxExpanded),
    DefaultRetention: durationFromEnv("AGENTFLOW_PREVIEW_TTL", DefaultRetention),
    FinalizationTimeout: durationFromEnv("AGENTFLOW_PREVIEW_FINALIZE_TIMEOUT", DefaultFinalizeAfter),
    SessionTTL: durationFromEnv("AGENTFLOW_PREVIEW_SESSION_TTL", DefaultSessionTTL),
  });
  if (cfg.DefaultRetention <= 0 || cfg.DefaultRetention > MaxRetention) {
    cfg.DefaultRetention = DefaultRetention;
  }
  if (cfg.MaxFiles < 1 || cfg.MaxFiles > HardMaxFiles) {
    cfg.MaxFiles = DefaultMaxFiles;
  }
  if (cfg.MaxCompressed < 1 || cfg.MaxCompressed > HardMaxCompressed) {
    cfg.MaxCompressed = DefaultMaxCompressed;
  }
  if (cfg.MaxExpanded < 1 || cfg.MaxExpanded > HardMaxExpanded) {
    cfg.MaxExpanded = DefaultMaxExpanded;
  }
  if (cfg.PublicScheme === "") {
    cfg.PublicScheme = "https";
  }
  if (cfg.FrameAncestors === "") {
    cfg.FrameAncestors = "'self'";
  }
  const [scheme, host, ok] = SplitPublicURL(cfg.PublicURL);
  if (ok) {
    cfg.PublicScheme = scheme;
    cfg.PublicHost = host;
  }
  return cfg;
}

/**
 * 从环境变量读取正整数配置值，缺失或非法时返回默认值。
 *
 * @param {string} key 环境变量名。
 * @param {number} fallback 默认值。
 * @returns {number} 解析得到的正整数或默认值。
 */
function intFromEnv(key, fallback) {
  return positiveIntFromEnv(key, fallback);
}

/**
 * 从环境变量读取 64 位正整数配置值，缺失或非法时返回默认值。
 *
 * @param {string} key 环境变量名。
 * @param {number} fallback 默认值。
 * @returns {number} 解析得到的正整数或默认值。
 */
function int64FromEnv(key, fallback) {
  return positiveIntFromEnv(key, fallback);
}

/**
 * 读取十进制正整数环境变量；未设置、格式非法、溢出或非正数时返回 `fallback`。
 *
 * @param {string} key 环境变量名。
 * @param {number} fallback 默认值。
 * @returns {number} 正整数值。
 */
function positiveIntFromEnv(key, fallback) {
  const raw = (process.env[key] ?? "").trim();
  if (raw === "" || !/^\d+$/.test(raw)) {
    return fallback;
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n <= 0) {
    return fallback;
  }
  return n;
}

/**
 * 从环境变量读取时长（毫秒）：纯正整数按秒换算，否则解析 Go 风格时长串（如 `30m`、`24h`、`15s`）。
 *
 * @param {string} key 环境变量名。
 * @param {number} fallback 默认毫秒数。
 * @returns {number} 解析后的毫秒数或默认值。
 */
function durationFromEnv(key, fallback) {
  const raw = (process.env[key] ?? "").trim();
  if (raw === "") {
    return fallback;
  }
  if (/^\d+$/.test(raw)) {
    const n = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(n) && n > 0) {
      return n * 1000;
    }
  }
  const parsed = parseGoDuration(raw);
  if (parsed <= 0) {
    return fallback;
  }
  return parsed;
}

/**
 * 解析 Go `time.ParseDuration` 格式的时长字符串为毫秒数。
 *
 * @param {string} raw 时长字符串（如 `"15m"`、`"1h30m"`）。
 * @returns {number} 毫秒数；解析失败返回 `0`。
 */
function parseGoDuration(raw) {
  const unitMs = { ns: 1e-6, us: 1e-3, µs: 1e-3, ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  const tokenRe = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g;
  let total = 0;
  let matchedLen = 0;
  let m;
  while ((m = tokenRe.exec(raw)) !== null) {
    total += Number.parseFloat(m[1]) * unitMs[m[2]];
    matchedLen += m[0].length;
  }
  if (matchedLen !== raw.length || total <= 0) {
    return 0;
  }
  return total;
}

/**
 * 解析可选的预览公开服务地址（如 `https://loopforge.example.com`），忽略路径和查询参数，仅提取协议与主机。
 * 使用场景：`LoadConfig` 及预览公开 URL 构造时调用。
 *
 * @param {string} raw 原始公开地址字符串。
 * @returns {[string, string, boolean]} 三元组 `[scheme, host, ok]`。
 */
function SplitPublicURL(raw) {
  raw = (raw ?? "").trim();
  if (raw === "") {
    return ["", "", false];
  }
  if (!raw.includes("://")) {
    raw = "https://" + raw;
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    return ["", "", false];
  }
  const scheme = u.protocol.replace(/:$/, "");
  if (u.host === "" || (scheme !== "http" && scheme !== "https") || u.username !== "" || u.password !== "") {
    return ["", "", false];
  }
  return [scheme, u.host, true];
}

module.exports = {
  DefaultMaxFiles,
  DefaultMaxCompressed,
  DefaultMaxExpanded,
  HardMaxFiles,
  HardMaxCompressed,
  HardMaxExpanded,
  DefaultRetention,
  MaxRetention,
  DefaultFinalizeAfter,
  DefaultSessionTTL,
  DefaultIdleGCInterval,
  Config,
  LoadConfig,
  SplitPublicURL,
};
