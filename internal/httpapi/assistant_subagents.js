"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_subagents.go
 * 职责边界：解析并渲染主助手在对话中可派发的角色子代理（roleSubagent）定义文件、
 * 向会话 CLI HOME 同步技能与子代理 Markdown 资产、标注子代理活动事件，并在工作区派发结束后收集角色声明的交付物。
 */

const fs = require("fs");
const path = require("path");
const { posix } = require("path");
const { SkillName } = require("../runtime/skill_tree.js");
const { WriteInertSkillTree, WriteSkillTree } = require("../runtime/skill_tree.js");
const { InertCLIText } = require("../runtime/inert_text.js");
const { RemoveConversationSkillLinks } = require("../runtime/conversation_assets.js");
const { IsAgentCLI, AgentCLIPi, AgentCLIAntigravity } = require("../runtime/agent_cli.js");
const { submitAssistantReplyTool } = require("./agent_tool_terminal.js");
const { writeConversationAttachments } = require("./assistant_conversation_attachments.js");
const { assistantEngineConfigDir } = require("./assistant_engine_cli.js");
const { assistantModelEngine } = require("./assistant_engines.js");
const { assistantStreamEvent } = require("./assistant_stream.js");

const roleSubagentUnsafe = /[^a-z0-9]+/g;
const rolePromptPlaceholder = /\{\{[^{}]+\}\}/g;
const roleDeliverableKey = Symbol("roleDeliverableKey");

const subagentBlockedTools = [
  "mcp__agentflow_session__" + submitAssistantReplyTool,
  "mcp__agentflow_session__workbench_workspace_open",
];

const subagentChatNotes = `## 在对话里工作

- 这是对话里的派发，不是 SOP 节点：以 Main Bot 交给你的任务为准。角色定义里要求的交付物文件照常写到工作区根目录下对应的路径（如 archive.md），你结束后平台会自动收集并展示给用户，不用再附加；只有 Main Bot 的任务明确说不要写文件时才不写。产物校验脚本、门禁命令和 {{…}} 输入输出是 SOP 节点才有的，对话里不适用。
- 当前是平台模式，CLI 在会话绑定机器的缓存目录内运行，不能在这里搜索或修改项目代码。需要读写代码或跑命令时请向 Main Bot 汇报，让它先打开工作区并交接模式，再派发编程任务。你不能打开或切换工作区（workbench_workspace_open 对你不可用），也不能切换运行模式。SOP 执行中的文件只能由 Main Bot 查看。
- 写操作被拒绝、提示需要用户确认或放入 drafts 时，不要自己提交回复或草稿：在汇报里写明要做的操作和完整参数，由 Main Bot 交给用户确认。

`;

/**
 * 角色子代理及其绑定的规则与技能集合。
 */
class roleSubagent {
  /**
   * 构造角色子代理对象。
   * @param {object} [init={}] 初始字段（Role、Rules、Skills、SkillFiles）。
   */
  constructor(init = {}) {
    this.Role = init.Role || {};
    this.Rules = Array.isArray(init.Rules) ? init.Rules : [];
    this.Skills = Array.isArray(init.Skills) ? init.Skills : [];
    this.SkillFiles = init.SkillFiles || null;
  }
}

/**
 * 解析指定角色在项目下绑定的规则与技能资产（不挂载 stdio MCP）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} role 角色定义（domain.AgentDefinition）。
 * @param {string} projectID 项目 ID。
 * @param {number} userID 当前用户 ID。
 * @returns {roleSubagent} 解析后的角色子代理对象。
 */
function resolveRoleSubagent(role, projectID, userID) {
  const out = new roleSubagent({ Role: role });
  if (!this.engine) {
    return out;
  }
  const assets = this.engine.RoleAssets(role, projectID, userID);
  const bound = {};
  for (const id of role.Rules || []) {
    bound[id] = true;
  }
  for (const rule of (assets && assets.Rules) || []) {
    if (bound[rule.ID]) {
      out.Rules.push(rule);
    }
  }
  out.Skills = (assets && assets.Skills) || [];
  out.SkillFiles = (assets && assets.SkillFiles) || null;
  return out;
}

/**
 * 将角色 ID 规范化为 CLI 子代理名称（`role-<slug>`）。
 * @param {string} id 角色 ID。
 * @returns {string} 子代理类型名。
 */
function roleSubagentName(id) {
  const name = String(id || "").toLowerCase().replace(roleSubagentUnsafe, "-").replace(/^-+|-+$/g, "");
  return "role-" + name;
}

/**
 * 以平台模式渲染角色子代理 Markdown 定义文件。
 * @param {roleSubagent} item 角色子代理对象。
 * @returns {string} Markdown 文件内容。
 */
function roleAgentFile(item) {
  return renderRoleAgentFile(item, false);
}

/**
 * 渲染角色子代理定义文件（YAML frontmatter + 引导说明 + 角色 Prompt 与规则）。
 * @param {roleSubagent} item 角色子代理对象。
 * @param {boolean} workspace 是否为工作区模式（非工作区模式会转义 CLI 惰性文本）。
 * @returns {string} 渲染后的定义文本。
 */
function renderRoleAgentFile(item, workspace) {
  const role = item.Role;
  const description = (role.Description || "").trim() || role.Name;
  let out = `---\nname: ${roleSubagentName(role.ID)}\n`;
  out += `description: ${JSON.stringify(`角色「${role.Name}」：${description}`)}\n`;
  out += "disallowedTools:\n";
  for (const tool of subagentBlockedTools) {
    out += `  - ${tool}\n`;
  }
  if (item.Skills && item.Skills.length > 0) {
    out += "skills:\n";
    for (const skill of item.Skills) {
      out += `  - ${SkillName(skill.ID)}\n`;
    }
  }
  out += "---\n";
  out += `你是「${role.Name}」，由 Main Bot 派发来完成一项任务。按以下角色定义工作，完成后简要汇报做了什么、改了哪些文件、结果如何；做不到时如实说明原因。\n\n`;
  out += subagentChatNotes;
  out += subagentRolePrompt(role.Prompt) + subagentRules(item.Rules) + "\n";
  if (workspace) {
    return out;
  }
  return InertCLIText(out);
}

/**
 * 若流式事件属于角色子代理派发，为其补充中文角色名（Role 字段）。
 * @param {object} event 流式事件对象。
 * @param {roleSubagent[]} roles 本轮可用角色列表。
 * @returns {object} 更新后的事件对象。
 */
function labelRoleSubagent(event, roles) {
  if (!event.Subagent) {
    return event;
  }
  for (const role of roles || []) {
    if (roleSubagentName(role.Role.ID) === event.Subagent) {
      event.Role = role.Role.Name;
      break;
    }
  }
  return event;
}

/**
 * 扫描历史消息活动日志，建立子代理类型名到最近一次成功派发的 AgentID 映射，便于后续续接。
 * @param {object[]} messages 会话消息数组。
 * @returns {object} `subagentType -> agentID` 映射对象。
 */
function roleAgentIDs(messages) {
  const out = {};
  for (const message of messages || []) {
    const types = {};
    for (const event of message.Activity || []) {
      if (event.Kind === "tool" && event.Subagent !== "" && event.ID !== "") {
        types[event.ID] = event.Subagent;
      }
      if (event.Kind === "toolDone" && event.AgentID !== "" && !event.Failed) {
        const kind = types[event.ID];
        if (kind) {
          out[kind] = event.AgentID;
        }
      }
    }
  }
  return out;
}

/**
 * 按优先级降序渲染角色绑定的规则列表 Markdown。
 * @param {object[]} rules 规则定义数组。
 * @returns {string} Rules 段落文本。
 */
function subagentRules(rules) {
  if (!rules || rules.length === 0) {
    return "";
  }
  const sorted = [...rules].sort((a, b) => (b.Priority || 0) - (a.Priority || 0));
  let out = "\n\n## Rules";
  for (const rule of sorted) {
    out += `\n\n### ${rule.Name}\n${rule.Content}`;
  }
  return out;
}

/**
 * 将角色 Prompt 中的运行时模板占位符（`{{...}}`）替换为中文提示。
 * @param {string} prompt 原始角色 Prompt。
 * @returns {string} 替换后的 Prompt 文本。
 */
function subagentRolePrompt(prompt) {
  return (prompt || "").trim().replace(rolePromptPlaceholder, "（运行时提供）");
}

/**
 * 每轮重写会话 CLI HOME 下的附件、技能目录（含项目/角色/提及/共享技能）与角色子代理定义文件。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {string} root 会话工作根目录。
 * @param {object} req 请求对象（assistantRequest）。
 * @param {Function|null} reportSkillLinks 符号链接移除告警回调。
 * @returns {void} 无返回值；写入失败时抛出错误。
 */
function writeConversationAssets(root, req, reportSkillLinks) {
  const removed = RemoveConversationSkillLinks(root);
  if (removed && removed.length > 0 && typeof reportSkillLinks === "function") {
    reportSkillLinks(removed);
  }
  writeConversationAttachments(root, req);
  const skills = [];
  const files = {};
  const seen = {};
  const add = (skill, contents) => {
    if (seen[skill.ID]) {
      return;
    }
    seen[skill.ID] = true;
    skills.push(skill);
    if (contents && Object.keys(contents).length > 0) {
      files[skill.ID] = contents;
    }
  };
  const project = (req.ProjectID || "").trim();
  const load = (skill) => {
    let contents = null;
    if (skill.FileRefs && skill.FileRefs.length > 0) {
      contents = this.repo.SkillFileContents(skill.ID);
    }
    add(skill, contents);
  };
  const shared = [];
  for (const skill of this.repo.Skills() || []) {
    if (project !== "" && skill.ProjectID === project) {
      load(skill);
    } else if (skill.Shared) {
      shared.push(skill);
    }
  }
  for (const role of req.roles || []) {
    for (const skill of role.Skills || []) {
      add(skill, role.SkillFiles && role.SkillFiles[skill.ID]);
    }
  }
  for (const skill of req.skills || []) {
    load(skill);
  }
  shared.sort((a, b) => (a.ID < b.ID ? -1 : a.ID > b.ID ? 1 : 0));
  for (const skill of shared) {
    if (seen[skill.ID]) {
      continue;
    }
    let contents = null;
    const [data, ok] = this.repo.SkillFileContent(skill.ID, "SKILL.md");
    if (ok) {
      contents = { "SKILL.md": data };
    }
    add({ ...skill, Files: null, FileRefs: null }, contents);
  }
  const [engine] = assistantModelEngine(req.Model);
  let home = path.join(root, "home", assistantEngineConfigDir(engine));
  if (IsAgentCLI(engine)) {
    home = path.join(root, "home", ".agents");
  }
  if (engine === AgentCLIPi) {
    home = path.join(root, "home", ".pi", "agent");
  }
  if (engine === AgentCLIAntigravity) {
    home = path.join(root, "home", ".gemini", "config");
  }
  const writer = req.workspaceMode ? WriteSkillTree : WriteInertSkillTree;
  writer(path.join(home, "skills"), skills, files);
  const agentsDir = path.join(home, "agents");
  fs.rmSync(agentsDir, { recursive: true, force: true });
  if (!req.roles || req.roles.length === 0) {
    return;
  }
  fs.mkdirSync(agentsDir, { recursive: true, mode: 0o755 });
  for (const role of req.roles) {
    const name = roleSubagentName(role.Role.ID);
    fs.writeFileSync(path.join(agentsDir, name + ".md"), conversationRoleAgentFile(role, req.workspaceMode), { mode: 0o644 });
  }
}

/**
 * 在工作区角色子代理派发结束后，按角色 ArtifactOutputs 声明收集交付物并生成活动步骤事件。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} ctx 上下文。
 * @param {object} s 工具会话（AgentToolSession）。
 * @param {string} dispatchID 派发调用 ID。
 * @param {string} subagent 子代理类型名。
 * @param {roleSubagent[]} roles 角色列表。
 * @returns {object[]|null} 生成的交付物工具步骤事件数组。
 */
function collectRoleDeliverables(ctx, s, dispatchID, subagent, roles) {
  const { agentToolGateway } = require("./agent_tool_gateway.js"); // 尚未转写的同包文件，保留未来路径
  const { workspaceAttachInternal } = require("./space_artifacts.js"); // 尚未转写 // 尚未转写的同包文件，保留未来路径
  if (!s || dispatchID === "" || subagent === "" || s.workspaceRun() === "") {
    return null;
  }
  let role = null;
  for (const item of roles || []) {
    if (roleSubagentName(item.Role.ID) === subagent) {
      role = item.Role;
      break;
    }
  }
  if (!role || !role.ArtifactOutputs || role.ArtifactOutputs.length === 0) {
    return null;
  }
  const gateway = new agentToolGateway({ deps: this.deps });
  const nextCtx = { ...(ctx || {}), [roleDeliverableKey]: true };
  const out = [];
  for (let i = 0; i < role.ArtifactOutputs.length; i++) {
    const contract = role.ArtifactOutputs[i];
    const rel = posix.normalize((contract.Path || "").trim().replace(/\\/g, "/").replace(/^\.\//, ""));
    if (rel === "." || rel === "" || posix.isAbsolute(rel) || rel.startsWith("..")) {
      continue;
    }
    const id = `deliverable-${dispatchID}-${i}`;
    let err = null;
    try {
      gateway.callMainBotWorkspace(nextCtx, s, workspaceAttachInternal, { path: rel });
    } catch (e) {
      err = e;
    }
    if (err !== null && !contract.Required) {
      continue;
    }
    const step = new assistantStreamEvent({
      Kind: "tool",
      ID: id,
      Parent: dispatchID,
      Tool: "交付物",
      Detail: posix.basename(rel),
      Text: "已收集交付物 · " + rel,
    });
    const done = new assistantStreamEvent({ Kind: "toolDone", ID: id, Parent: dispatchID });
    if (err !== null) {
      step.Text = "缺少必需交付物 · " + rel;
      done.Failed = true;
      console.log(`assistant deliverable session=${s.ChatSessionID} role=${role.ID} path=${rel}: ${err.message}`);
    }
    out.push(step, done);
  }
  return out;
}

/**
 * 按平台模式或工作区模式生成对话用的角色子代理定义文本。
 * @param {roleSubagent} role 角色子代理对象。
 * @param {boolean} workspace 是否为工作区模式。
 * @returns {string} 角色定义文本。
 */
function conversationRoleAgentFile(role, workspace) {
  let body = renderRoleAgentFile(role, workspace);
  if (!workspace) {
    return body;
  }
  body = body.replace(
    subagentChatNotes,
    "你和 Main Bot 在同一工作区，沙箱内的文件和命令直接执行；平台写入以及 git push、gh pr create 等写入外部系统的命令遵守当前审批模式。不能打开或切换工作区，不能切回平台模式；需要切换时向 Main Bot 汇报。\n"
  );
  body = body.replace(
    "  - mcp__agentflow_session__workbench_workspace_open\n",
    "  - mcp__agentflow_session__workbench_workspace_open\n  - mcp__agentflow_session__workbench_platform_mode\n"
  );
  return body;
}

/**
 * 将子代理资产解析、写入与交付物收集方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantSubagentMethods(HandlersClass) {
  HandlersClass.prototype.resolveRoleSubagent = resolveRoleSubagent;
  HandlersClass.prototype.writeConversationAssets = writeConversationAssets;
  HandlersClass.prototype.collectRoleDeliverables = collectRoleDeliverables;
}

module.exports = {
  roleSubagent,
  roleSubagentName,
  roleSubagentUnsafe,
  roleAgentFile,
  renderRoleAgentFile,
  subagentBlockedTools,
  subagentChatNotes,
  labelRoleSubagent,
  roleAgentIDs,
  subagentRules,
  subagentRolePrompt,
  rolePromptPlaceholder,
  roleDeliverableKey,
  conversationRoleAgentFile,
  attachAssistantSubagentMethods,
};
