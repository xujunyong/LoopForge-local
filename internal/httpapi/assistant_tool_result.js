"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_tool_result.go
 * 职责边界：为平台只读与列表工具结果提供字段投影（fields）、ID 过滤（ids）以及基于 48KB 预算的
 * 完整条目二分裁剪（fitAssistantToolResult），避免超长列表触发 CLI 落盘导致无 Shell 环境下不可读。
 */

const assistantToolResultBudget = 48 << 10;
const assistantResultFieldsParam = "fields";
const assistantResultIDsParam = "ids";

/**
 * 解析逗号分隔的查询参数值（如 fields / ids）并去重。
 * @param {string} raw 原始查询参数字符串。
 * @returns {string[]} 去重后的字段/ID 列表。
 */
function assistantResultFields(raw) {
  const out = [];
  const seen = {};
  for (const part of String(raw || "").split(",")) {
    const field = part.trim();
    if (field !== "" && !seen[field]) {
      seen[field] = true;
      out.push(field);
    }
  }
  return out;
}

/**
 * 尝试将文本解析为单个 JSON 对象或数组。
 * @param {string} text 原始文本。
 * @returns {[object|Array|null, boolean]} [解析结果, 是否为合法 JSON 对象/数组]。
 */
function decodeAssistantJSON(text) {
  try {
    const v = JSON.parse(text);
    if (v !== null && typeof v === "object") {
      return [v, true];
    }
  } catch (_) {}
  return [null, false];
}

/**
 * 将 JSON 值编码为紧凑单行字符串。
 * @param {*} v 待编码值。
 * @returns {[string, boolean]} [编码结果, 是否成功]。
 */
function encodeAssistantJSON(v) {
  try {
    return [JSON.stringify(v), true];
  } catch (_) {
    return ["", false];
  }
}

/**
 * 仅保留 JSON 结果中指定的字段集合（支持顶层数组、顶层对象或对象包装的数组字段）；非 JSON 原样返回。
 * @param {string} text 原始结果文本。
 * @param {string[]|null} fields 需保留的字段名列表。
 * @returns {string} 投影后的文本。
 */
function projectAssistantResult(text, fields) {
  if (!fields || fields.length === 0) {
    return text;
  }
  const [v, ok] = decodeAssistantJSON(text);
  if (!ok) {
    return text;
  }
  const keep = {};
  for (const field of fields) {
    keep[field] = true;
  }
  const [out, encOk] = encodeAssistantJSON(projectAssistantValue(v, keep));
  return encOk ? out : text;
}

/**
 * 递归对 JSON 数组或对象执行字段投影。
 * @param {*} v JSON 值。
 * @param {object} keep 保留字段集合。
 * @returns {*} 投影后的值。
 */
function projectAssistantValue(v, keep) {
  if (Array.isArray(v)) {
    return v.map((item) => projectAssistantObject(item, keep));
  }
  if (v && typeof v === "object") {
    for (const key of Object.keys(keep)) {
      if (Object.prototype.hasOwnProperty.call(v, key)) {
        return projectAssistantObject(v, keep);
      }
    }
    const out = {};
    for (const [key, val] of Object.entries(v)) {
      if (Array.isArray(val) && assistantObjectList(val)) {
        out[key] = projectAssistantValue(val, keep);
      } else {
        out[key] = val;
      }
    }
    return out;
  }
  return v;
}

/**
 * 仅保留单个 JSON 对象中命中 keep 集合的键。
 * @param {*} v 待投影值。
 * @param {object} keep 保留字段集合。
 * @returns {*} 投影后的对象或原值。
 */
function projectAssistantObject(v, keep) {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    return v;
  }
  const out = {};
  for (const [key, val] of Object.entries(v)) {
    if (keep[key]) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * 仅保留 JSON 列表（或包装对象内对象数组）中 `id` 命中 ids 列表的条目；非 JSON 原样返回。
 * @param {string} text 原始结果文本。
 * @param {string[]|null} ids 允许的 ID 列表。
 * @returns {string} 过滤后的文本。
 */
function filterAssistantResultIDs(text, ids) {
  if (!ids || ids.length === 0) {
    return text;
  }
  const [v, ok] = decodeAssistantJSON(text);
  if (!ok) {
    return text;
  }
  const keep = {};
  for (const id of ids) {
    keep[id] = true;
  }
  let filtered;
  if (Array.isArray(v)) {
    filtered = keepAssistantItems(v, keep);
  } else {
    const out = {};
    for (const [key, val] of Object.entries(v)) {
      if (Array.isArray(val) && assistantObjectList(val)) {
        out[key] = keepAssistantItems(val, keep);
      } else {
        out[key] = val;
      }
    }
    filtered = out;
  }
  const [out, encOk] = encodeAssistantJSON(filtered);
  return encOk ? out : text;
}

/**
 * 过滤对象数组，仅保留 `id`（字符串或数字转字符串）在 keep 集合中的元素。
 * @param {Array} list 原始数组。
 * @param {object} keep 允许 ID 集合。
 * @returns {Array} 过滤后的数组。
 */
function keepAssistantItems(list, keep) {
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const id = item.id;
    let matched = false;
    if (typeof id === "string") {
      matched = Boolean(keep[id]);
    } else if (typeof id === "number") {
      matched = Boolean(keep[String(id)]);
    }
    if (matched) {
      out.push(item);
    }
  }
  return out;
}

/**
 * 判断数组是否非空且所有元素均为普通对象。
 * @param {Array} list 待检测数组。
 * @returns {boolean} 是否为对象数组。
 */
function assistantObjectList(list) {
  if (!Array.isArray(list) || list.length === 0) {
    return false;
  }
  return list.every((item) => item !== null && typeof item === "object" && !Array.isArray(item));
}

/**
 * 对超预算（> 48KB）的 `*_list` JSON 结果先尝试紧凑编码，仍超限时二分保留前 N 条完整条目并附带提示。
 * @param {string} tool 平台工具名。
 * @param {string} text 原始结果文本。
 * @returns {string} 适配预算后的结果文本。
 */
function fitAssistantToolResult(tool, text) {
  const byteLen = Buffer.byteLength(text || "", "utf8");
  if (byteLen <= assistantToolResultBudget || !(tool || "").endsWith("_list")) {
    return text;
  }
  const [v, ok] = decodeAssistantJSON(text);
  if (!ok) {
    return text;
  }
  const [compact, encOk] = encodeAssistantJSON(v);
  if (encOk && Buffer.byteLength(compact, "utf8") <= assistantToolResultBudget) {
    return compact;
  }
  const [out, fitted] = keepLeadingAssistantItems(byteLen, v);
  return fitted ? out : text;
}

/**
 * 通过二分查找确定在预算内最多能保留的前缀条目数，并包装为 `{ notice, result }`。
 * @param {number} original 原始结果字节长度。
 * @param {object|Array} v 解析后的 JSON 值。
 * @returns {[string, boolean]} [包装后的 JSON 字符串, 是否裁剪成功]。
 */
function keepLeadingAssistantItems(original, v) {
  let list = null;
  let rebuild = null;
  if (Array.isArray(v)) {
    list = v;
    rebuild = (items) => items;
  } else if (v && typeof v === "object") {
    let largest = "";
    for (const [key, val] of Object.entries(v)) {
      if (Array.isArray(val) && (largest === "" || val.length > list.length)) {
        largest = key;
        list = val;
      }
    }
    if (largest === "") {
      return ["", false];
    }
    rebuild = (items) => ({ ...v, [largest]: items });
  } else {
    return ["", false];
  }
  let lo = 0;
  let hi = list.length;
  let best = "";
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const [out, ok] = wrapFittedAssistantResult(original, rebuild(list.slice(0, mid)), mid, list.length);
    if (ok) {
      best = out;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return [best, best !== ""];
}

/**
 * 将裁剪后的结果与中文截断说明包装为 JSON 并校验字节长度不超预算。
 * @param {number} original 原始结果字节数。
 * @param {*} v 裁剪后的结果值。
 * @param {number} kept 保留条数。
 * @param {number} total 原始总条数。
 * @returns {[string, boolean]} [JSON 字符串, 是否满足预算]。
 */
function wrapFittedAssistantResult(original, v, kept, total) {
  const notice = `结果原长 ${original} 字节，超过单次返回上限 ${assistantToolResultBudget} 字节，平台只返回了前 ${kept} 条（共 ${total} 条），每条内容完整。未列出的条目不代表不存在：判断是否存在、检查引用或需要全部条目时，在 query 里传 fields（逗号分隔，如 fields=id,name,model）只取需要的字段后重新查询；需要某几条的完整定义时，在 query 里传 ids（逗号分隔的 id）只取这几条，有 *_get 工具的也可以按 id 读取。`;
  const [out, ok] = encodeAssistantJSON({ notice, result: v });
  if (!ok || Buffer.byteLength(out, "utf8") > assistantToolResultBudget) {
    return ["", false];
  }
  return [out, true];
}

module.exports = {
  assistantToolResultBudget,
  assistantResultFieldsParam,
  assistantResultIDsParam,
  assistantResultFields,
  decodeAssistantJSON,
  encodeAssistantJSON,
  projectAssistantResult,
  projectAssistantValue,
  projectAssistantObject,
  filterAssistantResultIDs,
  keepAssistantItems,
  assistantObjectList,
  fitAssistantToolResult,
  keepLeadingAssistantItems,
  wrapFittedAssistantResult,
};
