// agent_tool_terminal.js —— 对应 Go 文件：internal/httpapi/agent_tool_terminal.go
//
// 文件作用与职责边界：
// 定义会话级 MCP 网关的三大终态提交工具（`submit_clarification`、`submit_assistant_reply`、`submit_notification_report`）
// 的描述符、动态 JSON Schema 生成与严格参数校验解析器（含载荷 256KB 上限、问题/选项规范化与草稿批量校验）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `DisallowUnknownFields` 严格未知字段检查在 `parseSubmitNotificationReportArgs` 中通过允许键集合校验实现；
// - Go 的 `(值, error)` 译为成功返回值、失败 `throw Error`。

"use strict";

const { ClarificationQuestion } = require("../domain/issue.js");
const { AINotificationContent } = require("../domain/notification_template.js");
const {
  agentToolDescriptor,
} = require("./agent_tool_catalog.js");
const {
  AgentToolClarify,
  AgentToolAssistant,
  AgentToolReport,
} = require("./agent_tool_session.js");

const agentToolMaxQuestions = 12;
const agentToolMaxOptions = 10;
const agentToolMaxQuestionLen = 500;
const agentToolMaxOptionLen = 200;
const agentToolMaxSummaryLen = 4000;
const agentToolMaxMessageLen = 20000;
const agentToolMaxPayload = 256 << 10;

const submitClarificationTool = "submit_clarification";
const submitAssistantReplyTool = "submit_assistant_reply";
const submitNotificationReportTool = "submit_notification_report";

/**
 * 按会话工具模式与审批执行模式返回对应的终态提交工具描述符列表。
 *
 * @param {string} mode 会话工具模式（`AgentToolMode`）。
 * @param {Object} exec 审批执行模式（`assistantExecMode`）。
 * @returns {agentToolDescriptor[] | null} 终态工具描述符数组或 `null`。
 */
function terminalToolDescriptors(mode, exec) {
  switch (mode) {
    case AgentToolReport: {
      const schema = Buffer.from(
        JSON.stringify({
          type: "object",
          additionalProperties: false,
          required: ["body"],
          properties: {
            title: { type: "string", maxLength: 200 },
            summary: { type: "string", maxLength: 4000 },
            body: { type: "string", minLength: 1, maxLength: 20000 },
          },
        }),
        "utf8"
      );
      return [
        new agentToolDescriptor({
          Name: submitNotificationReportTool,
          Description:
            "提交本次 SOP 的整体成果报告。body 必填，可使用 Markdown；只汇总已提供的资料。校验失败时修正参数重新提交，成功后本轮结束。",
          InputSchema: schema,
          Kind: "terminal",
          Terminal: true,
          UpstreamName: submitNotificationReportTool,
        }),
      ];
    }
    case AgentToolClarify:
      return [
        new agentToolDescriptor({
          Name: submitClarificationTool,
          Description:
            "调用本工具提交本轮澄清结论。ready=true 时提供 summary；否则必须提供具体问题，不能只在 summary 里描述缺口。选择题提供至少两个不同的 options；需要用户填写路径、数量等内容时设 freeText=true、options=[]。校验失败时修正参数重新调用，提交成功才结束本轮。",
          InputSchema: Buffer.from(JSON.stringify(submitClarificationSchema()), "utf8"),
          Kind: "terminal",
          Terminal: true,
          UpstreamName: submitClarificationTool,
        }),
      ];
    case AgentToolAssistant:
      return [
        new agentToolDescriptor({
          Name: submitAssistantReplyTool,
          Description: submitAssistantReplyDescription(exec),
          InputSchema: Buffer.from(JSON.stringify(submitAssistantReplySchema(exec)), "utf8"),
          Kind: "terminal",
          Terminal: true,
          UpstreamName: submitAssistantReplyTool,
        }),
      ];
    default:
      return null;
  }
}

/**
 * 根据审批执行模式生成 `submit_assistant_reply` 工具说明，引导模型正确选择直连写入或草稿提交。
 *
 * @param {Object} exec 审批执行模式（`assistantExecMode`）。
 * @returns {string} 工具中文说明文案。
 */
function submitAssistantReplyDescription(exec) {
  if (exec && exec.ReviewWrites) {
    return "本工具仅用于提交待确认写入草稿，成功后立即结束本轮。当前为帮我批准模式，平台写入工具直接调用并由独立 AI 审查后直接决定放行或拒绝，无需人工审批；不要调用本工具，完成操作或收到拒绝后直接用自然语言向用户汇总结果或说明原因。";
  }
  if (exec && exec.AutoWrite && !exec.ConfirmDangerous) {
    return "本工具仅用于提交待确认写入草稿，成功后立即结束本轮。当前为完全权限模式，平台写入工具已授权直接调用执行；完成全部操作后用自然语言汇总实际结果，不要调用本工具，不接受空 drafts 或进度占位回复。";
  }
  if (exec && exec.AutoWrite && exec.ConfirmDangerous) {
    return "仅用本工具提交待确认写入草稿，成功后立即结束本轮。保存类平台写入工具直接调用即生效；只有被平台拦截的危险写入（删除/发布/派发/启动）才放入 drafts（每轮最多 1 个，附完整参数，删除类需先自查引用并携带目标 id）供用户确认。message 汇总实际结果和待确认操作。不接受空 drafts 或进度占位回复；其余情况用自然语言回复并继续完成用户请求。";
  }
  return "仅用本工具提交待确认写入草稿，成功后立即结束本轮。需要写入平台时把操作放入 drafts（每轮最多 1 个草稿，提交删除类操作前先用只读工具检查引用依赖），用户确认后才会执行。message 说明实际查询结果和待确认操作。不接受空 drafts 或进度占位回复；普通问答和只读查询用自然语言回复。提交草稿前用 workbench_tool_schema 查询该操作的准确参数，并提供 body/path/query 包装。";
}

/**
 * 构造 `submit_clarification` 工具的 JSON Schema。
 *
 * @returns {Record<string, any>} JSON Schema 对象。
 */
function submitClarificationSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["summary", "questions", "ready"],
    properties: {
      summary: { type: "string", description: "面向用户的简短分析结论" },
      questions: {
        type: "array",
        maxItems: agentToolMaxQuestions,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "question", "options", "multiSelect"],
          properties: {
            id: { type: "string", minLength: 1 },
            question: { type: "string", minLength: 1 },
            options: { type: "array", items: { type: "string", minLength: 1 }, maxItems: agentToolMaxOptions },
            multiSelect: { type: "boolean" },
            freeText: {
              type: "boolean",
              description: "开放填写题设为 true 且 options=[]；默认是选择题，options 至少提供两个不同的可操作选项",
            },
          },
        },
      },
      ready: { type: "boolean", description: "本需求自身的范围已经足够开工时为 true，并在 summary 给出澄清结论" },
    },
  };
}

/**
 * 构造 `submit_assistant_reply` 工具的 JSON Schema（非自动写入模式下包含 SOP `proposal` 字段）。
 *
 * @param {Object} exec 审批执行模式（`assistantExecMode`）。
 * @returns {Record<string, any>} JSON Schema 对象。
 */
function submitAssistantReplySchema(exec) {
  const { assistantMaxBatch } = require("./assistant_write.js"); // 尚未转写
  const { assistantProposalSchema } = require("./assistant_proposals.js"); // 尚未转写
  const names = assistantWriteToolNameList();
  const toolSchema = {
    type: "string",
    description: "必填：本草稿要执行的写入工具名称，如 issues_save、issues_dispatch；不要省略，不带 mcp__ 前缀",
  };
  if (names.length > 0) {
    toolSchema.enum = names.concat(["assistant_tasks_save"]);
  }
  const draft = {
    tool: toolSchema,
    path: { type: "object" },
    query: { type: "object" },
    body: {},
  };
  if (!exec || !exec.AutoWrite) {
    draft.proposal = assistantProposalSchema();
  }
  return {
    type: "object",
    additionalProperties: false,
    required: ["message", "drafts"],
    properties: {
      message: { type: "string", description: "展示给用户的 Markdown 文本" },
      drafts: {
        type: "array",
        minItems: 1,
        maxItems: assistantMaxBatch,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["tool"],
          properties: draft,
        },
      },
    },
  };
}

/**
 * 返回全部平台写入工具名列表。
 *
 * @returns {string[]} 平台写入操作名数组。
 */
function assistantWriteToolNameList() {
  const { assistantWriteOperations } = require("./assistant_write.js"); // 尚未转写
  return Object.keys(assistantWriteOperations ?? {});
}

/**
 * 解析并校验 `submit_clarification` 工具入参。
 *
 * @param {Buffer | string} raw 原始 JSON 参数。
 * @returns {Object} 校验后的 `clarifyModelResult` 对象。
 */
function parseSubmitClarificationArgs(raw) {
  const { clarifyModelResult } = require("./clarify_session.js"); // 尚未转写
  rejectOversizedAgentToolPayload(raw);
  if (jsonHasKey(raw, "mcpCalls")) {
    throw new Error("submit_clarification 不接受 mcpCalls");
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? ""));
  } catch (err) {
    throw new Error(`submit_clarification 参数无效: ${err.message}`, { cause: err });
  }
  let summary = (payload.summary ?? "").trim();
  const summaryRunes = Array.from(summary);
  if (summaryRunes.length > agentToolMaxSummaryLen) {
    summary = summaryRunes.slice(0, agentToolMaxSummaryLen).join("");
  }
  const questions = sanitizeClarificationQuestions(
    (payload.questions ?? []).map((q) => new ClarificationQuestion(q))
  );
  const result = new clarifyModelResult({
    Summary: summary,
    Questions: questions,
    Ready: Boolean(payload.ready),
  });
  validateSubmitClarification(result);
  result.raw = {
    summary: result.Summary,
    questions: result.Questions,
    ready: result.Ready,
  };
  return result;
}

/**
 * 校验澄清结论的完整性（`ready=true` 需非空 `summary`；`ready=false` 需有效问题及选项约束）。
 *
 * @param {Object} result 澄清结果对象（`clarifyModelResult`）。
 * @returns {void} 无返回值；不合规时抛出错误。
 */
function validateSubmitClarification(result) {
  if ((result.Summary ?? "").trim() !== "") {
    if (result.Ready) {
      return;
    }
  } else if (result.Ready) {
    throw new Error("ready 结论缺少 summary");
  }
  if (!result.Questions || result.Questions.length === 0) {
    throw new Error(
      "ready=false 时 questions 至少需要一个具体问题，不能只提交 summary。请补齐问题及选项后重新调用 submit_clarification；开放填写题使用 freeText=true、options=[]"
    );
  }
  const seen = {};
  for (const q of result.Questions) {
    const id = (q.ID ?? "").trim();
    if (id === "") {
      throw new Error("问题缺少 id");
    }
    if (seen[id]) {
      throw new Error(`问题 id 重复: ${id}`);
    }
    seen[id] = true;
    if ((q.Question ?? "").trim() === "") {
      throw new Error("问题文本为空");
    }
    if (Array.from(q.Question).length > agentToolMaxQuestionLen) {
      throw new Error("问题过长");
    }
    if ((q.Options ?? []).length > agentToolMaxOptions) {
      throw new Error("单个问题选项过多");
    }
    if (q.FreeText) {
      if ((q.Options ?? []).length !== 0 || q.MultiSelect) {
        throw new Error(`问题 ${id}：freeText=true 的填写题应使用 options=[]、multiSelect=false`);
      }
    } else {
      const options = {};
      for (const rawOpt of q.Options ?? []) {
        const option = (rawOpt ?? "").trim();
        if (option !== "") {
          options[option] = true;
        }
      }
      if (Object.keys(options).length < 2) {
        throw new Error(
          `问题 ${id}：选择题 options 至少需要两个不同的选项，请补齐后重新调用 submit_clarification；开放填写题使用 freeText=true、options=[]`
        );
      }
    }
  }
  if (result.Questions.length > agentToolMaxQuestions) {
    throw new Error(`问题数量超过 ${agentToolMaxQuestions}`);
  }
}

/**
 * 清洗澄清问题列表：去空白、截断超长选项并过滤全空条目。
 *
 * @param {ClarificationQuestion[]} input 原始问题数组。
 * @returns {ClarificationQuestion[]} 清洗后的问题数组。
 */
function sanitizeClarificationQuestions(input) {
  const out = [];
  for (const q of input ?? []) {
    q.ID = (q.ID ?? "").trim();
    q.Question = (q.Question ?? "").trim();
    const opts = [];
    for (const rawOpt of q.Options ?? []) {
      let opt = (rawOpt ?? "").trim();
      if (opt === "") {
        continue;
      }
      const runes = Array.from(opt);
      if (runes.length > agentToolMaxOptionLen) {
        opt = runes.slice(0, agentToolMaxOptionLen).join("");
      }
      opts.push(opt);
    }
    q.Options = opts;
    if (q.ID === "" && q.Question === "" && q.Options.length === 0) {
      continue;
    }
    out.push(q);
  }
  return out;
}

/**
 * 解析并校验 `submit_assistant_reply` 工具入参（含草稿批量限制与逐条草稿校验）。
 *
 * @param {Buffer | string} raw 原始 JSON 参数。
 * @param {string} projectID 当前项目 ID。
 * @returns {Object} 校验后的 `assistantReply` 对象。
 */
function parseSubmitAssistantReplyArgs(raw, projectID) {
  const { assistantReply, assistantDraft } = require("./assistant.js");
  const { validateAssistantBatch, validateAssistantDraft } = require("./assistant_write.js"); // 尚未转写
  rejectOversizedAgentToolPayload(raw);
  let parsed;
  try {
    parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? ""));
  } catch (err) {
    throw new Error(`submit_assistant_reply 参数无效: ${err.message}`, { cause: err });
  }
  if (jsonHasKey(raw, "lookups") || jsonHasKey(raw, "mcpCalls")) {
    throw new Error("submit_assistant_reply 不接受 lookups 或 mcpCalls");
  }
  const payload = new assistantReply({
    Message: (parsed.message ?? "").trim(),
    Drafts: Array.isArray(parsed.drafts) ? parsed.drafts.map((d) => new assistantDraft(d)) : [],
  });
  if (payload.Message === "") {
    throw new Error("message 不能为空");
  }
  const msgRunes = Array.from(payload.Message);
  if (msgRunes.length > agentToolMaxMessageLen) {
    payload.Message = msgRunes.slice(0, agentToolMaxMessageLen).join("");
  }
  validateAssistantBatch(payload);
  for (let i = 0; i < payload.Drafts.length; i++) {
    validateAssistantDraft(payload.Drafts[i], projectID);
  }
  return payload;
}

/**
 * 检查原始 JSON 对象顶层是否包含指定键名。
 *
 * @param {Buffer | string} raw 原始 JSON 数据。
 * @param {string} key 目标键名。
 * @returns {boolean} 是否包含该键。
 */
function jsonHasKey(raw, key) {
  try {
    const obj = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? ""));
    return obj != null && typeof obj === "object" && !Array.isArray(obj) && Object.prototype.hasOwnProperty.call(obj, key);
  } catch (_err) {
    return false;
  }
}

/**
 * 拒绝超过 256KB 上限的工具入参载荷。
 *
 * @param {Buffer | string} raw 原始 JSON 数据。
 * @returns {void} 无返回值；超限时抛出错误。
 */
function rejectOversizedAgentToolPayload(raw) {
  const len = Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(String(raw ?? ""), "utf8");
  if (len > agentToolMaxPayload) {
    throw new Error("工具参数过大");
  }
}

/**
 * 严格解析并校验 `submit_notification_report` 工具入参（禁止未知字段、强制 `body` 非空与长度上限）。
 *
 * @param {Buffer | string} raw 原始 JSON 参数。
 * @returns {AINotificationContent} 校验后的整体通知报告对象。
 */
function parseSubmitNotificationReportArgs(raw) {
  rejectOversizedAgentToolPayload(raw);
  let parsed;
  try {
    parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? ""));
  } catch (_err) {
    throw new Error("报告参数无效");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("报告参数无效");
  }
  const allowedKeys = { title: true, summary: true, body: true };
  for (const key of Object.keys(parsed)) {
    if (!allowedKeys[key]) {
      throw new Error("报告参数无效");
    }
  }
  const report = new AINotificationContent({
    Title: String(parsed.title ?? "").trim(),
    Summary: String(parsed.summary ?? "").trim(),
    Body: String(parsed.body ?? "").trim(),
  });
  if (report.Body === "") {
    throw new Error("body 不能为空，请填写整体报告后重新提交");
  }
  if (
    Array.from(report.Title).length > 200 ||
    Array.from(report.Summary).length > 4000 ||
    Array.from(report.Body).length > 20000
  ) {
    throw new Error("报告超过长度限制：title 200、summary 4000、body 20000 字符");
  }
  return report;
}

module.exports = {
  agentToolMaxQuestions,
  agentToolMaxOptions,
  agentToolMaxQuestionLen,
  agentToolMaxOptionLen,
  agentToolMaxSummaryLen,
  agentToolMaxMessageLen,
  agentToolMaxPayload,
  submitClarificationTool,
  submitAssistantReplyTool,
  submitNotificationReportTool,
  terminalToolDescriptors,
  submitAssistantReplyDescription,
  submitClarificationSchema,
  submitAssistantReplySchema,
  assistantWriteToolNameList,
  parseSubmitClarificationArgs,
  validateSubmitClarification,
  sanitizeClarificationQuestions,
  parseSubmitAssistantReplyArgs,
  jsonHasKey,
  rejectOversizedAgentToolPayload,
  parseSubmitNotificationReportArgs,
};
