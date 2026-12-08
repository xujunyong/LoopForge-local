"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_cron.go
 * 职责边界：封装助手定时任务所使用的 Cron 时区与表达式解析、下一次触发时间计算，
 * 直接委托给 internal/cronexpr 包实现。
 */

const { Location, Parse, Next } = require("../cronexpr/cron.js");

const assistantCronLocation = Location;

/**
 * 解析助手定时任务的 Cron 表达式。
 * @param {string} expr Cron 表达式字符串。
 * @returns {object} 解析后的 cronexpr.Schedule 对象；解析失败时抛出错误。
 */
function parseAssistantCron(expr) {
  return Parse(expr);
}

/**
 * 计算助手定时任务在指定时间之后的下一次触发时间。
 * @param {string} expr Cron 表达式字符串。
 * @param {Date} after 起始参考时间。
 * @returns {Date} 下一次触发时间；表达式无效时抛出错误。
 */
function nextAssistantCron(expr, after) {
  return Next(expr, after);
}

module.exports = {
  assistantCronLocation,
  parseAssistantCron,
  nextAssistantCron,
};
