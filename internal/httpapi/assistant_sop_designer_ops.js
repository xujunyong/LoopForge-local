"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_sop_designer_ops.go
 * 职责边界：将 SOP 设计器 AI 编排助手提交的增量操作数组（add_node / update_node / remove_node /
 * add_edge / remove_edge / update_workflow）应用到完整画布 JSON，自动补全画布标识字段并还原被省略的长脚本。
 */

const sopDesignerOperationLimit = 200;

/**
 * 单条 SOP 设计器增量画布操作结构。
 */
class sopDesignerOperation {
  /**
   * 构造画布操作对象。
   * @param {object} [init={}] 初始字段。
   */
  constructor(init = {}) {
    this.Op = init.Op || init.op || "";
    this.ID = init.ID || init.id || "";
    this.Node = init.Node || init.node || null;
    this.Set = init.Set || init.set || null;
    this.Source = init.Source || init.source || "";
    this.Target = init.Target || init.target || "";
    this.When = init.When || init.when || "";
  }
}

/**
 * 展开设计器回复中携带 operations 的 workflows_save 草稿，合并为完整工作流 JSON 并还原省略脚本。
 * @param {string|Buffer} raw 原始回复 JSON。
 * @param {string|Buffer} canvas 当前画布完整 JSON。
 * @returns {string} 展开后的回复 JSON 字符串；操作无效时抛出错误。
 */
function expandSOPDesignerReply(raw, canvas) {
  const rawStr = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw || "");
  let reply;
  try {
    reply = JSON.parse(rawStr);
  } catch (_) {
    return rawStr;
  }
  if (!reply || typeof reply !== "object" || !Array.isArray(reply.drafts) || reply.drafts.length === 0) {
    return rawStr;
  }
  let changed = false;
  for (let i = 0; i < reply.drafts.length; i++) {
    const draft = reply.drafts[i];
    if (!draft || typeof draft !== "object" || (draft.tool || "").trim() !== "workflows_save") {
      continue;
    }
    let bodyVal = draft.body;
    if (typeof bodyVal === "string") {
      try {
        bodyVal = JSON.parse(bodyVal.trim());
      } catch (_) {
        continue;
      }
    }
    if (!bodyVal || typeof bodyVal !== "object" || Array.isArray(bodyVal)) {
      continue;
    }
    const origBodyStr = JSON.stringify(draft.body);
    if (!Object.prototype.hasOwnProperty.call(bodyVal, "operations")) {
      const [filled, identityChanged] = fillSOPDesignerIdentity(bodyVal, canvas);
      let nextStr = identityChanged ? filled : JSON.stringify(bodyVal);
      const [restored, scriptRestored] = restoreSOPDesignerScripts(nextStr, canvas);
      if (scriptRestored) {
        nextStr = restored;
      }
      if (identityChanged || nextStr !== origBodyStr) {
        draft.body = JSON.parse(nextStr);
        changed = true;
      }
      continue;
    }
    let nextStr = applySOPDesignerOperations(canvas, bodyVal, bodyVal.operations);
    const [restored, scriptRestored] = restoreSOPDesignerScripts(nextStr, canvas);
    if (scriptRestored) {
      nextStr = restored;
    }
    draft.body = JSON.parse(nextStr);
    changed = true;
  }
  if (!changed) {
    return rawStr;
  }
  return JSON.stringify(reply);
}

/**
 * 按顺序将 operations 数组应用到当前画布工作流对象，返回合并后的完整工作流 JSON 字符串。
 * @param {string|Buffer} canvas 当前画布 JSON。
 * @param {object} body 草稿 body 对象（可附带 name/description）。
 * @param {object[]} rawOps 操作列表。
 * @returns {string} 合并后的工作流 JSON 字符串；操作非法时抛出错误。
 */
function applySOPDesignerOperations(canvas, body, rawOps) {
  const canvasStr = (Buffer.isBuffer(canvas) ? canvas.toString("utf8") : String(canvas || "")).trim();
  if (canvasStr === "") {
    throw new Error("画布是空的，没有可修改的流程：请在 body 里提交完整的 name、description、nodes、edges，不要用 operations");
  }
  if (!Array.isArray(rawOps)) {
    throw new Error("operations 必须是操作对象数组");
  }
  if (rawOps.length === 0) {
    throw new Error("operations 为空：没有要改的地方时直接用自然语言回答，不要提交草稿");
  }
  if (rawOps.length > sopDesignerOperationLimit) {
    throw new Error(`一次最多 ${sopDesignerOperationLimit} 个操作`);
  }
  let wf;
  try {
    wf = JSON.parse(canvasStr);
  } catch (_) {
    throw new Error("画布数据无效");
  }
  if (!wf || typeof wf !== "object" || Array.isArray(wf)) {
    throw new Error("画布数据无效");
  }
  let nodes = sopDesignerObjects(wf.nodes);
  let edges = sopDesignerObjects(wf.edges);

  const indexOf = (id) => nodes.findIndex((node) => node.id === id);
  const edgeIndex = (op) =>
    edges.findIndex(
      (edge) =>
        (op.ID !== "" && edge.id === op.ID) ||
        (op.ID === "" && edge.source === op.Source && edge.target === op.Target)
    );

  for (let n = 0; n < rawOps.length; n++) {
    const op = new sopDesignerOperation(rawOps[n]);
    const fail = (msg) => new Error(`第 ${n + 1} 个操作（${op.Op}）：${msg}`);
    op.ID = (op.ID || "").trim();
    op.Source = (op.Source || "").trim();
    op.Target = (op.Target || "").trim();
    switch ((op.Op || "").trim()) {
      case "add_node": {
        if (!op.Node || typeof op.Node !== "object") {
          throw fail("缺少 node");
        }
        const id = typeof op.Node.id === "string" ? op.Node.id.trim() : "";
        if (id === "") {
          throw fail("node.id 不能为空");
        }
        if (indexOf(id) >= 0) {
          throw fail(`节点 ${id} 已存在，修改已有节点用 update_node`);
        }
        const node = {};
        for (const [k, v] of Object.entries(op.Node)) {
          if (k !== "position") {
            node[k] = v;
          }
        }
        node.id = id;
        if (typeof node.type !== "string" || node.type.trim() === "") {
          node.type = "agent";
        }
        nodes.push(node);
        break;
      }
      case "update_node": {
        const at = indexOf(op.ID);
        if (at < 0) {
          throw fail(`节点 ${op.ID} 不存在`);
        }
        if (!op.Set || Object.keys(op.Set).length === 0) {
          throw fail("set 为空");
        }
        for (const [k, v] of Object.entries(op.Set)) {
          if (k === "id") {
            throw fail("不能修改节点 id；需要换 id 时先 remove_node 再 add_node");
          }
          if (k === "position") {
            continue;
          }
          if (v === null) {
            delete nodes[at][k];
          } else {
            nodes[at][k] = v;
          }
        }
        break;
      }
      case "remove_node": {
        const at = indexOf(op.ID);
        if (at < 0) {
          throw fail(`节点 ${op.ID} 不存在`);
        }
        for (const node of nodes) {
          if (node.rejectTo === op.ID && node.id !== op.ID) {
            throw fail(`节点 ${node.id} 的打回目标是 ${op.ID}，先用 update_node 修改它的 rejectTo`);
          }
        }
        nodes.splice(at, 1);
        edges = edges.filter((edge) => edge.source !== op.ID && edge.target !== op.ID);
        break;
      }
      case "add_edge": {
        if (indexOf(op.Source) < 0 || indexOf(op.Target) < 0) {
          throw fail(`连线 ${op.Source} → ${op.Target} 指向不存在的节点`);
        }
        if (op.Source === op.Target) {
          throw fail("节点不能连向自己");
        }
        if (edgeIndex(new sopDesignerOperation({ Source: op.Source, Target: op.Target })) >= 0) {
          throw fail(`连线 ${op.Source} → ${op.Target} 已存在`);
        }
        const when = (op.When || "").trim() || "success";
        edges.push({
          id: sopDesignerEdgeID(edges, op.Source, op.Target),
          source: op.Source,
          target: op.Target,
          when,
        });
        break;
      }
      case "remove_edge": {
        const at = edgeIndex(op);
        if (at < 0) {
          throw fail(`连线 ${op.Source} → ${op.Target} 不存在`);
        }
        edges.splice(at, 1);
        break;
      }
      case "update_workflow": {
        if (!op.Set || Object.keys(op.Set).length === 0) {
          throw fail("set 为空");
        }
        const forbidden = {
          id: true,
          projectId: true,
          nodes: true,
          edges: true,
          revision: true,
          version: true,
          status: true,
          shared: true,
        };
        for (const [k, v] of Object.entries(op.Set)) {
          if (forbidden[k]) {
            throw fail(`不能用 update_workflow 修改 ${k}`);
          }
          if (v === null) {
            delete wf[k];
          } else {
            wf[k] = v;
          }
        }
        break;
      }
      default:
        throw fail("未知操作，可用 add_node、update_node、remove_node、add_edge、remove_edge、update_workflow");
    }
  }
  wf.nodes = nodes;
  wf.edges = edges;
  for (const key of ["name", "description"]) {
    if (typeof body[key] === "string" && body[key].trim() !== "") {
      wf[key] = body[key];
    }
  }
  return JSON.stringify(wf);
}

/**
 * 将任意数组值过滤为普通对象数组。
 * @param {*} value 待转换值。
 * @returns {object[]} 对象数组。
 */
function sopDesignerObjects(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item) => item && typeof item === "object" && !Array.isArray(item));
}

/**
 * 为新增连线生成不与已有连线冲突的唯一边 ID。
 * @param {object[]} edges 当前边列表。
 * @param {string} source 源节点 ID。
 * @param {string} target 目标节点 ID。
 * @returns {string} 唯一边 ID。
 */
function sopDesignerEdgeID(edges, source, target) {
  const base = `edge-${source}-${target}`;
  let id = base;
  for (let n = 2; ; n++) {
    if (!edges.some((edge) => edge.id === id)) {
      return id;
    }
    id = `${base}-${n}`;
  }
}

/**
 * 若完整草稿未填写 id / projectId / sandboxProfileId，则从当前画布继承对应值。
 * @param {object} body 草稿 body 对象。
 * @param {string|Buffer} canvas 当前画布 JSON。
 * @returns {[string|null, boolean]} [更新后的 JSON 字符串, 是否发生修改]。
 */
function fillSOPDesignerIdentity(body, canvas) {
  let base;
  try {
    base = JSON.parse(Buffer.isBuffer(canvas) ? canvas.toString("utf8") : String(canvas || ""));
  } catch (_) {
    return [null, false];
  }
  if (!base || typeof base !== "object" || Array.isArray(base)) {
    return [null, false];
  }
  let changed = false;
  for (const key of ["id", "projectId", "sandboxProfileId"]) {
    if (typeof body[key] === "string" && body[key].trim() !== "") {
      continue;
    }
    if (typeof base[key] === "string" && base[key].trim() !== "") {
      body[key] = base[key];
      changed = true;
    }
  }
  if (!changed) {
    return [null, false];
  }
  return [JSON.stringify(body), true];
}

/**
 * 判断当前画布是否为空（无 JSON 或 nodes 为空数组）。
 * @param {string|Buffer|null} canvas 画布 JSON。
 * @returns {boolean} 是否为空画布。
 */
function sopDesignerCanvasEmpty(canvas) {
  const str = (Buffer.isBuffer(canvas) ? canvas.toString("utf8") : String(canvas || "")).trim();
  if (str === "") {
    return true;
  }
  try {
    const wf = JSON.parse(str);
    return !wf || !Array.isArray(wf.nodes) || wf.nodes.length === 0;
  } catch (_) {
    return true;
  }
}

/**
 * 将草稿中被模型原样抄回的“脚本已省略”占位文本还原为画布原节点的真实脚本。
 * @param {string|Buffer} body 工作流草稿 JSON。
 * @param {string|Buffer} canvas 当前画布 JSON。
 * @returns {[string|null, boolean]} [还原后的 JSON 字符串, 是否发生还原]。
 */
function restoreSOPDesignerScripts(body, canvas) {
  let wf;
  try {
    wf = JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body || ""));
  } catch (_) {
    return [null, false];
  }
  let base = {};
  try {
    base = JSON.parse(Buffer.isBuffer(canvas) ? canvas.toString("utf8") : String(canvas || "")) || {};
  } catch (_) {}
  const scripts = {};
  for (const node of Array.isArray(base.nodes) ? base.nodes : []) {
    if (node && typeof node.id === "string" && typeof node.script === "string") {
      scripts[node.id] = node.script;
    }
  }
  let changed = false;
  for (const node of sopDesignerObjects(wf && wf.nodes)) {
    const script = typeof node.script === "string" ? node.script : "";
    if (!sopDesignerOmittedScript(script)) {
      continue;
    }
    const id = typeof node.id === "string" ? node.id : "";
    if (scripts[id]) {
      node.script = scripts[id];
    } else {
      delete node.script;
    }
    changed = true;
  }
  if (!changed) {
    return [null, false];
  }
  return [JSON.stringify(wf), true];
}

/**
 * 判断脚本文本是否为设计器生成的“已省略”占位符。
 * @param {string} script 脚本文本。
 * @returns {boolean} 是否为省略占位符。
 */
function sopDesignerOmittedScript(script) {
  return typeof script === "string" && script.startsWith("（脚本共 ") && script.includes("已省略");
}

module.exports = {
  sopDesignerOperation,
  sopDesignerOperationLimit,
  expandSOPDesignerReply,
  applySOPDesignerOperations,
  sopDesignerObjects,
  sopDesignerEdgeID,
  fillSOPDesignerIdentity,
  sopDesignerCanvasEmpty,
  restoreSOPDesignerScripts,
  sopDesignerOmittedScript,
};
