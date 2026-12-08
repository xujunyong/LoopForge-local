"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_time.go
 * 职责边界：将平台工具返回的 RFC 3339 UTC 时间戳转换为北京时间（+08:00，保留小数秒），
 * 生成注入模型提示词的当前北京时间说明，并为模型预处理工具结果文本。
 */

const { fitAssistantToolResult } = require("./assistant_tool_result.js");

const assistantClock = "Asia/Shanghai";
let assistantNow = () => new Date();
const utcTimestampPattern = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z\b/g;
const assistantWeekdays = ["日", "一", "二", "三", "四", "五", "六"];

/**
 * 将文本中的 RFC 3339 UTC 时间戳改写为等价的东八区 `+08:00` 时间戳（保留纳秒/毫秒小数位）。
 * @param {string} text 原始文本。
 * @returns {string} 换算时区后的文本。
 */
function beijingTimestamps(text) {
  return String(text || "").replace(utcTimestampPattern, (raw) => {
    const dotIdx = raw.indexOf(".");
    const frac = dotIdx >= 0 ? raw.slice(dotIdx, raw.length - 1) : "";
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) {
      return raw;
    }
    const cn = new Date(d.getTime() + 8 * 60 * 60 * 1000);
    const yyyy = cn.getUTCFullYear();
    const mm = String(cn.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(cn.getUTCDate()).padStart(2, "0");
    const hh = String(cn.getUTCHours()).padStart(2, "0");
    const mi = String(cn.getUTCMinutes()).padStart(2, "0");
    const ss = String(cn.getUTCSeconds()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}${frac}+08:00`;
  });
}

/**
 * 为模型预处理平台工具结果：产物正文（runs_artifact_get）原样透传，其余换算北京时间并裁剪超长列表。
 * @param {string} tool 平台工具名。
 * @param {string} text 原始结果文本。
 * @returns {string} 适合模型消费的结果文本。
 */
function assistantPlatformResultForModel(tool, text) {
  if (tool === "runs_artifact_get") {
    return text;
  }
  return fitAssistantToolResult(tool, beijingTimestamps(text));
}

/**
 * 生成包含当前北京时间与星期几的系统提示片段，引导模型统一按 UTC+8 表述时间。
 * @returns {string} 时间提示文本。
 */
function assistantClockNote() {
  const now = assistantNow();
  const cn = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const yyyy = cn.getUTCFullYear();
  const mm = String(cn.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(cn.getUTCDate()).padStart(2, "0");
  const hh = String(cn.getUTCHours()).padStart(2, "0");
  const mi = String(cn.getUTCMinutes()).padStart(2, "0");
  const weekday = assistantWeekdays[cn.getUTCDay()];
  return `\n当前北京时间：${yyyy}-${mm}-${dd} ${hh}:${mi}（星期${weekday}）。回复里的时间一律用北京时间（UTC+8）表述，不要写 UTC；平台工具结果里的时间戳已换算为 +08:00，直接照读即可。`;
}

module.exports = {
  assistantClock,
  assistantNow,
  utcTimestampPattern,
  beijingTimestamps,
  assistantPlatformResultForModel,
  assistantWeekdays,
  assistantClockNote,
};
