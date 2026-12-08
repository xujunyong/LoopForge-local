// server.js —— 对应 Go 文件：internal/mcpserver/server.go
//
// 文件作用与职责边界：
// 实现 LoopForge 平台 MCP JSON-RPC 2.0 服务端（`Server`），支持无状态 Streamable HTTP 与 Stdio 两种传输方式：
// 提供进程内 `LocalInvoker`（透传外层 Cookie/Authorization 鉴权头）与远程 `RemoteInvoker` 两种调用器，
// 处理 `initialize`、`ping`、`tools/list`、`tools/call`、`resources/list`、`resources/templates/list` 与 `resources/read`。
//
// Go 与 JS 语法差异说明：
// - Go 的 `Invoker` 接口以 JSDoc `@typedef` 保留；
// - Go 的 `context.WithValue(ctx, incomingAuthKey{}, ...)` 译为在上下文对象上附加私有符号属性 `incomingAuthKey`；
// - Go 的 `(InvokeResult, error)` 等译为成功返回值、失败 `throw Error`。

"use strict";

const http = require("node:http");

const { PublicOperations } = require("../application/operations.js");
const { ToolInputSchema, ValidateToolInput } = require("./schema.js");

const serverName = "agentflow-platform";
const serverVersion = "1.0.0";

const incomingAuthKey = Symbol("mcpserver.incomingAuthKey");

/**
 * MCP 工具调用入参结构（对应 Go `ToolInput` 结构体）。
 */
class ToolInput {
  /**
   * 创建工具入参对象，按 Go 零值初始化字段。
   *
   * @param {Partial<ToolInput>} [init={}] 可选初始字段值。
   * @returns {ToolInput} 新的 `ToolInput` 实例。
   */
  constructor(init = {}) {
    this.Path = init.Path ?? {};
    this.Query = init.Query ?? {};
    this.Body = init.Body ?? null;
  }
}

/**
 * 工具调用底层 HTTP 响应结果（对应 Go `InvokeResult` 结构体）。
 */
class InvokeResult {
  /**
   * 创建调用结果对象，按 Go 零值初始化字段。
   *
   * @param {Partial<InvokeResult>} [init={}] 可选初始字段值。
   * @returns {InvokeResult} 新的 `InvokeResult` 实例。
   */
  constructor(init = {}) {
    this.Status = init.Status ?? 0;
    this.ContentType = init.ContentType ?? "";
    this.Body = init.Body ?? Buffer.alloc(0);
  }
}

/**
 * 平台操作调用器抽象接口（对应 Go `Invoker` 接口）。
 *
 * @typedef {Object} Invoker
 * @property {function(Object, Object, ToolInput): InvokeResult} Invoke 执行平台 HTTP 操作。
 */

/**
 * 外层 `/mcp` 请求携带的鉴权头（对应 Go `incomingAuth` 结构体）。
 */
class incomingAuth {
  /**
   * 创建入站鉴权头对象，按 Go 零值初始化字段。
   *
   * @param {Partial<incomingAuth>} [init={}] 可选初始字段值。
   * @returns {incomingAuth} 新的 `incomingAuth` 实例。
   */
  constructor(init = {}) {
    this.Cookie = init.Cookie ?? "";
    this.Authorization = init.Authorization ?? "";
  }
}

/**
 * 从外层 `/mcp` HTTP 请求中提取 Cookie 与 Authorization 并附加到上下文，供 `LocalInvoker` 透传。
 *
 * @param {Object | null} ctx 父上下文。
 * @param {Object | null} r HTTP 请求对象。
 * @returns {Object} 附加鉴权信息后的上下文。
 */
function withIncomingAuth(ctx, r) {
  const base = ctx ?? {};
  if (r == null) {
    return base;
  }
  const getHeader = (name) => {
    if (r.Header && typeof r.Header.Get === "function") {
      return (r.Header.Get(name) ?? "").trim();
    }
    if (r.headers) {
      return String(r.headers[name.toLowerCase()] ?? "").trim();
    }
    return "";
  };
  const cookie = getHeader("Cookie");
  const authz = getHeader("Authorization");
  if (cookie === "" && authz === "") {
    return base;
  }
  const child = Object.create(base);
  child[incomingAuthKey] = new incomingAuth({ Cookie: cookie, Authorization: authz });
  return child;
}

/**
 * 将上下文中保存的入站 Cookie/Authorization 写入进程内合成请求头（若目标头为空）。
 *
 * @param {Object | null} req 合成 HTTP 请求对象。
 * @param {Object | null} ctx 上下文对象。
 * @returns {void} 无返回值。
 */
function applyIncomingAuth(req, ctx) {
  if (req == null || ctx == null) {
    return;
  }
  const auth = ctx[incomingAuthKey];
  if (!auth) {
    return;
  }
  if (auth.Cookie !== "" && req.Header.Get("Cookie") === "") {
    req.Header.Set("Cookie", auth.Cookie);
  }
  if (auth.Authorization !== "" && req.Header.Get("Authorization") === "") {
    req.Header.Set("Authorization", auth.Authorization);
  }
}

/**
 * 进程内直接调用 HTTP Handler 的调用器（对应 Go `LocalInvoker` 结构体）。
 */
class LocalInvoker {
  /**
   * 创建本地调用器实例，按 Go 零值初始化字段。
   *
   * @param {Partial<LocalInvoker>} [init={}] 可选初始字段值。
   * @returns {LocalInvoker} 新的 `LocalInvoker` 实例。
   */
  constructor(init = {}) {
    this.Handler = init.Handler ?? null;
  }

  /**
   * 构造合成 HTTP 请求并交给本地 `Handler.ServeHTTP` 执行。
   *
   * @param {Object} ctx 执行上下文。
   * @param {Object} op 平台操作定义（`application.Operation`）。
   * @param {ToolInput} input 工具调用入参。
   * @returns {InvokeResult} HTTP 响应结果。
   */
  Invoke(ctx, op, input) {
    if (this.Handler == null) {
      throw new Error("LoopForge API handler is unavailable");
    }
    const reqPath = buildPath(op.Path, input);
    const body = encodeBody(input.Body);
    const headers = {};
    const req = {
      Method: op.Method,
      URL: reqPath,
      Body: body,
      ctx,
      Header: {
        Get: (k) => headers[k.toLowerCase()] ?? "",
        Set: (k, v) => {
          headers[k.toLowerCase()] = v;
        },
      },
    };
    if (body != null) {
      req.Header.Set("Content-Type", "application/json");
    }
    applyIncomingAuth(req, ctx);
    const recHeaders = {};
    const chunks = [];
    const rec = {
      Code: 200,
      Header: () => ({
        Get: (k) => recHeaders[k.toLowerCase()] ?? "",
        Set: (k, v) => {
          recHeaders[k.toLowerCase()] = v;
        },
      }),
      WriteHeader: (code) => {
        rec.Code = code;
      },
      Write: (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      },
    };
    this.Handler.ServeHTTP(rec, req);
    return new InvokeResult({
      Status: rec.Code,
      ContentType: recHeaders["content-type"] ?? "",
      Body: Buffer.concat(chunks),
    });
  }
}

/**
 * 通过远端 HTTP API 调用平台的调用器（对应 Go `RemoteInvoker` 结构体）。
 */
class RemoteInvoker {
  /**
   * 创建远程调用器实例，按 Go 零值初始化字段。
   *
   * @param {Partial<RemoteInvoker>} [init={}] 可选初始字段值。
   * @returns {RemoteInvoker} 新的 `RemoteInvoker` 实例。
   */
  constructor(init = {}) {
    this.BaseURL = init.BaseURL ?? "";
    this.Username = init.Username ?? "";
    this.Password = init.Password ?? "";
    this.Token = init.Token ?? "";
    this.Client = init.Client ?? null;
  }

  /**
   * 向远端 `BaseURL` 发起 HTTP 请求并返回响应结果（上限 32MB）。
   *
   * @param {Object} ctx 执行上下文。
   * @param {Object} op 平台操作定义（`application.Operation`）。
   * @param {ToolInput} input 工具调用入参。
   * @returns {InvokeResult} HTTP 响应结果。
   */
  Invoke(ctx, op, input) {
    const base = (this.BaseURL ?? "").trim().replace(/\/+$/, "");
    if (base === "") {
      throw new Error("AGENTFLOW_API_URL is required");
    }
    const reqPath = buildPath(op.Path, input);
    const body = encodeBody(input.Body);
    const headers = { Accept: "application/json" };
    if (body != null) {
      headers["Content-Type"] = "application/json";
    }
    if ((this.Token ?? "").trim() !== "") {
      headers.Authorization = "Bearer " + this.Token.trim();
    } else if (this.Username !== "" || this.Password !== "") {
      headers.Authorization =
        "Basic " + Buffer.from(`${this.Username}:${this.Password}`, "utf8").toString("base64");
    }
    const resp = this.Client.Do({
      ctx,
      method: op.Method,
      url: base + reqPath,
      headers,
      body,
    });
    const raw = Buffer.isBuffer(resp.Body)
      ? resp.Body.subarray(0, 32 << 20)
      : Buffer.from(String(resp.Body ?? ""), "utf8").subarray(0, 32 << 20);
    return new InvokeResult({
      Status: resp.StatusCode,
      ContentType: resp.Header ? resp.Header.Get("Content-Type") : "",
      Body: raw,
    });
  }
}

/**
 * JSON-RPC 2.0 请求帧（对应 Go `rpcRequest` 结构体）。
 */
class rpcRequest {
  /**
   * 创建 RPC 请求帧对象，按 Go 零值初始化字段。
   *
   * @param {Partial<rpcRequest>} [init={}] 可选初始字段值。
   * @returns {rpcRequest} 新的 `rpcRequest` 实例。
   */
  constructor(init = {}) {
    this.JSONRPC = init.JSONRPC ?? init.jsonrpc ?? "";
    this.ID = init.ID ?? init.id ?? null;
    this.Method = init.Method ?? init.method ?? "";
    this.Params = init.Params ?? init.params ?? null;
  }
}

/**
 * JSON-RPC 2.0 响应帧（对应 Go `rpcResponse` 结构体）。
 */
class rpcResponse {
  /**
   * 创建 RPC 响应帧对象，按 Go 零值初始化字段。
   *
   * @param {Partial<rpcResponse>} [init={}] 可选初始字段值。
   * @returns {rpcResponse} 新的 `rpcResponse` 实例。
   */
  constructor(init = {}) {
    this.jsonrpc = init.JSONRPC ?? init.jsonrpc ?? "2.0";
    this.id = init.ID ?? init.id ?? null;
    if (init.Result !== undefined || init.result !== undefined) {
      this.result = init.Result ?? init.result;
    }
    if (init.Error != null || init.error != null) {
      this.error = init.Error ?? init.error;
    }
  }
}

/**
 * JSON-RPC 2.0 错误对象（对应 Go `rpcError` 结构体）。
 */
class rpcError {
  /**
   * 创建 RPC 错误对象，按 Go 零值初始化字段。
   *
   * @param {Partial<rpcError>} [init={}] 可选初始字段值。
   * @returns {rpcError} 新的 `rpcError` 实例。
   */
  constructor(init = {}) {
    this.code = init.Code ?? init.code ?? 0;
    this.message = init.Message ?? init.message ?? "";
    if (init.Data !== undefined || init.data !== undefined) {
      this.data = init.Data ?? init.data;
    }
  }
}

/**
 * LoopForge MCP 协议服务端（对应 Go `Server` 结构体）。
 */
class Server {
  /**
   * 创建 MCP 服务端实例，按 Go 零值初始化字段。
   *
   * @param {Partial<Server>} [init={}] 可选初始字段值。
   * @returns {Server} 新的 `Server` 实例。
   */
  constructor(init = {}) {
    this.invoker = init.invoker ?? null;
    this.operations = init.operations ?? {};
  }

  /**
   * 返回无状态 Streamable HTTP 处理器（接受 POST JSON-RPC 与 DELETE，拒绝 GET）。
   *
   * @returns {function(Object, Object): void} HTTP 处理函数。
   */
  HTTPHandler() {
    return (w, r) => {
      if (r.Method === "GET") {
        w.Header().Set("Allow", "POST, DELETE");
        writeJSON(w, 405, { error: "stateless Streamable HTTP accepts JSON-RPC POST requests" });
        return;
      }
      if (r.Method === "DELETE") {
        w.WriteHeader(204);
        return;
      }
      if (r.Method !== "POST") {
        w.Header().Set("Allow", "POST, DELETE");
        w.WriteHeader(405);
        return;
      }
      let parsed;
      try {
        const raw = Buffer.isBuffer(r.Body) ? r.Body.subarray(0, 4 << 20).toString("utf8") : String(r.Body ?? "");
        parsed = JSON.parse(raw);
      } catch (err) {
        writeJSON(w, 400, rpcErrorResponse(null, -32700, "parse error", err.message));
        return;
      }
      const request = new rpcRequest(parsed);
      const response = this.handle(withIncomingAuth(r.ctx, r), request);
      if (response == null) {
        w.WriteHeader(202);
        return;
      }
      w.Header().Set("MCP-Protocol-Version", protocolVersion(request));
      writeJSON(w, 200, response);
    };
  }

  /**
   * 逐行从输入流读取 JSON-RPC 请求并将响应编码写入输出流（Stdio 传输模式）。
   *
   * @param {AbortSignal} ctx 取消信号。
   * @param {Object} input 输入文本行数组或可读流对象。
   * @param {Object} out 输出可写流对象。
   * @returns {void} 无返回值；取消或读写失败时抛出错误。
   */
  ServeStdio(ctx, input, out) {
    const lines = typeof input === "string" ? input.split("\n") : input;
    for (const line of lines ?? []) {
      if (ctx && ctx.aborted) {
        throw ctx.reason ?? new Error("context canceled");
      }
      if (!line) {
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        out.write(JSON.stringify(rpcErrorResponse(null, -32700, "parse error", err.message)) + "\n");
        continue;
      }
      const response = this.handle(ctx, new rpcRequest(parsed));
      if (response != null) {
        out.write(JSON.stringify(response) + "\n");
      }
    }
  }

  /**
   * 分发单条 JSON-RPC 2.0 请求到对应的 MCP 方法处理器；`notifications/*` 通知不返回响应。
   *
   * @param {Object} ctx 执行上下文。
   * @param {rpcRequest} request JSON-RPC 请求对象。
   * @returns {rpcResponse | null} 响应对象；通知类消息返回 `null`。
   */
  handle(ctx, request) {
    if ((request.Method ?? "").startsWith("notifications/")) {
      return null;
    }
    switch (request.Method) {
      case "initialize":
        return new rpcResponse({
          JSONRPC: "2.0",
          ID: request.ID,
          Result: {
            protocolVersion: protocolVersion(request),
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: { name: serverName, version: serverVersion },
            instructions:
              "LoopForge business operations. Mutating tools can start agents, change external trackers, or alter saved definitions.",
          },
        });
      case "ping":
        return new rpcResponse({ JSONRPC: "2.0", ID: request.ID, Result: {} });
      case "tools/list":
        return new rpcResponse({ JSONRPC: "2.0", ID: request.ID, Result: { tools: this.toolList() } });
      case "tools/call":
        try {
          const result = this.callTool(ctx, request.Params);
          return new rpcResponse({ JSONRPC: "2.0", ID: request.ID, Result: result });
        } catch (err) {
          return rpcErrorResponse(request.ID, -32602, "invalid tool call", err.message);
        }
      case "resources/list":
        return new rpcResponse({ JSONRPC: "2.0", ID: request.ID, Result: { resources: [] } });
      case "resources/templates/list":
        return new rpcResponse({
          JSONRPC: "2.0",
          ID: request.ID,
          Result: { resourceTemplates: resourceTemplates() },
        });
      case "resources/read":
        try {
          const result = this.readResource(ctx, request.Params);
          return new rpcResponse({ JSONRPC: "2.0", ID: request.ID, Result: result });
        } catch (err) {
          return rpcErrorResponse(request.ID, -32602, "resource read failed", err.message);
        }
      default:
        return rpcErrorResponse(request.ID, -32601, "method not found", request.Method);
    }
  }

  /**
   * 按名称排序构造 `tools/list` 返回的工具清单（含 `inputSchema` 与只读/破坏性/幂等注解）。
   *
   * @returns {Array<Record<string, any>>} MCP 工具描述数组。
   */
  toolList() {
    const names = Object.keys(this.operations).sort();
    const tools = [];
    for (const name of names) {
      const op = this.operations[name];
      tools.push({
        name: op.Name,
        description: `${op.Description} (${op.Method} ${op.Path})`,
        inputSchema: ToolInputSchema(op),
        annotations: {
          readOnlyHint: op.ReadOnly,
          destructiveHint:
            !op.ReadOnly && (op.Method === "DELETE" || op.Name.includes("reject") || op.Name.includes("cancel")),
          idempotentHint: op.ReadOnly || op.Method === "PUT" || op.Method === "DELETE",
        },
      });
    }
    return tools;
  }

  /**
   * 校验参数并执行单个 `tools/call` 工具调用，将 HTTP 响应封装为 MCP 工具结果格式。
   *
   * @param {Object} ctx 执行上下文。
   * @param {any} raw JSON-RPC `params` 载荷。
   * @returns {Record<string, any>} MCP 工具结果对象。
   */
  callTool(ctx, raw) {
    const params = typeof raw === "string" || Buffer.isBuffer(raw) ? JSON.parse(String(raw)) : raw ?? {};
    const op = this.operations[params.name];
    if (!op) {
      throw new Error(`unknown tool ${JSON.stringify(params.name)}`);
    }
    let args = {};
    if (params.arguments != null) {
      if (typeof params.arguments !== "object" || Array.isArray(params.arguments)) {
        return toolError("arguments must be an object", 400);
      }
      args = params.arguments;
    }
    try {
      ValidateToolInput(op, args);
    } catch (err) {
      return toolError(err.message, 400);
    }
    const input = new ToolInput({
      Path: args.path ?? {},
      Query: args.query ?? {},
      Body: args.body ?? null,
    });
    let result;
    try {
      result = this.invoker.Invoke(ctx, op, input);
    } catch (err) {
      return toolError(err.message, 0);
    }
    return resultAsTool(result);
  }

  /**
   * 解析 `agentflow://runs/{runId}/logs` 或 `agentflow://runs/{runId}/artifacts/{artifactId}` 资源 URI 并读取内容。
   *
   * @param {Object} ctx 执行上下文。
   * @param {any} raw JSON-RPC `params` 载荷。
   * @returns {Record<string, any>} MCP `resources/read` 响应对象。
   */
  readResource(ctx, raw) {
    const params = typeof raw === "string" || Buffer.isBuffer(raw) ? JSON.parse(String(raw)) : raw ?? {};
    let parsed;
    try {
      parsed = new URL(params.uri);
    } catch (_err) {
      throw new Error("unsupported resource URI");
    }
    if (parsed.protocol !== "agentflow:" || parsed.host !== "runs") {
      throw new Error("unsupported resource URI");
    }
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, "").split("/");
    let op;
    const input = new ToolInput({ Path: {} });
    if (parts.length === 2 && parts[1] === "logs") {
      op = this.operations.runs_logs_download;
      input.Path.id = parts[0];
    } else if (parts.length === 3 && parts[1] === "artifacts") {
      op = this.operations.runs_artifact_get;
      input.Path.id = parts[0];
      input.Path.artifactId = parts[2];
    } else {
      throw new Error("unsupported resource URI");
    }
    const result = this.invoker.Invoke(ctx, op, input);
    if (result.Status < 200 || result.Status >= 300) {
      throw new Error(`LoopForge API returned ${result.Status}: ${result.Body.toString("utf8").trim()}`);
    }
    let mime = (result.ContentType ?? "").split(";")[0].trim();
    if (mime === "") {
      mime = "text/plain";
    }
    return {
      contents: [{ uri: params.uri, mimeType: mime, text: result.Body.toString("utf8") }],
    };
  }
}

/**
 * 创建基于平台全部公开操作列表的 MCP 服务端实例。
 *
 * @param {Invoker} invoker 底层操作调用器。
 * @returns {Server} 新的 `Server` 实例。
 */
function New(invoker) {
  const operations = {};
  for (const op of PublicOperations()) {
    operations[op.Name] = op;
  }
  return new Server({ invoker, operations });
}

/**
 * 读取 `AGENTFLOW_API_*` 环境变量构造远程调用器，并以 Stdio 模式运行 MCP 服务端。
 *
 * @param {AbortSignal} ctx 取消信号。
 * @returns {void} 无返回值。
 */
function ServeRemoteStdio(ctx) {
  New(
    new RemoteInvoker({
      BaseURL: process.env.AGENTFLOW_API_URL ?? "",
      Username: process.env.AGENTFLOW_API_USER ?? "",
      Password: process.env.AGENTFLOW_API_PASS ?? "",
      Token: process.env.AGENTFLOW_API_TOKEN ?? "",
    })
  ).ServeStdio(ctx, process.stdin, process.stdout);
}

/**
 * 从 `initialize` 请求参数协商支持的 MCP 协议版本，默认 `2025-06-18`。
 *
 * @param {rpcRequest} request JSON-RPC 请求对象。
 * @returns {string} 协商后的协议版本号。
 */
function protocolVersion(request) {
  let params = {};
  try {
    params =
      typeof request.Params === "string" || Buffer.isBuffer(request.Params)
        ? JSON.parse(String(request.Params))
        : request.Params ?? {};
  } catch (_err) {
    params = {};
  }
  switch (params.protocolVersion) {
    case "2024-11-05":
    case "2025-03-26":
    case "2025-06-18":
      return params.protocolVersion;
    default:
      return "2025-06-18";
  }
}

/**
 * 将 `InvokeResult` 转换为 MCP 工具响应对象（附带 `structuredContent` 与 `isError` 标记）。
 *
 * @param {InvokeResult} result HTTP 调用结果。
 * @returns {Record<string, any>} MCP 工具结果对象。
 */
function resultAsTool(result) {
  let text = Buffer.isBuffer(result.Body) ? result.Body.toString("utf8") : String(result.Body ?? "");
  if (text === "") {
    text = http.STATUS_CODES[result.Status] ?? "";
  } else if (!text.endsWith("\n")) {
    text += "\n";
  }
  const output = {
    content: [{ type: "text", text }],
    isError: result.Status < 200 || result.Status >= 300,
  };
  try {
    const structured = JSON.parse(Buffer.isBuffer(result.Body) ? result.Body.toString("utf8") : String(result.Body ?? ""));
    output.structuredContent = { status: result.Status, data: structured };
  } catch (_err) {
    // 非 JSON 响应不附加 structuredContent
  }
  return output;
}

/**
 * 构造表示工具调用失败的 MCP 结果对象（`isError: true`）。
 *
 * @param {string} message 错误描述。
 * @param {number} status 可选 HTTP 状态码（0 时省略）。
 * @returns {Record<string, any>} 错误工具结果对象。
 */
function toolError(message, status) {
  const data = { error: message };
  if (status !== 0) {
    data.status = status;
  }
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
    isError: true,
  };
}

/**
 * 返回平台支持的 MCP 资源 URI 模板清单（运行产物与运行日志）。
 *
 * @returns {Array<Record<string, any>>} 资源模板定义数组。
 */
function resourceTemplates() {
  return [
    {
      uriTemplate: "agentflow://runs/{runId}/artifacts/{artifactId}",
      name: "Run artifact",
      description: "Immutable artifact captured from a Run",
      mimeType: "text/markdown",
    },
    {
      uriTemplate: "agentflow://runs/{runId}/logs",
      name: "Run worker logs",
      description: "Complete worker log export for a Run",
      mimeType: "text/plain",
    },
  ];
}

/**
 * 将路径参数与查询参数填充到路径模板中，缺失必填路径参数时抛出错误。
 *
 * @param {string} pathTemplate 含 `{param}` 占位符的路径模板。
 * @param {ToolInput} input 工具调用入参。
 * @returns {string} 编码后的完整相对路径。
 */
function buildPath(pathTemplate, input) {
  let out = pathTemplate;
  for (const name of pathParameterNames(pathTemplate)) {
    const value = ((input.Path && input.Path[name]) ?? "").trim();
    if (value === "") {
      throw new Error(`path.${name} is required`);
    }
    out = out.replaceAll("{" + name + "}", encodeURIComponent(value));
  }
  if (input.Query && Object.keys(input.Query).length > 0) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(input.Query)) {
      query.set(key, String(value));
    }
    out += "?" + query.toString();
  }
  return out;
}

/**
 * 提取路径模板中全部 `{name}` 占位符参数名。
 *
 * @param {string} p 路径模板字符串。
 * @returns {string[]} 参数名列表。
 */
function pathParameterNames(p) {
  const names = [];
  let rest = p ?? "";
  while (true) {
    const start = rest.indexOf("{");
    if (start < 0) {
      break;
    }
    const end = rest.slice(start + 1).indexOf("}");
    if (end < 0) {
      break;
    }
    const name = rest.slice(start + 1, start + 1 + end);
    if (name !== "") {
      names.push(name);
    }
    rest = rest.slice(start + end + 2);
  }
  return names;
}

/**
 * 将请求体序列化为 UTF-8 `Buffer`；入参为 `null`/`undefined` 时返回 `null`。
 *
 * @param {any} value 请求体值。
 * @returns {Buffer | null} 序列化后的字节缓冲区或 `null`。
 */
function encodeBody(value) {
  if (value == null) {
    return null;
  }
  return Buffer.from(JSON.stringify(value), "utf8");
}

/**
 * 构造 JSON-RPC 2.0 错误响应对象。
 *
 * @param {any} id 请求 ID。
 * @param {number} code JSON-RPC 错误码。
 * @param {string} message 错误简要消息。
 * @param {any} data 附加错误详情。
 * @returns {rpcResponse} 错误响应对象。
 */
function rpcErrorResponse(id, code, message, data) {
  return new rpcResponse({
    JSONRPC: "2.0",
    ID: id,
    Error: new rpcError({ Code: code, Message: message, Data: data }),
  });
}

/**
 * 向 HTTP 响应写入 `application/json` 头部、状态码与序列化后的 JSON 正文。
 *
 * @param {Object} w HTTP 响应写入器。
 * @param {number} status HTTP 状态码。
 * @param {any} value 待序列化响应值。
 * @returns {void} 无返回值。
 */
function writeJSON(w, status, value) {
  w.Header().Set("Content-Type", "application/json");
  w.WriteHeader(status);
  w.Write(JSON.stringify(value) + "\n");
}

module.exports = {
  ToolInput,
  InvokeResult,
  LocalInvoker,
  RemoteInvoker,
  Server,
  New,
  ServeRemoteStdio,
  pathParameterNames,
};
