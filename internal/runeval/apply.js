// apply.js —— 对应 Go 文件：internal/runeval/apply.go
//
// 文件作用与职责边界：
// 将运行评测生成的可执行改进建议（`RunEvalRecommendation`）应用到工作流节点参数或角色定义上：
// 支持更新节点重试/失败策略（`workflow.update_node`）、增删角色验证门禁（`agent.upsert_gate`/`agent.remove_gate`）、
// 向角色提示词追加指令（`agent.append_instructions`/`agent.append_task_prompt`），以及生成克隆 ID（`CloneID`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `appendAgentText(&agent.Prompt, rec)` 指针修改译为接收 `(agent, rec)` 原地更新 `agent.Prompt`；
// - Go 的 `error` 返回译为失败 `throw Error`、成功无返回值；`(值, bool)` 译为返回 `[val, boolean]` 元组。

"use strict";

const { NormalizeRunEvalAction } = require("../domain/run_eval.js");
const { VerificationGate, WorkflowNode } = require("../domain/workflow.js");

/**
 * 按建议的 `Target` 与 `Action` 将单条评测改进建议应用到目标工作流或角色定义上。
 * 使用场景：用户在评测详情页点击“应用建议”时调用。
 *
 * @param {Object} rec 评测改进建议（`domain.RunEvalRecommendation`）。
 * @param {Object | null} workflow 待修改的工作流定义（`domain.WorkflowDefinition`）。
 * @param {Object | null} agent 待修改的角色定义（`domain.AgentDefinition`）。
 * @returns {void} 无返回值；参数缺失或动作不支持时抛出错误。
 */
function ApplyRecommendation(rec, workflow, agent) {
  const action = NormalizeRunEvalAction(rec.Target, rec.Action);
  switch (action) {
    case "workflow.update_node":
      if (workflow == null) {
        throw new Error("workflow is required");
      }
      updateWorkflowNode(workflow, rec);
      return;
    case "agent.upsert_gate":
      if (agent == null) {
        throw new Error("agent is required");
      }
      upsertAgentGate(agent, rec, false);
      return;
    case "agent.remove_gate":
      if (agent == null) {
        throw new Error("agent is required");
      }
      upsertAgentGate(agent, rec, true);
      return;
    case "agent.append_instructions":
    case "agent.append_task_prompt":
      // append_instructions 早于合并后的角色 Prompt，两者均追加到 agent.Prompt
      if (agent == null) {
        throw new Error("agent is required");
      }
      appendAgentText(agent, rec);
      return;
    default:
      throw new Error(`unsupported recommendation action ${JSON.stringify(action)}`);
  }
}

/**
 * 从建议的 `Text` 或 `Set.text`/`Set.instructionsDelta` 中提取待追加的文本。
 *
 * @param {Object} rec 评测改进建议。
 * @returns {string} 提取出的非空文本或空字符串。
 */
function recommendationText(rec) {
  const text = (rec.Text ?? "").trim();
  if (text !== "") {
    return text;
  }
  if (rec.Set == null) {
    return "";
  }
  for (const key of ["text", "instructionsDelta"]) {
    const [value, ok] = stringFrom(rec.Set, key);
    if (ok) {
      return value;
    }
  }
  return "";
}

/**
 * 将建议文本幂等追加到角色 `Prompt` 末尾（已包含时跳过）。
 *
 * @param {Object} agent 角色定义对象（`domain.AgentDefinition`，原地修改 `Prompt`）。
 * @param {Object} rec 评测改进建议。
 * @returns {void} 无返回值；待追加文本为空时抛出错误。
 */
function appendAgentText(agent, rec) {
  const text = recommendationText(rec);
  if (text === "") {
    throw new Error("append text is empty");
  }
  const current = agent.Prompt ?? "";
  if (current.includes(text)) {
    return;
  }
  if (current.trim() === "") {
    agent.Prompt = text;
    return;
  }
  agent.Prompt = current.trim() + "\n\n" + text;
}

/**
 * 按建议中的 `Set` 字段更新工作流目标节点的重试次数、返工次数、失败策略与重试策略。
 *
 * @param {Object} wf 工作流定义对象（`domain.WorkflowDefinition`）。
 * @param {Object} rec 评测改进建议。
 * @returns {void} 无返回值；节点不存在或参数非法时抛出错误。
 */
function updateWorkflowNode(wf, rec) {
  const [node, i, ok] = findNode(wf, rec.NodeID);
  if (!ok) {
    throw new Error(`node ${JSON.stringify(rec.NodeID)} not found`);
  }
  if (rec.Set == null) {
    throw new Error("update_node requires set");
  }
  const [maxAttempts, hasMaxAttempts] = intFrom(rec.Set, "maxAttempts");
  if (hasMaxAttempts) {
    if (maxAttempts < 1) {
      throw new Error("maxAttempts must be >= 1");
    }
    node.MaxAttempts = maxAttempts;
  }
  const [maxReworks, hasMaxReworks] = intFrom(rec.Set, "maxReworks");
  if (hasMaxReworks) {
    if (maxReworks < 0) {
      throw new Error("maxReworks must be >= 0");
    }
    node.MaxReworks = maxReworks;
  }
  const [onFailure, hasOnFailure] = stringFrom(rec.Set, "onFailure");
  if (hasOnFailure) {
    if (!allowedNodeFailure(onFailure)) {
      throw new Error(`unsupported onFailure ${JSON.stringify(onFailure)}`);
    }
    node.OnFailure = onFailure;
  }
  const [retryStrategy, hasRetryStrategy] = stringFrom(rec.Set, "retryStrategy");
  if (hasRetryStrategy) {
    if (!allowedRetry(retryStrategy)) {
      throw new Error(`unsupported retryStrategy ${JSON.stringify(retryStrategy)}`);
    }
    node.RetryStrategy = retryStrategy;
  }
  wf.Nodes[i] = node;
}

/**
 * 新增/更新或移除角色定义上的验证门禁列表。
 *
 * @param {Object} agent 角色定义对象（`domain.AgentDefinition`）。
 * @param {Object} rec 评测改进建议。
 * @param {boolean} remove 为 `true` 时执行移除，否则执行新增或替换。
 * @returns {void} 无返回值；失败时抛出错误。
 */
function upsertAgentGate(agent, rec, remove) {
  agent.Verification = applyGateList(agent.Verification ?? [], rec, remove);
}

/**
 * 解析目标门禁 ID 并执行门禁列表的移除或新增/替换。
 *
 * @param {VerificationGate[]} gates 原门禁数组。
 * @param {Object} rec 评测改进建议。
 * @param {boolean} remove 是否移除。
 * @returns {VerificationGate[]} 更新后的门禁数组。
 */
function applyGateList(gates, rec, remove) {
  const id = recommendationGateID(rec);
  if (id === "") {
    throw new Error("gate id is required");
  }
  if (remove) {
    return removeGate(gates, id);
  }
  return upsertGate(gates, id, rec);
}

/**
 * 解析建议指向的门禁 ID；显式 `Gate.ID` 优先于 `Set.gateId`。
 *
 * @param {Object} rec 评测改进建议。
 * @returns {string} 门禁 ID。
 */
function recommendationGateID(rec) {
  let id = "";
  if (rec.Set != null) {
    [id] = stringFrom(rec.Set, "gateId");
  }
  if (rec.Gate != null && (rec.Gate.ID ?? "").trim() !== "") {
    id = rec.Gate.ID.trim();
  }
  return id;
}

/**
 * 从门禁数组中移除指定 ID 的门禁；未找到时抛出错误。
 *
 * @param {VerificationGate[]} gates 原门禁数组。
 * @param {string} id 目标门禁 ID。
 * @returns {VerificationGate[]} 移除后的门禁数组。
 */
function removeGate(gates, id) {
  const out = [];
  let found = false;
  for (const gate of gates ?? []) {
    if (gate.ID === id) {
      found = true;
      continue;
    }
    out.push(gate);
  }
  if (!found) {
    throw new Error(`gate ${JSON.stringify(id)} not found`);
  }
  return out;
}

/**
 * 向门禁数组新增或按 ID 替换门禁定义，默认 `Mode: "command"`、`Required: true`。
 *
 * @param {VerificationGate[]} gates 原门禁数组。
 * @param {string} id 目标门禁 ID。
 * @param {Object} rec 评测改进建议。
 * @returns {VerificationGate[]} 更新后的门禁数组。
 */
function upsertGate(gates, id, rec) {
  let gate = new VerificationGate({ ID: id, Mode: "command", Required: true });
  if (rec.Gate != null) {
    gate = Object.assign(new VerificationGate(), rec.Gate, { ID: id });
  }
  if (gate.Mode === "") {
    gate.Mode = "command";
  }
  if (gate.OnFailure !== "" && !allowedGateFailure(gate.OnFailure)) {
    throw new Error(`unsupported gate onFailure ${JSON.stringify(gate.OnFailure)}`);
  }
  const list = Array.isArray(gates) ? gates.slice() : [];
  for (let i = 0; i < list.length; i++) {
    if (list[i].ID === id) {
      list[i] = gate;
      return list;
    }
  }
  list.push(gate);
  return list;
}

/**
 * 在工作流节点列表中按 ID 查找节点及其索引。
 *
 * @param {Object} wf 工作流定义对象。
 * @param {string} id 节点 ID。
 * @returns {[WorkflowNode, number, boolean]} `[node, index, found]` 元组。
 */
function findNode(wf, id) {
  id = (id ?? "").trim();
  const nodes = (wf && wf.Nodes) ?? [];
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].ID === id) {
      return [nodes[i], i, true];
    }
  }
  return [new WorkflowNode(), -1, false];
}

/**
 * 从参数映射中解析整数值（兼容数字与整数字符串）。
 *
 * @param {Record<string, any>} set 参数映射。
 * @param {string} key 键名。
 * @returns {[number, boolean]} `[value, ok]` 元组。
 */
function intFrom(set, key) {
  if (!Object.prototype.hasOwnProperty.call(set, key)) {
    return [0, false];
  }
  const raw = set[key];
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return [Math.trunc(raw), true];
  }
  if (typeof raw === "string") {
    const m = /^-?\d+/.exec(raw.trim());
    if (m) {
      return [parseInt(m[0], 10), true];
    }
  }
  return [0, false];
}

/**
 * 从参数映射中提取非空字符串值。
 *
 * @param {Record<string, any>} set 参数映射。
 * @param {string} key 键名。
 * @returns {[string, boolean]} `[value, ok]` 元组。
 */
function stringFrom(set, key) {
  if (!Object.prototype.hasOwnProperty.call(set, key)) {
    return ["", false];
  }
  const raw = set[key];
  if (raw == null) {
    return ["", false];
  }
  const value = String(raw).trim();
  if (value === "" || value === "<nil>") {
    return ["", false];
  }
  return [value, true];
}

/**
 * 校验节点失败策略是否为合法值（`fail` 或 `reject`）。
 *
 * @param {string} v 策略值。
 * @returns {boolean} 是否合法。
 */
function allowedNodeFailure(v) {
  return v === "fail" || v === "reject";
}

/**
 * 校验门禁失败策略是否为合法值（`loop`/`reject`/`fail`/`human`）。
 *
 * @param {string} v 策略值。
 * @returns {boolean} 是否合法。
 */
function allowedGateFailure(v) {
  return v === "loop" || v === "reject" || v === "fail" || v === "human";
}

/**
 * 校验节点重试策略是否为合法值（`targeted_fix`/`full_redo` 或空字符串）。
 *
 * @param {string} v 策略值。
 * @returns {boolean} 是否合法。
 */
function allowedRetry(v) {
  return v === "targeted_fix" || v === "full_redo" || v === "";
}

/**
 * 根据原 ID 与项目 ID 生成克隆后的新 ID（项目为空时追加 `-copy`）。
 *
 * @param {string} base 原实体 ID。
 * @param {string} projectID 目标项目 ID。
 * @returns {string} 克隆后的 ID。
 */
function CloneID(base, projectID) {
  base = (base ?? "").trim();
  projectID = (projectID ?? "").trim();
  if (projectID === "") {
    return base + "-copy";
  }
  return base + "-" + projectID;
}

module.exports = {
  ApplyRecommendation,
  CloneID,
};
