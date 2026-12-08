// client.js —— 对应 Go 文件：internal/knowledge/client.go
//
// 文件作用与职责边界：
// 实现团队知识库（lightcloud kb）上游 Streamable HTTP MCP 客户端封装（`Client`）与来源权限范围裁剪工具：
// 持有平台侧上游访问 Token 并按 URL+Token 复用 MCP 会话连接，对外暴露只读工具白名单判定、
// 来源列表/检索/原文读取/文档写回接口以及项目授权范围（`ScopeSources`/`SourceAllowed`）校验。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Mutex`（`clientsMu`）在单线程 JS 中略去；
// - Go 的 `(值, error)` 译为成功返回值、失败 `throw Error`；
// - Go 的 `map[string]any` 译为普通对象 `{}`。

"use strict";

const mcpclient = require("../mcpclient/client.js");

const ToolSearch = "kb_search";
const ToolFetch = "kb_fetch";
const ToolListSources = "kb_list_sources";
const ToolGetSource = "kb_get_source";
const ToolWrite = "kb_write_document";

// ReadOnlyTools 是唯一允许通过代理暴露给 Agent 的上游只读工具清单。
const ReadOnlyTools = [ToolSearch, ToolFetch, ToolListSources, ToolGetSource];

/**
 * 判断指定工具名是否属于允许代理给 Agent 的只读知识库工具。
 *
 * @param {string} name 工具名称。
 * @returns {boolean} 是否为只读工具。
 */
function IsReadOnlyTool(name) {
  return ReadOnlyTools.includes(name);
}

const ErrNotConfigured = new Error("知识库未接入：请在「知识库 → 接入配置」填写地址和 Token 并启用");

/**
 * 知识库来源摘要（对应 Go `Source` 结构体）。
 */
class Source {
  /**
   * 创建知识库来源对象，按 Go 零值初始化字段。
   *
   * @param {Partial<Source>} [init={}] 可选初始字段值。
   * @returns {Source} 新的 `Source` 实例。
   */
  constructor(init = {}) {
    this.ID = init.ID ?? "";
    this.Name = init.Name ?? "";
    this.Status = init.Status ?? "";
    this.IndexStatus = init.IndexStatus ?? "";
    this.DocCount = init.DocCount ?? 0;
  }
}

/**
 * 单条知识库检索命中结果（对应 Go `SearchHit` 结构体）。
 */
class SearchHit {
  /**
   * 创建检索命中条目，按 Go 零值初始化字段。
   *
   * @param {Partial<SearchHit>} [init={}] 可选初始字段值。
   * @returns {SearchHit} 新的 `SearchHit` 实例。
   */
  constructor(init = {}) {
    this.Source = init.Source ?? "";
    this.Commit = init.Commit ?? "";
    this.Path = init.Path ?? "";
    this.Title = init.Title ?? "";
    this.Heading = init.Heading ?? "";
    this.StartLine = init.StartLine ?? 0;
    this.EndLine = init.EndLine ?? 0;
    this.Snippet = init.Snippet ?? "";
    this.Score = init.Score ?? 0;
    this.Citation = init.Citation ?? "";
  }
}

/**
 * 知识库检索响应（对应 Go `SearchResult` 结构体）。
 */
class SearchResult {
  /**
   * 创建检索结果对象，按 Go 零值初始化字段。
   *
   * @param {Partial<SearchResult>} [init={}] 可选初始字段值。
   * @returns {SearchResult} 新的 `SearchResult` 实例。
   */
  constructor(init = {}) {
    this.Query = init.Query ?? "";
    this.Mode = init.Mode ?? "";
    this.Degraded = init.Degraded ?? false;
    this.DegradeReason = init.DegradeReason ?? "";
    this.Results = init.Results ?? [];
  }
}

/**
 * 文档单行内容（对应 Go `Line` 结构体）。
 */
class Line {
  /**
   * 创建文档行对象，按 Go 零值初始化字段。
   *
   * @param {Partial<Line>} [init={}] 可选初始字段值。
   * @returns {Line} 新的 `Line` 实例。
   */
  constructor(init = {}) {
    this.Number = init.Number ?? 0;
    this.Text = init.Text ?? "";
  }
}

/**
 * 知识库原文片段（对应 Go `Document` 结构体）。
 */
class Document {
  /**
   * 创建原文文档对象，按 Go 零值初始化字段。
   *
   * @param {Partial<Document>} [init={}] 可选初始字段值。
   * @returns {Document} 新的 `Document` 实例。
   */
  constructor(init = {}) {
    this.Source = init.Source ?? "";
    this.Commit = init.Commit ?? "";
    this.Path = init.Path ?? "";
    this.StartLine = init.StartLine ?? 0;
    this.EndLine = init.EndLine ?? 0;
    this.LineCount = init.LineCount ?? 0;
    this.Lines = init.Lines ?? [];
    this.Citation = init.Citation ?? "";
  }
}

/**
 * 知识库写回结果（对应 Go `WriteResult` 结构体）。
 */
class WriteResult {
  /**
   * 创建文档写回结果对象，按 Go 零值初始化字段。
   *
   * @param {Partial<WriteResult>} [init={}] 可选初始字段值。
   * @returns {WriteResult} 新的 `WriteResult` 实例。
   */
  constructor(init = {}) {
    this.Source = init.Source ?? "";
    this.Path = init.Path ?? "";
    this.Commit = init.Commit ?? "";
  }
}

const clients = {};

/**
 * 使用平台凭据调用上游知识库 MCP 的客户端（对应 Go `Client` 结构体）。
 */
class Client {
  /**
   * 创建知识库客户端实例。
   *
   * @param {Partial<Client>} [init={}] 可选初始字段值。
   * @returns {Client} 新的 `Client` 实例。
   */
  constructor(init = {}) {
    this.mcp = init.mcp ?? null;
  }

  /**
   * 向上游知识库 MCP 转发一次工具调用并返回原始文本载荷（JSON）。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} tool 工具名称。
   * @param {Record<string, any> | null} args 工具入参对象。
   * @returns {string} 上游返回的文本载荷。
   */
  Call(ctx, tool, args) {
    if (args == null) {
      args = {};
    }
    return this.mcp.CallToolContext(ctx, tool, args);
  }

  /**
   * 列出上游知识库 MCP 暴露的工具清单。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @returns {Array<Object>} 工具定义数组（`mcpclient.Tool[]`）。
   */
  Tools(ctx) {
    return this.mcp.ListToolsContext(ctx);
  }

  /**
   * 查询上游知识库全部来源列表。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @returns {Source[]} 来源列表。
   */
  ListSources(ctx) {
    const out = this.callJSON(ctx, ToolListSources, null);
    if (!out || !Array.isArray(out.sources)) {
      return [];
    }
    return out.sources.map(
      (s) =>
        new Source({
          ID: s.id ?? "",
          Name: s.name ?? "",
          Status: s.status ?? "",
          IndexStatus: s.index_status ?? "",
          DocCount: s.doc_count ?? 0,
        })
    );
  }

  /**
   * 在指定来源范围内执行知识库检索。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} query 检索关键词或问题。
   * @param {string[]} sources 限定的来源 ID 列表（空数组表示不限）。
   * @returns {SearchResult} 检索结果对象。
   */
  Search(ctx, query, sources) {
    const args = { query };
    if (sources && sources.length > 0) {
      args.sources = sources;
    }
    const raw = this.callJSON(ctx, ToolSearch, args);
    const hits = Array.isArray(raw && raw.results)
      ? raw.results.map(
          (h) =>
            new SearchHit({
              Source: h.source ?? "",
              Commit: h.commit ?? "",
              Path: h.path ?? "",
              Title: h.title ?? "",
              Heading: h.heading ?? "",
              StartLine: h.start_line ?? 0,
              EndLine: h.end_line ?? 0,
              Snippet: h.snippet ?? "",
              Score: h.score ?? 0,
              Citation: h.citation ?? "",
            })
        )
      : [];
    return new SearchResult({
      Query: (raw && raw.query) ?? "",
      Mode: (raw && raw.mode) ?? "",
      Degraded: Boolean(raw && raw.degraded),
      DegradeReason: (raw && raw.degrade_reason) ?? "",
      Results: hits,
    });
  }

  /**
   * 按来源、路径及可选起止行号读取知识库原文。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} source 来源 ID。
   * @param {string} docPath 文档路径。
   * @param {number} start 起始行号（大于 0 时生效）。
   * @param {number} end 结束行号（大于 0 时生效）。
   * @returns {Document} 文档原文对象。
   */
  Fetch(ctx, source, docPath, start, end) {
    const args = { source, path: docPath };
    if (start > 0) {
      args.start_line = start;
    }
    if (end > 0) {
      args.end_line = end;
    }
    const raw = this.callJSON(ctx, ToolFetch, args);
    return new Document({
      Source: (raw && raw.source) ?? "",
      Commit: (raw && raw.commit) ?? "",
      Path: (raw && raw.path) ?? "",
      StartLine: (raw && raw.start_line) ?? 0,
      EndLine: (raw && raw.end_line) ?? 0,
      LineCount: (raw && raw.line_count) ?? 0,
      Lines: Array.isArray(raw && raw.lines)
        ? raw.lines.map((l) => new Line({ Number: l.number ?? 0, Text: l.text ?? "" }))
        : [],
      Citation: (raw && raw.citation) ?? "",
    });
  }

  /**
   * 将审核通过的文档写回上游知识库。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} source 目标来源 ID。
   * @param {string} docPath 目标相对路径。
   * @param {string} content Markdown 正文内容。
   * @returns {WriteResult} 写回结果（含提交号）。
   */
  WriteDocument(ctx, source, docPath, content) {
    const raw = this.callJSON(ctx, ToolWrite, { source, path: docPath, content });
    return new WriteResult({
      Source: (raw && raw.source) ?? "",
      Path: (raw && raw.path) ?? "",
      Commit: (raw && raw.commit) ?? "",
    });
  }

  /**
   * 调用工具并将返回的 JSON 文本反序列化为对象；解析失败时抛出带截断原文的错误。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} tool 工具名称。
   * @param {Record<string, any> | null} args 工具参数。
   * @returns {any} 解析后的 JSON 值。
   */
  callJSON(ctx, tool, args) {
    const text = this.Call(ctx, tool, args);
    try {
      return JSON.parse(text);
    } catch (_err) {
      throw new Error(`知识库 ${tool} 返回无法解析：${clip(text, 200)}`);
    }
  }
}

/**
 * 根据已保存的知识库配置返回客户端实例；按 URL+Token 缓存底层 MCP 客户端避免重复握手。
 *
 * @param {Object} settings 知识库配置（`domain.KnowledgeSettings`）。
 * @returns {Client} 知识库客户端实例。
 */
function NewClient(settings) {
  const url = (settings.URL ?? "").trim();
  const token = (settings.Token ?? "").trim();
  if (url === "" || token === "") {
    throw ErrNotConfigured;
  }
  const key = url + "\x00" + token;
  let c = clients[key];
  if (!c) {
    c = mcpclient.New(url, { Authorization: "Bearer " + token }).WithTimeout(30 * 1000);
    clients[key] = c;
  }
  return new Client({ mcp: c });
}

/**
 * 将调用方请求的来源列表与项目授权列表求交集：
 * 授权列表为空表示不限制；请求为空时自动展开为授权列表；请求中包含越权来源时抛出错误。
 *
 * @param {string[]} allowed 项目授权的来源 ID 列表。
 * @param {string[]} requested 调用方请求的来源 ID 列表。
 * @returns {string[]} 最终生效的来源 ID 列表。
 */
function ScopeSources(allowed, requested) {
  requested = cleanList(requested);
  allowed = cleanList(allowed);
  if (allowed.length === 0) {
    return requested;
  }
  if (requested.length === 0) {
    return allowed;
  }
  for (const s of requested) {
    if (!SourceAllowed(allowed, s)) {
      throw new Error(`知识库来源 ${JSON.stringify(s)} 不在当前项目的授权范围`);
    }
  }
  return requested;
}

/**
 * 判断单个来源 ID 是否在项目授权范围内（授权列表为空时一律允许）。
 *
 * @param {string[]} allowed 项目授权来源列表。
 * @param {string} source 待检查的来源 ID。
 * @returns {boolean} 是否允许访问。
 */
function SourceAllowed(allowed, source) {
  allowed = cleanList(allowed);
  if (allowed.length === 0) {
    return true;
  }
  return allowed.includes((source ?? "").trim());
}

/**
 * 去除字符串列表中的首尾空白、空项与重复项。
 *
 * @param {string[] | null} input 原始字符串数组。
 * @returns {string[]} 清洗去重后的数组。
 */
function cleanList(input) {
  const out = [];
  const seen = {};
  for (const raw of input ?? []) {
    const v = (raw ?? "").trim();
    if (v === "" || seen[v]) {
      continue;
    }
    seen[v] = true;
    out.push(v);
  }
  return out;
}

/**
 * 按 Unicode 字符数截断字符串，超出部分以省略号 `…` 结尾。
 *
 * @param {string} s 原始文本。
 * @param {number} n 最大字符数。
 * @returns {string} 截断后的文本。
 */
function clip(s, n) {
  const chars = Array.from((s ?? "").trim());
  if (chars.length <= n) {
    return chars.join("");
  }
  return chars.slice(0, n).join("") + "…";
}

module.exports = {
  ToolSearch,
  ToolFetch,
  ToolListSources,
  ToolGetSource,
  ToolWrite,
  ReadOnlyTools,
  IsReadOnlyTool,
  ErrNotConfigured,
  Source,
  SearchHit,
  SearchResult,
  Line,
  Document,
  WriteResult,
  Client,
  NewClient,
  ScopeSources,
  SourceAllowed,
};
