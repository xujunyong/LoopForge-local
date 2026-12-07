// catalog.js —— 对应 Go 文件：internal/tracker/catalog.go
//
// 文件作用与职责边界：
// 负责将 TAPD 与工蜂同步/交付所需的 HTTP MCP 服务配置（`mcpBinding`）从全局目录或项目级资产中解析绑定，
// 涵盖按项目 Owner/成员权限筛选、同主机认证头复用与环境变量兜底令牌装配。
//
// Go 与 JS 语法差异说明：
// - Go 的 `mcpBinding` 结构体译为带 `constructor(init = {})` 的类；
// - Go 的 `(mcpBinding, error)` 译为成功返回绑定对象、失败 `throw Error`；
// - Go 的 `map[string]string` 译为普通对象 `{}`，浅拷贝使用 `{ ...hdrs }`。

"use strict";

const { MCPServerDefinition } = require("../domain/assets.js");
const { ResolveMCPHeaders } = require("../runtime/materialize.js");

/**
 * 解析后的 TAPD/工蜂 HTTP MCP 服务连接配置（对应 Go `mcpBinding` 结构体）。
 */
class mcpBinding {
  /**
   * 创建 MCP 绑定对象，按 Go 零值初始化字段。
   *
   * @param {Partial<mcpBinding>} [init={}] 可选初始字段值。
   * @returns {mcpBinding} 新的 `mcpBinding` 实例。
   */
  constructor(init = {}) {
    this.URL = init.URL ?? "";
    this.Headers = init.Headers ?? {};
    this.Source = init.Source ?? "";
  }
}

/**
 * 按同步配置、可用 MCP 服务目录与环境变量令牌解析 TAPD 或工蜂 HTTP MCP 绑定；
 * 若 TAPD 未单独配置 `Authorization` 且与工蜂共享主机，则复用工蜂 MCP 认证头。
 * 使用场景：平台级或项目级同步操作前组装 MCP 客户端连接参数。
 *
 * @param {string} kind 目标类型（`"tapd"` 或 `"gongfeng"`）。
 * @param {Object} cfg 同步配置对象（`domain.SyncConfig`）。
 * @param {Array<Object>} servers MCP 服务定义列表（`[]domain.MCPServerDefinition`）。
 * @param {string} envToken 可选环境变量兜底令牌。
 * @returns {mcpBinding} 解析完成的 `mcpBinding` 对象。
 */
function bindTrackerMCP(kind, cfg, servers, envToken) {
  kind = (kind ?? "").trim().toLowerCase();
  let cfgURL = (cfg?.GongfengMCPURL ?? "").trim();
  let exact = ["gongfeng-delivery", "gongfeng"];
  let needles = ["gongfeng"];
  if (kind === "tapd") {
    cfgURL = (cfg?.TAPDMCPURL ?? "").trim();
    exact = ["tapd-delivery", "tapd"];
    needles = ["tapd"];
  }

  const [catalog, hasCatalog] = findCatalogHTTP(servers, exact, needles);
  const out = new mcpBinding({ URL: cfgURL, Headers: {} });
  if (hasCatalog) {
    const u = (catalog.URL ?? "").trim();
    if (u !== "") {
      out.URL = u;
    }
    try {
      const hdrs = ResolveMCPHeaders(catalog);
      if (hdrs && Object.keys(hdrs).length > 0) {
        out.Headers = { ...hdrs };
        out.Source = "catalog:" + catalog.ID;
      }
    } catch {
      // 忽略头解析失败，回退后续兜底逻辑。
    }
  }

  if (kind === "tapd" && !headerHas(out.Headers, "Authorization")) {
    const [gf, ok] = findCatalogHTTP(servers, ["gongfeng-delivery", "gongfeng"], ["gongfeng"]);
    if (ok) {
      let gfURL = (gf.URL ?? "").trim();
      if (gfURL === "") {
        gfURL = (cfg?.GongfengMCPURL ?? "").trim();
      }
      if (out.URL !== "" && sameMCPHost(out.URL, gfURL)) {
        try {
          const hdrs = ResolveMCPHeaders(gf);
          if (hdrs && headerHas(hdrs, "Authorization")) {
            out.Headers = { ...hdrs };
            out.Source = "catalog:" + gf.ID + "+tapd-url";
          }
        } catch {
          // 忽略异常。
        }
      }
    }
  }

  if (out.URL === "") {
    return out;
  }
  if (!headerHas(out.Headers, "Authorization")) {
    const token = (envToken ?? "").trim();
    if (token !== "") {
      out.Headers["Authorization"] = bearerHeader(token);
    }
    if (out.Source === "") {
      out.Source = token !== "" ? "env:AGENTFLOW_MCP_TOKEN" : "none";
    }
  }
  return out;
}

/**
 * 仅从目标项目拥有的 MCP 资产中解析并绑定 MCP，以项目 Owner 身份调用。
 * 使用场景：后台任务或按项目 Owner 身份拉取/交付 TAPD/工蜂数据。
 *
 * @param {string} kind 目标类型（`"tapd"` 或 `"gongfeng"`）。
 * @param {Object} cfg 同步配置对象。
 * @param {Array<Object>} servers 全量 MCP 服务定义列表。
 * @param {string} projectID 项目 ID。
 * @param {Object} owner 项目 Owner 用户对象（`domain.User`）。
 * @returns {mcpBinding} 绑定后的 `mcpBinding` 对象。
 */
function bindProjectOwnerTrackerMCP(kind, cfg, servers, projectID, owner) {
  const binding = bindProjectUserTrackerMCP(kind, cfg, servers, projectID, owner, "Owner");
  binding.Source = "project-owner:" + (owner?.LoginName ?? "").trim();
  return binding;
}

/**
 * 筛选归属指定项目的 MCP 资产并校验地址与 `Authorization` 认证头齐备。
 * 使用场景：项目成员或项目 Owner 触发同步操作时解析项目级 MCP 绑定。
 *
 * @param {string} kind 目标类型。
 * @param {Object} cfg 同步配置对象。
 * @param {Array<Object>} servers 全量 MCP 服务定义列表。
 * @param {string} projectID 项目 ID。
 * @param {Object} user 操作用户对象。
 * @param {string} role 错误提示中使用的角色称谓（默认 `"用户"`）。
 * @returns {mcpBinding} 校验通过的 `mcpBinding` 对象。
 */
function bindProjectUserTrackerMCP(kind, cfg, servers, projectID, user, role) {
  projectID = (projectID ?? "").trim();
  role = (role ?? "").trim() || "用户";
  const projectServers = [];
  for (const server of servers ?? []) {
    if (server.Scope === "project" && (server.ProjectID ?? "").trim() === projectID && projectTrackerKindMatch(kind, server)) {
      projectServers.push(server);
    }
  }
  const binding = bindTrackerMCP(kind, cfg, projectServers, "");
  if (binding.URL.trim() === "") {
    throw new Error(`项目 ${projectID} 未配置 ${trackerDisplayName(kind)} MCP 地址`);
  }
  if (!headerHas(binding.Headers, "Authorization")) {
    throw new Error(
      `项目 ${projectID} 的 ${trackerDisplayName(kind)} MCP 未配置认证：请在 MCP Headers 中提供 Authorization（${role} ${(user?.LoginName ?? "").trim()}）`
    );
  }
  binding.Headers = { ...binding.Headers };
  binding.Source = "project-user:" + (user?.LoginName ?? "").trim();
  return binding;
}

/**
 * 判断项目级 MCP 资产是否匹配指定的同步平台类型（兼容市场 ID `70` / `61` 与名称关键词）。
 *
 * @param {string} kind 目标类型（`"tapd"` 或 `"gongfeng"`）。
 * @param {Object} server MCP 服务定义对象。
 * @returns {boolean} 是否匹配。
 */
function projectTrackerKindMatch(kind, server) {
  kind = (kind ?? "").trim().toLowerCase();
  if (kind === "") {
    return false;
  }
  const market = (server.MarketID ?? "").trim().toLowerCase();
  if (market === kind || market === kind + "-delivery") {
    return true;
  }
  if (kind === "tapd" && market === "70") {
    return true;
  }
  if (kind === "gongfeng" && (market === "61" || market === "gongfeng-delivery")) {
    return true;
  }
  const key = `${server.ID ?? ""} ${server.Name ?? ""} ${server.URL ?? ""} ${server.MarketID ?? ""}`.trim().toLowerCase();
  return key.includes(kind);
}

/**
 * 返回同步平台类型的中文展示名。
 *
 * @param {string} kind 类型标识。
 * @returns {string} `"TAPD"` 或 `"工蜂"`。
 */
function trackerDisplayName(kind) {
  if ((kind ?? "").trim().toLowerCase() === "tapd") {
    return "TAPD";
  }
  return "工蜂";
}

/**
 * 从 MCP 服务列表中查找匹配的 HTTP 传输服务：优先按 `exactIDs` 精确命中，否则按 `needles` 模糊匹配并按 ID 字典序取首个。
 *
 * @param {Array<Object>} servers MCP 服务定义列表。
 * @param {string[]} exactIDs 精确匹配 ID 候选数组。
 * @param {string[]} needles 关键词模糊匹配数组。
 * @returns {[Object, boolean]} 二元组 `[server, found]`。
 */
function findCatalogHTTP(servers, exactIDs, needles) {
  const byID = {};
  for (const srv of servers ?? []) {
    if ((srv.Transport ?? "").trim().toLowerCase() !== "http") {
      continue;
    }
    byID[srv.ID] = srv;
  }
  for (const id of exactIDs ?? []) {
    if (Object.prototype.hasOwnProperty.call(byID, id)) {
      return [byID[id], true];
    }
  }
  const matches = [];
  for (const srv of servers ?? []) {
    if ((srv.Transport ?? "").trim().toLowerCase() !== "http") {
      continue;
    }
    const key = `${srv.ID ?? ""} ${srv.Name ?? ""} ${srv.URL ?? ""}`.toLowerCase();
    for (const needle of needles ?? []) {
      if (needle !== "" && key.includes(needle.toLowerCase())) {
        matches.push(srv);
        break;
      }
    }
  }
  matches.sort((a, b) => (a.ID < b.ID ? -1 : a.ID > b.ID ? 1 : 0));
  if (matches.length === 0) {
    return [new MCPServerDefinition(), false];
  }
  return [matches[0], true];
}

/**
 * 为裸令牌补齐 `Bearer ` 前缀（若已带前缀则原样返回）。
 *
 * @param {string} value 令牌或 Authorization 头值。
 * @returns {string} 标准 `Bearer ...` 头值。
 */
function bearerHeader(value) {
  value = (value ?? "").trim();
  if (value.toLowerCase().startsWith("bearer ")) {
    return value;
  }
  return "Bearer " + value;
}

/**
 * 检查请求头对象中是否包含非空的指定头名（忽略键名大小写与首尾空白）。
 *
 * @param {Object.<string, string>} headers 请求头对象。
 * @param {string} name 目标头名称。
 * @returns {boolean} 是否存在非空值。
 */
function headerHas(headers, name) {
  const target = (name ?? "").toLowerCase();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.trim().toLowerCase() === target && (v ?? "").trim() !== "") {
      return true;
    }
  }
  return false;
}

/**
 * 判断两个 MCP 服务 URL 是否指向同一主机（忽略大小写）。
 *
 * @param {string} a 第一个 URL。
 * @param {string} b 第二个 URL。
 * @returns {boolean} 是否同主机。
 */
function sameMCPHost(a, b) {
  let ua;
  let ub;
  try {
    ua = new URL((a ?? "").trim());
    ub = new URL((b ?? "").trim());
  } catch {
    return false;
  }
  if (ua.host === "" || ub.host === "") {
    return false;
  }
  return ua.host.toLowerCase() === ub.host.toLowerCase();
}

module.exports = {
  mcpBinding,
  bindTrackerMCP,
  bindProjectOwnerTrackerMCP,
  bindProjectUserTrackerMCP,
  projectTrackerKindMatch,
  trackerDisplayName,
  findCatalogHTTP,
  bearerHeader,
  headerHas,
  sameMCPHost,
};
