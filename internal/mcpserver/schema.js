// schema.js —— 对应 Go 文件：internal/mcpserver/schema.go
//
// 文件作用与职责边界：
// 基于嵌入式 OpenAPI 契约（`docs/api`）为公开及会话级 MCP 工具生成 JSON Schema（`ToolInputSchema`），
// 并在调用执行前递归校验入参对象是否满足契约必填项、类型、枚举与禁止多余字段约束（`ValidateToolInput`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `docs/api` 属于范围外嵌入式声明文件，按规则用 `require("../../docs/api/embed.js")` 标注或读取 `openapi.yaml`；
// - Go 的 `github.com/goccy/go-yaml` 为第三方包，按规则直接 `require("github.com/goccy/go-yaml")`；
// - Go 的 `sync.Once` 在单线程 JS 中用布尔标志 `contractLoaded` 替代；
// - 同包 `pathParameterNames` 通过延迟 `require("./server.js")` 规避循环依赖。

"use strict";

const yaml = require("github.com/goccy/go-yaml");
const apidocs = require("../../docs/api/embed.js"); // 范围外嵌入式声明文件，不转写

let contractLoaded = false;
let contract = null;

/**
 * 若值为非数组普通对象则返回该对象，否则返回空对象（对应 Go `contractObject`）。
 *
 * @param {any} v 待检查的任意值。
 * @returns {Record<string, any>} 对象映射（非对象时返回 `{}`）。
 */
function contractObject(v) {
  if (v != null && typeof v === "object" && !Array.isArray(v)) {
    return v;
  }
  return {};
}

/**
 * 递归展开 OpenAPI 契约中的本地 `$ref`（`#/...`），最大深度 12 以防止循环引用。
 *
 * @param {any} v 待展开的契约节点。
 * @param {number} depth 当前递归深度。
 * @returns {any} 展开后的契约值。
 */
function resolveContract(v, depth) {
  if (depth > 12) {
    return {};
  }
  if (v != null && typeof v === "object") {
    if (Array.isArray(v)) {
      return v.map((item) => resolveContract(item, depth));
    }
    if (typeof v.$ref === "string" && v.$ref.startsWith("#/")) {
      let target = contract;
      for (const key of v.$ref.slice(2).split("/")) {
        target = contractObject(target)[key];
      }
      return resolveContract(target, depth + 1);
    }
    const out = {};
    for (const [key, item] of Object.entries(v)) {
      out[key] = resolveContract(item, depth);
    }
    return out;
  }
  return v;
}

/**
 * 根据 HTTP OpenAPI 契约为指定平台操作生成 MCP 工具的 `inputSchema`（包含 `path`/`query`/`body`）。
 * 使用场景：MCP `tools/list` 返回工具定义及 `ValidateToolInput` 校验入参时调用。
 *
 * @param {Object} op 平台操作定义（`application.Operation`）。
 * @returns {Record<string, any>} JSON Schema 对象。
 */
function ToolInputSchema(op) {
  if (!contractLoaded) {
    contractLoaded = true;
    try {
      contract = yaml.Unmarshal(apidocs.OpenAPI);
    } catch (_err) {
      contract = {};
    }
  }
  const { pathParameterNames } = require("./server.js");
  const schema = { type: "object", additionalProperties: false };
  const properties = {};
  const required = [];
  const names = pathParameterNames(op.Path);
  if (names.length > 0) {
    const fields = {};
    for (const name of names) {
      fields[name] = { type: "string", minLength: 1 };
    }
    properties.path = {
      type: "object",
      properties: fields,
      required: names,
      additionalProperties: false,
    };
    required.push("path");
  }
  properties.query = { type: "object", additionalProperties: { type: "string" } };
  const [route, method] = contractOperation(op);
  const [queryFields, queryRequired] = queryParameterSchema(route, method);
  if (Object.keys(queryFields).length > 0) {
    const query = contractObject(properties.query);
    query.properties = queryFields;
    if (queryRequired.length > 0) {
      query.required = queryRequired;
      required.push("query");
    }
  }
  if (op.Method === "POST" || op.Method === "PUT") {
    const body = contractObject(resolveContract(method.requestBody, 0));
    const content = contractObject(body.content);
    const jsonBody = contractObject(content["application/json"]);
    const definition = contractObject(jsonBody.schema);
    if (Object.keys(definition).length > 0) {
      properties.body = definition;
    } else {
      properties.body = { description: "JSON request body; read openapi_get for the endpoint contract" };
    }
    if (body.required === true) {
      required.push("body");
    }
  }
  schema.properties = properties;
  if (required.length > 0) {
    schema.required = required;
  }
  return schema;
}

/**
 * 在 OpenAPI `paths` 中按参数名无关路径匹配查找对应路由与 HTTP 方法定义对象。
 *
 * @param {Object} op 平台操作定义（`application.Operation`）。
 * @returns {[Record<string, any>, Record<string, any>]} `[route, method]` 元组。
 */
function contractOperation(op) {
  let route = {};
  let method = {};
  const targetPath = normalizeContractPath(op.Path);
  for (const [p, value] of Object.entries(contractObject(contract && contract.paths))) {
    if (normalizeContractPath(p) === targetPath) {
      route = contractObject(value);
      method = contractObject(route[(op.Method ?? "").toLowerCase()]);
      break;
    }
  }
  return [route, method];
}

/**
 * 从路由级与方法级参数列表中收集 OpenAPI 文档化的 `query` 参数 schema 及必填键列表。
 *
 * @param {Record<string, any>} route OpenAPI 路由对象。
 * @param {Record<string, any>} method OpenAPI 方法对象。
 * @returns {[Record<string, any>, string[]]} `[fields, required]` 元组。
 */
function queryParameterSchema(route, method) {
  const fields = {};
  const required = [];
  const routeParameters = Array.isArray(route.parameters) ? route.parameters : [];
  const methodParameters = Array.isArray(method.parameters) ? method.parameters : [];
  for (const raw of routeParameters.concat(methodParameters)) {
    const param = contractObject(resolveContract(raw, 0));
    if (param.in !== "query") {
      continue;
    }
    const name = typeof param.name === "string" ? param.name : "";
    if (name === "") {
      continue;
    }
    const field = { type: "string" };
    if (typeof param.description === "string") {
      field.description = param.description;
    }
    fields[name] = field;
    if (param.required === true) {
      required.push(name);
    }
  }
  return [fields, required];
}

/**
 * 将路径中的所有 `{paramName}` 占位符统一擦除为 `{}` 以便跨命名比较。
 *
 * @param {string} p 原始路径模板。
 * @returns {string} 归一化后的路径模板。
 */
function normalizeContractPath(p) {
  return (p ?? "")
    .split("/")
    .map((part) => (part.startsWith("{") ? "{}" : part))
    .join("/");
}

/**
 * 校验 MCP 工具入参是否符合 OpenAPI 契约，不合法时抛出带字段路径的错误。
 *
 * @param {Object} op 平台操作定义（`application.Operation`）。
 * @param {Record<string, any>} input 调用方传入的参数对象。
 * @returns {void} 无返回值；校验失败时抛出错误。
 */
function ValidateToolInput(op, input) {
  validateInputValue(ToolInputSchema(op), input, "arguments");
}

/**
 * 按 JSON Schema 递归校验单个值（支持 `allOf`/`anyOf`/`oneOf`、基础类型、`enum` 与 `additionalProperties: false`）。
 *
 * @param {Record<string, any>} schema 当前节点 Schema。
 * @param {any} value 待校验值。
 * @param {string} fieldPath 当前字段路径（用于错误信息）。
 * @returns {void} 无返回值；校验失败时抛出错误。
 */
function validateInputValue(schema, value, fieldPath) {
  if (schema.type == null && (schema.required != null || schema.properties != null)) {
    schema.type = "object";
  }
  for (const kind of ["allOf", "anyOf", "oneOf"]) {
    const choices = Array.isArray(schema[kind]) ? schema[kind] : [];
    if (choices.length === 0) {
      continue;
    }
    let matches = 0;
    for (const choice of choices) {
      try {
        validateInputValue(contractObject(choice), value, fieldPath);
        matches++;
      } catch (err) {
        if (kind === "allOf") {
          throw err;
        }
      }
    }
    if ((kind !== "allOf" && matches === 0) || (kind === "oneOf" && matches !== 1)) {
      throw new Error(`${fieldPath} must satisfy one of the documented input shapes`);
    }
  }
  switch (schema.type) {
    case "object": {
      if (value == null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${fieldPath} must be an object`);
      }
      const required = Array.isArray(schema.required)
        ? schema.required.filter((n) => typeof n === "string")
        : [];
      for (const name of required) {
        const exists = Object.prototype.hasOwnProperty.call(value, name);
        const v = value[name];
        if (!exists || v == null || (typeof v === "string" && v.trim() === "")) {
          throw new Error(`${fieldPath}.${name} is required`);
        }
      }
      for (const [name, definition] of Object.entries(contractObject(schema.properties))) {
        if (Object.prototype.hasOwnProperty.call(value, name) && value[name] != null) {
          validateInputValue(contractObject(definition), value[name], `${fieldPath}.${name}`);
        }
      }
      break;
    }
    case "array": {
      if (!Array.isArray(value)) {
        throw new Error(`${fieldPath} must be an array`);
      }
      for (let i = 0; i < value.length; i++) {
        validateInputValue(contractObject(schema.items), value[i], `${fieldPath}[${i}]`);
      }
      break;
    }
    case "string":
      if (typeof value !== "string") {
        throw new Error(`${fieldPath} must be a string`);
      }
      break;
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`${fieldPath} must be numeric`);
      }
      if (schema.type === "integer" && Math.trunc(value) !== value) {
        throw new Error(`${fieldPath} must be an integer`);
      }
      break;
    }
    case "boolean":
      if (typeof value !== "boolean") {
        throw new Error(`${fieldPath} must be a boolean`);
      }
      break;
  }
  if (Array.isArray(schema.enum)) {
    const raw = JSON.stringify(value);
    let matched = false;
    for (const allowed of schema.enum) {
      if (raw === JSON.stringify(allowed)) {
        matched = true;
      }
    }
    if (!matched) {
      throw new Error(`${fieldPath} has an undocumented value`);
    }
  }
  if (schema.additionalProperties === false) {
    const fields = value != null && typeof value === "object" && !Array.isArray(value) ? value : {};
    const props = contractObject(schema.properties);
    for (const key of Object.keys(fields)) {
      if (!Object.prototype.hasOwnProperty.call(props, key)) {
        throw new Error(`${fieldPath}.${key} is not a documented parameter; put HTTP payload fields in body`);
      }
    }
  }
}

module.exports = {
  ToolInputSchema,
  ValidateToolInput,
};
