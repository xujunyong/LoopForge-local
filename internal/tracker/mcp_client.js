// mcp_client.js —— 对应 Go 文件：internal/tracker/mcp_client.go
//
// 文件作用与职责边界：
// 导出供需求/MR 同步使用的 Streamable HTTP MCP 客户端别名（`MCPClient`）与构造快捷函数（`NewMCPClient`），
// 直接委托给 `internal/mcpclient`。
//
// Go 与 JS 语法差异说明：
// - Go 类型别名 `type MCPClient = mcpclient.Client` 译为直接重新导出 `Client`。

"use strict";

const { Client, New } = require("../mcpclient/client.js");

const MCPClient = Client;

/**
 * 创建指向指定 URL 与自定义请求头的 Streamable HTTP MCP 客户端。
 * 使用场景：TAPD 与工蜂 MCP 同步调用构造客户端。
 *
 * @param {string} url MCP 服务端 HTTP 地址。
 * @param {Object.<string, string>} headers 附加 HTTP 请求头（含鉴权信息）。
 * @returns {Client} 新的 `MCPClient` 实例。
 */
function NewMCPClient(url, headers) {
  return New(url, headers);
}

module.exports = {
  MCPClient,
  NewMCPClient,
};
