// rules.js —— 对应 Go 文件：internal/knowledge/rules.go
//
// 文件作用与职责边界：
// 定义知识库内置使用规范（`UsageRule`）、只读代理 MCP 服务器定义（`MCPServerDefinition`）与代理路径常量，
// 并提供 `knowledge.md` 沉淀文档的 Front Matter 解析（`ParseDistilled`）与写入路径规范化（`NormalizeDocPath`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(string, bool)` 译为返回 `[value, boolean]` 元组；
// - Go 正则 `\p{L}\p{N}` 在 JS 中通过 `/u` 标志支持 Unicode 属性转义。

"use strict";

const path = require("node:path");

const { RuleDefinition, MCPServerDefinition: DomainMCPServerDefinition } = require("../domain/assets.js");
const { KnowledgeMCPServerID, KnowledgeUsageRuleID } = require("../domain/knowledge.js");

const usageRuleContent =
  `# 知识库使用规范

本角色已接入团队知识库（MCP：` +
  KnowledgeMCPServerID +
  `，只读）。

## 先查再做
- 动手前先用 kb_search 检索与任务相关的已有知识：排障手册、业务规范、历史方案、接口约定。
- 命中后用 kb_fetch 按 source + path + 行号读取原文，不要只凭摘要下结论。
- kb_list_sources 可查看当前项目可用的知识库来源；检索默认覆盖全部已授权来源。
- 结果 degraded=true 表示语义检索降级为词法检索，可换关键词或更短的词再搜一次。

## 引用出处
- 采用知识库内容时，在产物中附上结果里的 citation（形如 source@commit:path#L10-L20）。
- 知识库没有覆盖的内容要明确说明"知识库未收录"，不要编造出处。

## 沉淀新知识
- 知识库对你只读，不要尝试写入。
- 本次任务中沉淀出的可复用知识（踩坑、排障步骤、团队约定），写到工作区根目录的 knowledge.md，
  平台会在人工审核后写回知识库。格式：

` +
  "```markdown" +
  `
---
title: 一句话标题
source: 建议写入的知识库来源 id（可选）
path: 建议路径，例如 guides/xxx.md（可选）
---
正文（Markdown）
` +
  "```" +
  `
`;

/**
 * 返回随知识库 MCP 一并注入给角色的内置使用规范定义。
 *
 * @returns {RuleDefinition} 内置知识库使用规范对象。
 */
function UsageRule() {
  return new RuleDefinition({
    ID: KnowledgeUsageRuleID,
    Name: "知识库使用规范",
    Description: "先检索团队知识库再动手，引用附出处，新知识写入 knowledge.md 待审核沉淀",
    Content: usageRuleContent,
    Priority: 50,
  });
}

// ProxyPath 位于 /runners 机器平面下，网关仅对该前缀豁免交互式登录，远程执行机无需浏览器会话即可访问。
const ProxyPath = "/runners/knowledge/mcp";

/**
 * 构造单次角色调用使用的只读知识库代理 MCP 服务器定义（携带项目级代理令牌，不暴露上游凭据）。
 *
 * @param {string} baseURL 平台对外访问基地址。
 * @param {string} proxyToken 项目级签名代理令牌。
 * @returns {DomainMCPServerDefinition} MCP 服务器定义对象。
 */
function MCPServerDefinition(baseURL, proxyToken) {
  return new DomainMCPServerDefinition({
    ID: KnowledgeMCPServerID,
    Name: "团队知识库",
    Scope: "project",
    Description: "团队知识库只读检索：kb_search / kb_fetch / kb_list_sources / kb_get_source",
    Transport: "http",
    URL: (baseURL ?? "").replace(/\/+$/, "") + ProxyPath,
    Headers: { Authorization: "Bearer " + proxyToken },
    TimeoutSec: 60,
  });
}

/**
 * 解析后的 `knowledge.md` 沉淀文档结构（对应 Go `Distilled` 结构体）。
 */
class Distilled {
  /**
   * 创建沉淀文档解析结果，按 Go 零值初始化字段。
   *
   * @param {Partial<Distilled>} [init={}] 可选初始字段值。
   * @returns {Distilled} 新的 `Distilled` 实例。
   */
  constructor(init = {}) {
    this.Title = init.Title ?? "";
    this.Source = init.Source ?? "";
    this.Path = init.Path ?? "";
    this.Body = init.Body ?? "";
  }
}

const frontMatterLine = /^([A-Za-z_]+)\s*:\s*(.*)$/;

/**
 * 解析可选的类 YAML Front Matter（`title`/`source`/`path`）；若未提供标题，则回退提取正文首个 Markdown 标题。
 *
 * @param {string} content 原始 Markdown 文本。
 * @returns {Distilled} 解析后的沉淀文档对象。
 */
function ParseDistilled(content) {
  const text = (content ?? "").replaceAll("\r\n", "\n");
  const out = new Distilled({ Body: text });
  const [header, body, ok] = splitDistilledFrontMatter(text);
  if (ok) {
    out.Body = body;
    applyDistilledHeader(out, header);
  }
  if (out.Title === "") {
    out.Title = firstMarkdownHeading(out.Body);
  }
  return out;
}

/**
 * 分离开头的 `---` Front Matter 区块与正文；未闭合时返回 `ok=false`。
 *
 * @param {string} text 已规范换行的 Markdown 文本。
 * @returns {[string, string, boolean]} `[header, body, ok]` 元组。
 */
function splitDistilledFrontMatter(text) {
  if (!text.startsWith("---\n")) {
    return ["", text, false];
  }
  const end = text.slice(4).indexOf("\n---");
  if (end < 0) {
    return ["", text, false];
  }
  const rest = text.slice(4 + end + 4);
  const body = (rest.startsWith("\n") ? rest.slice(1) : rest).replace(/^\n+/, "");
  return [text.slice(4, 4 + end), body, true];
}

/**
 * 将 Front Matter 中识别出的 `title`/`source`/`path` 键写入 `out`，其余行忽略。
 *
 * @param {Distilled} out 待填充的结果对象。
 * @param {string} header Front Matter 文本。
 * @returns {void} 无返回值。
 */
function applyDistilledHeader(out, header) {
  for (const line of header.split("\n")) {
    const m = frontMatterLine.exec(line.trim());
    if (!m) {
      continue;
    }
    const value = m[2].trim().replace(/^["']+|["']+$/g, "");
    switch (m[1].toLowerCase()) {
      case "title":
        out.Title = value;
        break;
      case "source":
        out.Source = value;
        break;
      case "path":
        out.Path = value;
        break;
    }
  }
}

/**
 * 提取正文中第一个 `#` 开头的 Markdown 标题文本；无标题时返回空字符串。
 *
 * @param {string} body 正文文本。
 * @returns {string} 标题文本或空字符串。
 */
function firstMarkdownHeading(body) {
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("#")) {
      return line.replace(/^#+/, "").trim();
    }
  }
  return "";
}

const unsafePathChars = /[^\p{L}\p{N}._/-]+/gu;

/**
 * 规范化上游写入文档路径，确保其为仓库内安全的 `.md` 相对路径。
 *
 * @param {string} p 原始文档路径。
 * @returns {[string, boolean]} `[normalizedPath, ok]` 元组。
 */
function NormalizeDocPath(p) {
  p = (p ?? "").replaceAll("\\", "/").trim();
  p = p.replace(unsafePathChars, "-");
  p = path.posix.normalize("/" + p).replace(/^\/+/, "");
  if (p === "" || p === "." || p.startsWith("../") || !p.toLowerCase().endsWith(".md")) {
    return ["", false];
  }
  return [p, true];
}

module.exports = {
  UsageRule,
  MCPServerDefinition,
  ProxyPath,
  Distilled,
  ParseDistilled,
  NormalizeDocPath,
};
