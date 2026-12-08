// facts.js —— 对应 Go 文件：internal/runeval/facts.go
//
// 文件作用与职责边界：
// 从一次 SOP 运行状态（`domain.Run`）中提取结构化评测事实（`BuildFacts`）与可编辑对象目录（`BuildCatalog`）：
// 统计墙钟耗时、节点执行耗时、高频重复/失败工具、错误聚合排行、返工/重试 Ping-Pong 路径，
// 以及按数量截断的压缩遥测事件摘要（最多 400 条），作为 AI 评测模型的结构化输入。
//
// Go 与 JS 语法差异说明：
// - Go 的零值 `time.Time{}` 在 JS 中对应 `null` 或 `getTime() === 0` 的 `Date`；
// - Go 的 `map[string]*T` 译为普通对象 `{}`。

"use strict";

const {
  RunEvalFacts,
  RunEvalNodeFact,
  RunEvalToolRepeat,
  RunEvalErrorFact,
  RunEvalDigestEvent,
  RunEvalCatalog,
  RunEvalCatalogNode,
  RunEvalCatalogAgent,
} = require("../domain/run_eval.js");

const maxDigestEvents = 400;
const maxDigestMessage = 200;
const maxFactInput = 800;
const maxErrorText = 160;
const maxToolRepeats = 12;
const maxErrorFacts = 12;

/**
 * 从运行快照、节点状态、事件与遥测记录中汇总结构化评测事实对象。
 * 使用场景：构造 SOP Run 评测提示词前生成 `facts` 载荷。
 *
 * @param {Object} run 运行状态对象（`domain.Run`）。
 * @param {RunEvalCatalog} catalog 可编辑工作流/角色目录。
 * @returns {RunEvalFacts} 汇总后的评测事实对象。
 */
function BuildFacts(run, catalog) {
  const artifacts = run.Artifacts ?? [];
  const events = run.Events ?? [];
  const telemetry = run.Telemetry ?? [];
  const facts = new RunEvalFacts({
    RunID: run.ID,
    WorkflowID: run.WorkflowID,
    WorkflowName: run.WorkflowSnapshot ? run.WorkflowSnapshot.Name : "",
    Status: run.Status,
    Input: clip(run.Input, maxFactInput),
    ProjectID: run.ExecutionContext ? run.ExecutionContext.ProjectID : "",
    Usage: run.Usage,
    ToolCalls: run.ToolCalls,
    ArtifactCount: artifacts.length,
    EventCount: events.length,
    TelemetryCount: telemetry.length,
    EventTypes: {},
    EditableCatalog: catalog,
  });
  if (facts.ArtifactCount === 0) {
    facts.ArtifactCount = run.ArtifactCount ?? 0;
  }
  facts.WallDurationMs = elapsedMs(run.CreatedAt, run.UpdatedAt);
  const nodeMeta = {};
  for (const node of (run.WorkflowSnapshot && run.WorkflowSnapshot.Nodes) ?? []) {
    nodeMeta[node.ID] = node;
  }
  const artifactCount = {};
  for (const art of artifacts) {
    artifactCount[art.NodeID] = (artifactCount[art.NodeID] ?? 0) + 1;
  }
  const lifecycle = {};
  const verification = {};
  const toolCounts = {};
  const errorCounts = {};
  const digest = [];
  for (const ev of telemetry) {
    switch (ev.Category) {
      case "lifecycle":
        if (ev.Phase === "start" || (ev.Name ?? "").toLowerCase().includes("start")) {
          lifecycle[ev.NodeID] = (lifecycle[ev.NodeID] ?? 0) + 1;
        }
        break;
      case "verification":
        verification[ev.NodeID] = (verification[ev.NodeID] ?? 0) + 1;
        break;
      case "tool":
        bumpToolRepeat(toolCounts, ev);
        break;
      case "error": {
        let text = ev.Message;
        if (ev.Error != null && ev.Error.Message !== "") {
          text = ev.Error.Message;
        }
        bumpError(errorCounts, ev.NodeID, text);
        break;
      }
    }
    if (keepDigest(ev) && digest.length < maxDigestEvents) {
      digest.push(digestEvent(ev));
    }
  }
  for (const ev of events) {
    facts.EventTypes[ev.Type] = (facts.EventTypes[ev.Type] ?? 0) + 1;
    if (ev.Type === "reject" || ev.Type === "retry" || ev.Type === "rework") {
      if (ev.NodeID !== "") {
        facts.PingPong = appendUnique(facts.PingPong, ev.NodeID + ":" + ev.Type);
      }
    }
    if ((ev.Message ?? "").trim() !== "" && (ev.Type === "error" || ev.Type === "failed" || ev.Type === "reject")) {
      bumpError(errorCounts, ev.NodeID, ev.Message);
    }
  }
  for (const id of orderedNodeIDs(run)) {
    const nr = run.Nodes ? run.Nodes[id] : null;
    const meta = nodeMeta[id] ?? {};
    const fact = new RunEvalNodeFact({
      NodeID: id,
      Name: meta.Name ?? "",
      Type: meta.Type ?? "",
      MaxAttempts: meta.MaxAttempts ?? 0,
      MaxReworks: meta.MaxReworks ?? 0,
      Artifacts: artifactCount[id] ?? 0,
      Lifecycle: lifecycle[id] ?? 0,
      Verification: verification[id] ?? 0,
      AgentID: meta.AgentID ?? "",
    });
    if (nr != null) {
      fact.Status = nr.Status;
      fact.Attempt = nr.Attempt;
      fact.ReworkCount = nr.ReworkCount;
      fact.ToolCalls = nr.ToolCalls;
      fact.Usage = nr.Usage;
      fact.Error = clip(nr.Error, maxErrorText);
      fact.DurationMs = elapsedMs(nr.StartedAt, nr.FinishedAt);
      facts.ExecDurationMs += fact.DurationMs;
    }
    facts.Nodes.push(fact);
  }
  facts.ToolRepeats = rankedTools(toolCounts);
  facts.Errors = rankedErrors(errorCounts);
  facts.Digest = digest;
  return facts;
}

/**
 * 计算两个时间点之间的非负毫秒差；开始时间为零时返回 0，结束时间为零时按当前时间计算。
 *
 * @param {Date | string | null} start 开始时间。
 * @param {Date | string | null} end 结束时间。
 * @returns {number} 经过的毫秒数（最小为 0）。
 */
function elapsedMs(start, end) {
  const s = start ? new Date(start) : null;
  if (!s || Number.isNaN(s.getTime()) || s.getTime() <= 0) {
    return 0;
  }
  let e = end ? new Date(end) : null;
  if (!e || Number.isNaN(e.getTime()) || e.getTime() <= 0) {
    e = new Date();
  }
  const ms = e.getTime() - s.getTime();
  return ms < 0 ? 0 : ms;
}

/**
 * 按工作流快照声明顺序返回节点 ID 列表，并将仅存在于运行态的节点追加在尾部。
 *
 * @param {Object} run 运行状态对象（`domain.Run`）。
 * @returns {string[]} 去重后的节点 ID 列表。
 */
function orderedNodeIDs(run) {
  const ids = [];
  const seen = {};
  for (const node of (run.WorkflowSnapshot && run.WorkflowSnapshot.Nodes) ?? []) {
    ids.push(node.ID);
    seen[node.ID] = true;
  }
  for (const id of Object.keys(run.Nodes ?? {})) {
    if (!seen[id]) {
      ids.push(id);
    }
  }
  return ids;
}

/**
 * 判断一条遥测事件是否应保留在压缩摘要中（过滤高频 progress 事件，保留非 progress 关键分类及错误事件）。
 *
 * @param {Object} ev 遥测事件（`domain.TelemetryEvent`）。
 * @returns {boolean} 是否纳入摘要。
 */
function keepDigest(ev) {
  switch (ev.Category) {
    case "lifecycle":
    case "tool":
    case "verification":
    case "error":
    case "usage":
    case "delivery":
    case "sandbox":
      return ev.Phase !== "progress";
    default:
      return ev.Level === "error" || ev.Error != null;
  }
}

/**
 * 将原始遥测事件裁剪转换为评测摘要事件。
 *
 * @param {Object} ev 遥测事件（`domain.TelemetryEvent`）。
 * @returns {RunEvalDigestEvent} 摘要事件对象。
 */
function digestEvent(ev) {
  const item = new RunEvalDigestEvent({
    Sequence: ev.Sequence,
    NodeID: ev.NodeID,
    Category: ev.Category,
    Name: ev.Name,
    Phase: ev.Phase,
    Message: clip(ev.Message, maxDigestMessage),
  });
  if (ev.Timestamp) {
    const d = new Date(ev.Timestamp);
    if (!Number.isNaN(d.getTime()) && d.getTime() > 0) {
      item.Time = d.toISOString();
    }
  }
  if (ev.Tool != null) {
    item.Tool = ev.Tool.Name;
  }
  if (ev.Error != null) {
    item.Error = clip(ev.Error.Message, maxDigestMessage);
  }
  return item;
}

/**
 * 按节点与归一化错误文案累加错误出现次数。
 *
 * @param {Record<string, RunEvalErrorFact>} bag 错误聚合映射。
 * @param {string} nodeID 节点 ID。
 * @param {string} text 错误文本。
 * @returns {void} 无返回值。
 */
function bumpError(bag, nodeID, text) {
  const cleaned = clip((text ?? "").trim().split(/\s+/).filter(Boolean).join(" "), maxErrorText);
  if (cleaned === "") {
    return;
  }
  const key = nodeID + "\x00" + cleaned;
  let item = bag[key];
  if (item == null) {
    item = new RunEvalErrorFact({ NodeID: nodeID, Text: cleaned });
    bag[key] = item;
  }
  item.Count++;
}

/**
 * 按节点与工具名累加工具调用与失败次数。
 *
 * @param {Record<string, RunEvalToolRepeat>} bag 工具调用聚合映射。
 * @param {Object} ev 工具类遥测事件。
 * @returns {void} 无返回值。
 */
function bumpToolRepeat(bag, ev) {
  let name = ev.Name ?? "";
  if (ev.Tool != null && ev.Tool.Name !== "") {
    name = ev.Tool.Name;
  }
  if (name === "") {
    name = "tool";
  }
  const key = ev.NodeID + "\x00" + name;
  let item = bag[key];
  if (item == null) {
    item = new RunEvalToolRepeat({ NodeID: ev.NodeID, Tool: name });
    bag[key] = item;
  }
  if (ev.Phase === "" || ev.Phase === "start" || ev.Phase === "finish") {
    item.Count++;
  }
  if (ev.Error != null || ev.Phase === "error" || ev.Level === "error") {
    item.Failed++;
  }
}

/**
 * 筛选调用次数 >= 3 或失败次数 >= 2 的高频工具，按失败数降序、调用数降序截取前 12 条。
 *
 * @param {Record<string, RunEvalToolRepeat>} bag 工具聚合映射。
 * @returns {RunEvalToolRepeat[]} 排序截断后的工具列表。
 */
function rankedTools(bag) {
  const out = [];
  for (const item of Object.values(bag)) {
    if (item.Count < 3 && item.Failed < 2) {
      continue;
    }
    out.push(item);
  }
  out.sort((a, b) => (a.Failed !== b.Failed ? b.Failed - a.Failed : b.Count - a.Count));
  if (out.length > maxToolRepeats) {
    return out.slice(0, maxToolRepeats);
  }
  return out;
}

/**
 * 将聚合后的错误条目按出现次数降序排序并截取前 12 条。
 *
 * @param {Record<string, RunEvalErrorFact>} bag 错误聚合映射。
 * @returns {RunEvalErrorFact[]} 排序截断后的错误列表。
 */
function rankedErrors(bag) {
  const out = Object.values(bag);
  out.sort((a, b) => b.Count - a.Count);
  if (out.length > maxErrorFacts) {
    return out.slice(0, maxErrorFacts);
  }
  return out;
}

/**
 * 向字符串数组追加不重复元素。
 *
 * @param {string[]} list 原数组。
 * @param {string} value 待追加值。
 * @returns {string[]} 更新后的数组。
 */
function appendUnique(list, value) {
  if (list.includes(value)) {
    return list;
  }
  list.push(value);
  return list;
}

/**
 * 按 Unicode 字符数截断字符串并附省略号 `…`。
 *
 * @param {string} value 原始字符串。
 * @param {number} n 最大字符数。
 * @returns {string} 截断后的字符串。
 */
function clip(value, n) {
  const trimmed = (value ?? "").trim();
  const runes = Array.from(trimmed);
  if (n <= 0 || runes.length <= n) {
    return trimmed;
  }
  return runes.slice(0, n).join("") + "…";
}

/**
 * 构建本次运行关联的可编辑工作流节点与角色摘要目录，供评测模型生成精确补丁建议。
 *
 * @param {Object} run 运行状态对象（`domain.Run`）。
 * @param {function(string): [Object, boolean]} resolveAgent 按角色 ID 解析角色定义的回调函数。
 * @returns {RunEvalCatalog} 可编辑目录对象。
 */
function BuildCatalog(run, resolveAgent) {
  const wf = run.WorkflowSnapshot ?? {};
  const out = new RunEvalCatalog({ WorkflowID: wf.ID ?? "", Generic: Boolean(wf.Generic) });
  const seenAgents = {};
  for (const node of wf.Nodes ?? []) {
    out.Nodes.push(
      new RunEvalCatalogNode({
        ID: node.ID,
        Name: node.Name,
        Type: node.Type,
        AgentID: node.AgentID,
        MaxAttempts: node.MaxAttempts,
        MaxReworks: node.MaxReworks,
        OnFailure: node.OnFailure,
        RetryStrategy: node.RetryStrategy,
      })
    );
    if (!node.AgentID || seenAgents[node.AgentID] || typeof resolveAgent !== "function") {
      continue;
    }
    const [agent, ok] = resolveAgent(node.AgentID);
    if (!ok) {
      continue;
    }
    seenAgents[agent.ID] = true;
    out.Agents.push(
      new RunEvalCatalogAgent({
        ID: agent.ID,
        Name: agent.Name,
        ProjectID: agent.ProjectID,
        Shared: agent.Shared,
        Prompt: clip(agent.Prompt, 400),
        Verification: agent.Verification,
      })
    );
  }
  return out;
}

module.exports = {
  BuildFacts,
  BuildCatalog,
};
