// prompt.js —— 对应 Go 文件：internal/runeval/prompt.go
//
// 文件作用与职责边界：
// 负责 SOP Run 评测提示词组装（`BuildPrompt`）与模型 JSON 输出解析打分（`ParseModelResult`）：
// 根据生效评测策略生成带维度权重说明的系统提示词和包含结构化 `facts` 的用户提示词，
// 从模型输出（支持 Markdown 代码块包裹）提取 JSON，校验摘要与维度分并规范化改进建议列表。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(system, user string)` 双返回值译为返回 `[system, user]` 元组；
// - Go 的 `(domain.RunEvalResult, error)` 译为成功返回 `RunEvalResult`、失败 `throw Error`。

"use strict";

const {
  EffectiveRunEvalPolicy,
  ScoreRunEvalDimensions,
  NormalizeRunEvalAction,
  RunEvalResult,
  RunEvalRecommendation,
  RunEvalRecPending,
} = require("../domain/run_eval.js");

/**
 * 按生效评测策略与运行事实拼装评测模型的系统提示词与用户提示词。
 *
 * @param {Object} policy 评测策略（`domain.RunEvalPolicy`）。
 * @param {Object} facts 结构化运行事实（`domain.RunEvalFacts`）。
 * @returns {[string, string]} `[system, user]` 提示词元组。
 */
function BuildPrompt(policy, facts) {
  policy = EffectiveRunEvalPolicy(policy);
  let b = "";
  b += "你是 AgentFlow 的 SOP Run 评测员。根据提供的结构化 facts 和压缩 trace digest，按平台规则给这次 run 打分，并给出可落地的改进建议。\n";
  b += "只输出一个 JSON 对象，不要 Markdown。字段：\n";
  b += '{"dimensions":{';
  for (let i = 0; i < (policy.Dimensions ?? []).length; i++) {
    const dim = policy.Dimensions[i];
    if (i > 0) {
      b += ",";
    }
    b += `"${dim.ID}":0`;
  }
  b += '},"findings":[{"severity":"warn","dimension":"control","nodeId":"","ruleId":"","message":"","evidence":""}],"summary":"","recommendations":[]}\n';
  b += "规则：\n";
  b += `- 准入线 ${policy.Threshold} 分。dimensions 每维填写 0-100 的整数，必须覆盖全部维度。总分由服务端按权重计算。\n`;
  b += "- findings 用中文，指向具体 nodeId 和 digest seq / event。severity 只能是 info/warn/error。\n";
  b += "- summary 必须包含这次 run 的质量结论，以及如果没有可应用补丁时应该怎么改。\n";
  b += "- recommendations 可为空。可应用时 action 只能是：update_node、upsert_gate、remove_gate、append_task_prompt（追加到角色 prompt）。\n";
  b += "- target 为 workflow 或 agent。改节点重试用 update_node + set.maxAttempts/maxReworks/onFailure/retryStrategy。\n";
  b += "- 门禁只属于角色；改门禁用 target=agent + upsert_gate/remove_gate，并给 gate.id 和 targetId。\n";
  b += "- 不要整份重写 SOP 或角色，不要改边或删节点。\n";
  b += "评分维度：\n";
  for (const dim of policy.Dimensions ?? []) {
    b += `- ${dim.ID}（${dim.Name}，权重 ${dim.Weight}）：${dim.Question}\n`;
  }
  const raw = JSON.stringify(facts);
  return [b, "评测这次 SOP run。facts=" + raw];
}

/**
 * 解析评测模型返回的原始输出文本，按策略计算加权总分并规范化建议列表。
 *
 * @param {string} raw 模型原始输出文本。
 * @param {Object} policy 评测策略（`domain.RunEvalPolicy`）。
 * @returns {RunEvalResult} 校验打分后的评测结果对象。
 */
function ParseModelResult(raw, policy) {
  policy = EffectiveRunEvalPolicy(policy);
  const body = extractJSONObject(raw);
  if (body === "") {
    throw new Error("model did not return JSON");
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (err) {
    throw new Error(`invalid eval JSON: ${err.message}`, { cause: err });
  }
  if (!parsed || (parsed.summary ?? "").trim() === "") {
    throw new Error("eval summary is required");
  }
  const [score, dims] = ScoreRunEvalDimensions(policy, parsed.dimensions ?? {});
  const recs = [];
  const rawRecs = Array.isArray(parsed.recommendations) ? parsed.recommendations : [];
  for (let i = 0; i < rawRecs.length; i++) {
    const rec = normalizeRecommendation(Object.assign(new RunEvalRecommendation(), rawRecs[i]), i);
    recs.push(rec);
  }
  return new RunEvalResult({
    Score: score,
    Passed: score >= policy.Threshold,
    Dimensions: dims,
    Findings: Array.isArray(parsed.findings) ? parsed.findings : [],
    Summary: parsed.summary.trim(),
    Recommendations: recs,
  });
}

/**
 * 补齐单条评测建议的默认 ID、状态与目标类型（`workflow`/`agent`）。
 *
 * @param {RunEvalRecommendation} rec 建议对象。
 * @param {number} index 建议在列表中的下标。
 * @returns {RunEvalRecommendation} 规范化后的建议对象。
 */
function normalizeRecommendation(rec, index) {
  if ((rec.ID ?? "").trim() === "") {
    rec.ID = `rec-${index + 1}`;
  }
  rec.Target = (rec.Target ?? "").trim().toLowerCase();
  rec.Action = (rec.Action ?? "").trim();
  if (rec.Status === "") {
    rec.Status = RunEvalRecPending;
  }
  if (rec.Target === "") {
    if (NormalizeRunEvalAction("", rec.Action).startsWith("agent.")) {
      rec.Target = "agent";
    } else if (rec.NodeID !== "" || rec.Gate != null) {
      rec.Target = "workflow";
    }
  }
  return rec;
}

/**
 * 从模型输出文本中剥离 Markdown 代码围栏并提取最外层 `{...}` JSON 对象片段。
 *
 * @param {string} raw 模型原始输出。
 * @returns {string} 提取出的 JSON 对象字符串；未找到时返回空字符串。
 */
function extractJSONObject(raw) {
  raw = (raw ?? "").trim();
  if (raw === "") {
    return "";
  }
  if (raw.startsWith("```")) {
    if (raw.startsWith("```json")) {
      raw = raw.slice("```json".length);
    } else if (raw.startsWith("```JSON")) {
      raw = raw.slice("```JSON".length);
    } else {
      raw = raw.slice(3);
    }
    const i = raw.lastIndexOf("```");
    if (i >= 0) {
      raw = raw.slice(0, i);
    }
    raw = raw.trim();
  }
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return "";
  }
  return raw.slice(start, end + 1);
}

module.exports = {
  BuildPrompt,
  ParseModelResult,
};
