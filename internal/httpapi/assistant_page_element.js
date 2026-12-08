"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_page_element.go
 * 职责边界：校验并截断用户在原生预览侧栏中点选的页面元素引用（type="element"），
 * 构造规范化引用对象及注入模型提示词的元素上下文描述文本。
 */

const { AssistantReference, AssistantPageElement } = require("../domain/assistant.js");

const pageElementReference = "element";
const pageElementIDPattern = /^[A-Za-z0-9_.-]{1,64}$/;
const pageElementStyleLimit = 32;

/**
 * 校验并规范化页面元素引用，按字段上限截断文本与计算样式表，返回规范化引用与上下文提示文本。
 * @param {object} ref 用户提交的引用对象（domain.AssistantReference）。
 * @returns {[AssistantReference, string]} [规范化引用对象, 上下文说明文本]；引用无效时抛出错误。
 */
function pageElementContext(ref) {
  const { truncateRunes } = require("./assistant.js");
  if (!ref || !pageElementIDPattern.test(ref.ID || "") || !ref.Element) {
    throw new Error("页面元素引用无效");
  }
  const input = ref.Element;
  const e = new AssistantPageElement({
    URL: truncateRunes((input.URL || "").trim(), 2000),
    Title: truncateRunes(input.Title || "", 200),
    Selector: truncateRunes(input.Selector || "", 1000),
    Tag: truncateRunes(input.Tag || "", 40),
    Text: truncateRunes(input.Text || "", 500),
    HTML: truncateRunes(input.HTML || "", 4000),
    Rect: input.Rect,
    Viewport: input.Viewport,
    Component: truncateRunes(input.Component || "", 200),
    Framework: truncateRunes(input.Framework || "", 40),
    Source: truncateRunes(input.Source || "", 500),
  });
  if (input.Styles && Object.keys(input.Styles).length > 0) {
    const keys = Object.keys(input.Styles).sort();
    e.Styles = {};
    let count = 0;
    for (const k of keys) {
      if (count === pageElementStyleLimit) {
        break;
      }
      e.Styles[truncateRunes(k, 60)] = truncateRunes(input.Styles[k], 200);
      count++;
    }
  }
  let name = truncateRunes(ref.Name || "", 80).trim();
  if (name === "") {
    name = e.Tag;
  }
  const canonical = new AssistantReference({
    Type: pageElementReference,
    ID: ref.ID,
    Name: name,
    Element: e,
  });
  const raw = JSON.stringify(e);
  const text =
    `用户在对话侧栏的原生预览里选中的页面元素「${name}」，说明这一轮要改的位置。` +
    `有 source/component 时先按它找代码；需要核对时用 workbench_browser 打开 url 并按 selector 查看。元素信息：${raw}`;
  return [canonical, text];
}

module.exports = {
  pageElementReference,
  pageElementIDPattern,
  pageElementStyleLimit,
  pageElementContext,
};
