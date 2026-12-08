// otlp.js —— 对应 Go 文件：internal/observability/otlp.go
//
// 文件作用与职责边界：
// 解析 OTLP Trace 导出请求体（同时支持 OTLP JSON 与轻量化手工 Protobuf 二进制解码），
// 将 ResourceSpans/ScopeSpans/Span 映射为平台统一遥测事件（`domain.TelemetryEvent`），
// 自动关联 `agentflow.run_id`/`agentflow.node_id`、计算 Span 耗时并识别工具调用与模型请求。
//
// Go 与 JS 语法差异说明：
// - Go 的 `binary.Uvarint` 与 `binary.LittleEndian.Uint64` 在 JS 中以 `BigInt` 精确解码 64 位无符号整数与纳秒时间戳；
// - Go 的零值 `time.Time{}` 译为 `null`。

"use strict";

const { TelemetrySource } = require("../domain/observability.js");
const { TelemetryEvent } = require("../domain/run.js");
const { AdapterOTEL, clip } = require("./hooks.js");

/**
 * 解析 OTLP Trace 上报载荷（优先按 JSON 解码，失败时回退 Protobuf 二进制解码）并转换为平台遥测事件数组。
 *
 * @param {Buffer | Uint8Array | string | null} body 原始 HTTP 请求体。
 * @returns {TelemetryEvent[] | null} 转换后的遥测事件数组；空体或无法解析时返回 `null`。
 */
function ParseOTLPTraces(body) {
  if (!body || body.length === 0) {
    return null;
  }
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  try {
    const parsed = JSON.parse(buf.toString("utf8"));
    if (parsed && Array.isArray(parsed.resourceSpans) && parsed.resourceSpans.length > 0) {
      return eventsFromExport(parsed);
    }
  } catch (_err) {
    // 非 JSON 则继续按 Protobuf 解码
  }
  const [decoded, ok] = decodeOTLPProtobuf(buf);
  if (ok) {
    return eventsFromExport(decoded);
  }
  return null;
}

/**
 * 遍历 OTLP Export 中的全部 ResourceSpans/ScopeSpans/Spans，合并资源属性并生成遥测事件列表。
 *
 * @param {Object} exportObj 解析后的 OTLP 导出结构。
 * @returns {TelemetryEvent[]} 遥测事件数组。
 */
function eventsFromExport(exportObj) {
  const out = [];
  for (const rs of exportObj.resourceSpans ?? []) {
    const res = kvMap((rs.resource && rs.resource.attributes) ?? []);
    const runID = firstNonEmpty(res["agentflow.run_id"], res["agentflow.runId"]);
    const nodeID = firstNonEmpty(res["agentflow.node_id"], res["agentflow.nodeId"]);
    for (const ss of rs.scopeSpans ?? []) {
      for (const span of ss.spans ?? []) {
        const attrs = kvMap(span.attributes ?? []);
        for (const [k, v] of Object.entries(res)) {
          if (!Object.prototype.hasOwnProperty.call(attrs, k)) {
            attrs[k] = v;
          }
        }
        const event = spanEvent(span, attrs);
        if (runID !== "") {
          event.RunID = runID;
          event.Context.RunID = runID;
        }
        if (nodeID !== "") {
          event.NodeID = nodeID;
          event.Context.NodeID = nodeID;
        }
        out.push(event);
      }
    }
  }
  return out;
}

/**
 * 将单个 OTLP Span 与合并后的属性映射转换为 `TelemetryEvent`。
 *
 * @param {Object} span OTLP Span 对象。
 * @param {Record<string, string>} attrs 合并后的字符串属性映射。
 * @returns {TelemetryEvent} 平台遥测事件对象。
 */
function spanEvent(span, attrs) {
  const spanType = firstNonEmpty(attrs["span.type"], attrs["gen_ai.span.kind"], attrs["codebuddy.span_type"]);
  let name = (span.name ?? "").trim();
  if (name === "") {
    name = "span";
  }
  let category = "lifecycle";
  let eventName = name;
  let phase = "finish";
  let msg = name;
  switch (spanType.toLowerCase()) {
    case "tool":
    case "mcp_call": {
      category = "tool";
      eventName = "tool.call";
      phase = "finish";
      const tool = firstNonEmpty(attrs["tool.name"], attrs["gen_ai.mcp.tool_name"], name);
      const detail = firstNonEmpty(attrs.command, attrs["file.path"], attrs.tool_input, attrs["tool.parameters"]);
      if (detail !== "") {
        msg = clip(tool + " " + detail.trim().split(/\s+/).filter(Boolean).join(" "), 180);
      } else {
        msg = tool;
      }
      break;
    }
    case "model_stream":
    case "model_request":
    case "llm":
      category = "model";
      eventName = "model.request";
      phase = "finish";
      msg = firstNonEmpty(attrs["gen_ai.model_name"], attrs.model, name);
      break;
    case "interaction":
    case "subagent":
    case "agent":
      category = "lifecycle";
      eventName = "agent.span";
      break;
  }
  const statusCode = span.status ? span.status.code ?? 0 : 0;
  const statusMessage = span.status ? span.status.message ?? "" : "";
  if (statusCode === 2) {
    phase = "finish";
    if (statusMessage !== "") {
      msg = clip(`${name} 失败: ${statusMessage}`, 180);
    }
  }
  const start = unixNano(span.startTimeUnixNano);
  const end = unixNano(span.endTimeUnixNano);
  if (end != null && start != null && end.getTime() > start.getTime()) {
    attrs.durationMs = String(end.getTime() - start.getTime());
  }
  const attrAny = Object.assign({}, attrs);
  if (span.traceId) {
    attrAny["otel.traceId"] = span.traceId;
  }
  if (span.spanId) {
    attrAny["otel.spanId"] = span.spanId;
  }
  const level = statusCode === 2 ? "error" : "info";
  const provider = otlpProvider(attrs);
  return new TelemetryEvent({
    Category: category,
    Name: eventName,
    Phase: phase,
    Level: level,
    Message: msg,
    Timestamp: end,
    ParentID: span.parentSpanId ?? "",
    Provider: provider,
    Source: new TelemetrySource({
      Layer: "executor",
      Adapter: AdapterOTEL,
      Provider: provider,
      Protocol: "otlp",
    }),
    Attributes: attrAny,
  });
}

/**
 * 从 Span/Resource 属性中推断执行器或模型提供方名称。
 *
 * @param {Record<string, string>} attrs 属性映射。
 * @returns {string} 提供方名称或空字符串。
 */
function otlpProvider(attrs) {
  const provider = firstNonEmpty(attrs["agentflow.executor_kind"], attrs["gen_ai.provider.name"], attrs["gen_ai.system"]);
  if (provider !== "") {
    return provider;
  }
  const service = attrs["service.name"] ?? "";
  if (service.startsWith("agentflow-")) {
    return service.slice("agentflow-".length);
  }
  if (attrs["codebuddy.span_type"]) {
    return "codebuddy";
  }
  return "";
}

/**
 * 将 OTLP KeyValue 数组展平为 `Record<string, string>`。
 *
 * @param {Array<Object>} kvs OTLP 属性键值对数组。
 * @returns {Record<string, string>} 扁平字符串映射。
 */
function kvMap(kvs) {
  const out = {};
  for (const kv of kvs ?? []) {
    if (!kv || !kv.key) {
      continue;
    }
    const val = kv.value ?? {};
    if (val.stringValue) {
      out[kv.key] = val.stringValue;
      continue;
    }
    if (val.boolValue) {
      out[kv.key] = "true";
      continue;
    }
    if (typeof val.doubleValue === "number" && val.doubleValue !== 0) {
      out[kv.key] = String(val.doubleValue);
      continue;
    }
    if (val.intValue != null) {
      out[kv.key] = String(val.intValue);
    }
  }
  return out;
}

/**
 * 将纳秒级 Unix 时间戳（字符串、数字或 BigInt）转换为 `Date`；无效或非正数时返回 `null`。
 *
 * @param {any} v 纳秒级时间戳值。
 * @returns {Date | null} 对应的 UTC `Date` 对象或 `null`。
 */
function unixNano(v) {
  if (typeof v === "string" && /^\d+$/.test(v)) {
    const n = BigInt(v);
    if (n > 0n) {
      return new Date(Number(n / 1000000n));
    }
  } else if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return new Date(Math.trunc(v / 1e6));
  } else if (typeof v === "bigint" && v > 0n) {
    return new Date(Number(v / 1000000n));
  }
  return null;
}

/**
 * 返回参数列表中首个去空白非空字符串。
 *
 * @param {...string} values 候选字符串列表。
 * @returns {string} 首个非空字符串或空字符串。
 */
function firstNonEmpty(...values) {
  for (const v of values) {
    if ((v ?? "").trim() !== "") {
      return v.trim();
    }
  }
  return "";
}

/**
 * 从 OTLP Protobuf 二进制载荷解码出 `resourceSpans` 结构。
 *
 * @param {Buffer} body Protobuf 原始字节。
 * @returns {[Object, boolean]} `[exportObj, ok]` 元组。
 */
function decodeOTLPProtobuf(body) {
  const spans = walkResourceSpans(body);
  if (spans.length === 0) {
    return [{}, false];
  }
  return [{ resourceSpans: spans }, true];
}

/**
 * 顺序遍历 Protobuf 消息的顶层字段并回调 `fn`；遇到首个损坏字段时静默停止，保留已解析内容。
 *
 * @param {Buffer} msg Protobuf 消息字节。
 * @param {function(number, number, Buffer): void} fn 字段处理回调 `(fieldNum, wireType, val)`。
 * @returns {void} 无返回值。
 */
function forEachProtoField(msg, fn) {
  let rest = msg;
  while (rest.length > 0) {
    const [num, wire, val, next, ok] = readProtoField(rest);
    if (!ok) {
      return;
    }
    rest = next;
    fn(num, wire, val);
  }
}

/**
 * 从顶层 `ExportTraceServiceRequest` 中提取全部 `resource_spans`（字段 1）。
 *
 * @param {Buffer} body 顶层消息字节。
 * @returns {Array<Object>} `resourceSpans` 数组。
 */
function walkResourceSpans(body) {
  const out = [];
  forEachProtoField(body, (num, wire, val) => {
    if (num === 1 && wire === 2) {
      out.push(parseResourceSpans(val));
    }
  });
  return out;
}

/**
 * 解析单条 `ResourceSpans`（字段 1 为 resource，字段 2 为 scope_spans）。
 *
 * @param {Buffer} msg `ResourceSpans` 字节。
 * @returns {Object} 解析后的 `resourceSpans` 对象。
 */
function parseResourceSpans(msg) {
  const rs = { resource: { attributes: [] }, scopeSpans: [] };
  forEachProtoField(msg, (num, wire, val) => {
    if (num === 1 && wire === 2) {
      rs.resource.attributes = parseAttributes(val, 1);
    } else if (num === 2 && wire === 2) {
      rs.scopeSpans.push(parseScopeSpans(val));
    }
  });
  return rs;
}

/**
 * 解析单条 `ScopeSpans`（字段 2 为 spans）。
 *
 * @param {Buffer} msg `ScopeSpans` 字节。
 * @returns {Object} 解析后的 `scopeSpans` 对象。
 */
function parseScopeSpans(msg) {
  const ss = { spans: [] };
  forEachProtoField(msg, (num, wire, val) => {
    if (num === 2 && wire === 2) {
      ss.spans.push(parseSpan(val));
    }
  });
  return ss;
}

/**
 * 解析单条 OTLP `Span` 的基础字段（traceId/spanId/parentSpanId/name/起止纳秒/attributes/status）。
 *
 * @param {Buffer} msg `Span` 字节。
 * @returns {Object} 解析后的 Span 对象。
 */
function parseSpan(msg) {
  const span = {
    traceId: "",
    spanId: "",
    parentSpanId: "",
    name: "",
    kind: 0,
    startTimeUnixNano: null,
    endTimeUnixNano: null,
    attributes: [],
    status: { code: 0, message: "" },
  };
  forEachProtoField(msg, (num, wire, val) => {
    if (num === 1 && wire === 2) {
      span.traceId = val.toString("hex");
    } else if (num === 2 && wire === 2) {
      span.spanId = val.toString("hex");
    } else if (num === 3 && wire === 2) {
      span.parentSpanId = val.toString("hex");
    } else if (num === 5 && wire === 2) {
      span.name = val.toString("utf8");
    } else if (num === 7 && wire === 1 && val.length === 8) {
      span.startTimeUnixNano = val.readBigUInt64LE(0).toString(10);
    } else if (num === 8 && wire === 1 && val.length === 8) {
      span.endTimeUnixNano = val.readBigUInt64LE(0).toString(10);
    } else if (num === 9 && wire === 2) {
      span.attributes.push(...parseKV(val));
    } else if (num === 15 && wire === 2) {
      span.status = parseStatus(val);
    }
  });
  return span;
}

/**
 * 解析 Span `Status`（字段 2 为 message，字段 3 为 code）。
 *
 * @param {Buffer} msg `Status` 字节。
 * @returns {{ code: number, message: string }} 状态对象。
 */
function parseStatus(msg) {
  const st = { code: 0, message: "" };
  forEachProtoField(msg, (num, wire, val) => {
    if (num === 2 && wire === 2) {
      st.message = val.toString("utf8");
    }
    if (num === 3 && wire === 0) {
      const [n] = readUvarint(val);
      st.code = Number(n);
    }
  });
  return st;
}

/**
 * 解析指定字段号对应的全部 `KeyValue` 属性项。
 *
 * @param {Buffer} msg 容器消息字节。
 * @param {number} fieldNum 目标字段编号。
 * @returns {Array<Object>} 属性对象数组。
 */
function parseAttributes(msg, fieldNum) {
  const out = [];
  forEachProtoField(msg, (num, wire, val) => {
    if (num === fieldNum && wire === 2) {
      out.push(...parseKV(val));
    }
  });
  return out;
}

/**
 * 解析单个 Protobuf `KeyValue`（字段 1 为 key，字段 2 为 AnyValue）。
 *
 * @param {Buffer} msg `KeyValue` 字节。
 * @returns {Array<Object>} 包含 0 或 1 个键值对的数组。
 */
function parseKV(msg) {
  const kv = { key: "", value: { stringValue: "" } };
  forEachProtoField(msg, (num, wire, val) => {
    if (num === 1 && wire === 2) {
      kv.key = val.toString("utf8");
    }
    if (num === 2 && wire === 2) {
      kv.value.stringValue = anyString(val);
    }
  });
  if (kv.key === "") {
    return [];
  }
  return [kv];
}

/**
 * 从 Protobuf `AnyValue` 中提取 `string_value`（字段 1）；损坏时回退原始 UTF-8 文本。
 *
 * @param {Buffer} msg `AnyValue` 字节。
 * @returns {string} 提取出的字符串值。
 */
function anyString(msg) {
  let rest = msg;
  while (rest.length > 0) {
    const [num, wire, val, next, ok] = readProtoField(rest);
    if (!ok) {
      return msg.toString("utf8");
    }
    rest = next;
    if (num === 1 && wire === 2) {
      return val.toString("utf8");
    }
  }
  return "";
}

/**
 * 解码单个 Protobuf varint 无符号整数（最多 10 字节）。
 *
 * @param {Buffer} b 输入字节切片。
 * @returns {[bigint, number]} `[value, bytesRead]` 元组；失败时 `bytesRead` 为 0。
 */
function readUvarint(b) {
  let x = 0n;
  let s = 0n;
  for (let i = 0; i < b.length && i < 10; i++) {
    const byte = BigInt(b[i]);
    if (byte < 0x80n) {
      if (i === 9 && byte > 1n) {
        return [0n, 0];
      }
      return [x | (byte << s), i + 1];
    }
    x |= (byte & 0x7fn) << s;
    s += 7n;
  }
  return [0n, 0];
}

/**
 * 读取缓冲区开头的单个 Protobuf 字段（支持 wire type 0/1/2/5）。
 *
 * @param {Buffer} b 输入字节缓冲区。
 * @returns {[number, number, Buffer | null, Buffer | null, boolean]} `[fieldNum, wireType, val, rest, ok]` 元组。
 */
function readProtoField(b) {
  if (!b || b.length === 0) {
    return [0, 0, null, null, false];
  }
  const [tag, n] = readUvarint(b);
  if (n <= 0) {
    return [0, 0, null, null, false];
  }
  const num = Number(tag >> 3n);
  const wire = Number(tag & 7n);
  const tail = b.subarray(n);
  switch (wire) {
    case 0: {
      const [, n2] = readUvarint(tail);
      if (n2 <= 0) {
        return [0, 0, null, null, false];
      }
      return [num, wire, tail.subarray(0, n2), tail.subarray(n2), true];
    }
    case 1:
      if (tail.length < 8) {
        return [0, 0, null, null, false];
      }
      return [num, wire, tail.subarray(0, 8), tail.subarray(8), true];
    case 2: {
      const [lnBig, n2] = readUvarint(tail);
      const ln = Number(lnBig);
      if (n2 <= 0 || ln > tail.length - n2) {
        return [0, 0, null, null, false];
      }
      const val = tail.subarray(n2, n2 + ln);
      return [num, wire, val, tail.subarray(n2 + ln), true];
    }
    case 5:
      if (tail.length < 4) {
        return [0, 0, null, null, false];
      }
      return [num, wire, tail.subarray(0, 4), tail.subarray(4), true];
    default:
      return [0, 0, null, null, false];
  }
}

module.exports = {
  ParseOTLPTraces,
};
