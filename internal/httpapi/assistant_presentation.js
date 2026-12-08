"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_presentation.go
 * 职责边界：检测用户请求中显式要求的幻灯片/PPT 页数（支持阿拉伯数字与中文数字，排除“第 N 页”）
 * 与助手输出中 slides/ppt 代码块实际页数是否不匹配。
 */

const assistantRequestedPages = /([0-9]{1,2}|[一二两三四五六七八九十]{1,3})\s*页/g;
const assistantSlidesFence = /```(?:slides|ppt)\b[^\n]*\n([\s\S]*?)```/g;
const assistantSlideBreak = /^\s*---\s*$/m;

/**
 * 比较用户请求的页数与助手回复中幻灯片代码块的实际页数；一致或未指定页数时返回 [0, 0]。
 * @param {string} message 助手回复正文。
 * @param {string} request 用户请求正文。
 * @returns {[number, number]} [期望页数, 实际页数]；无不匹配时返回 [0, 0]。
 */
function assistantPresentationPageMismatch(message, request) {
  const reqText = String(request || "");
  let count = "";
  let match;
  assistantRequestedPages.lastIndex = 0;
  while ((match = assistantRequestedPages.exec(reqText)) !== null) {
    // 编辑“第 2 页”并非要求总页数为 2 页。
    if (reqText.slice(0, match.index).trim().endsWith("第")) {
      continue;
    }
    count = match[1];
  }
  if (count === "") {
    return [0, 0];
  }
  let want = parseInt(count, 10);
  if (Number.isNaN(want) || want === 0) {
    want = 0;
    const digits = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    let current = 0;
    for (const ch of count) {
      if (ch === "十") {
        if (current === 0) {
          current = 1;
        }
        want += current * 10;
        current = 0;
      } else {
        current = digits[ch] || 0;
      }
    }
    want += current;
  }
  if (want < 1 || want > 50) {
    return [0, 0];
  }
  const msgText = String(message || "");
  let block;
  assistantSlidesFence.lastIndex = 0;
  while ((block = assistantSlidesFence.exec(msgText)) !== null) {
    let got = 0;
    for (const page of block[1].split(assistantSlideBreak)) {
      if (page.trim() !== "") {
        got++;
      }
    }
    if (got !== want) {
      return [want, got];
    }
  }
  return [0, 0];
}

module.exports = {
  assistantRequestedPages,
  assistantSlidesFence,
  assistantSlideBreak,
  assistantPresentationPageMismatch,
};
