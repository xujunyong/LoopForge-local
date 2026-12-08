"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_workspace_open.go
 * 职责边界：定义 workbench_workspace_open 工具的描述与参数解析，管理对话工作区的环境选择、
 *           绑定/复用/回滚、借用同项目 SOP 工作区以及工作区启动与模式交接。
 */

const { AssistantModePlatform, AssistantModeWorkspace } = require("../domain/assistant.js");
const { ConversationSandboxDriver, SandboxDriverDocker, SandboxDriverNative, SandboxDriverSeatbelt, SandboxDriverBwrap, ResolveSandboxDriver } = require("../domain/assets.js");
const { TerminalRunStatus } = require("../domain/run_eval.js");
const { TelemetryContext } = require("../domain/observability.js");
const { RepositoryContext } = require("../domain/project.js");
const { StripURLCredentials } = require("../domain/git_http_credential.js");
const { WorkspaceRunID } = require("../engine/workspace.js");
const { DefaultSandboxProfileID } = require("../repo/sandbox_defaults.js");
const { NativeSandboxAvailable } = require("../runtime/sandbox_native.js");
const { agentToolGateway } = require("./agent_tool_mcp.js");
const { errAgentToolForbidden } = require("./agent_tool_catalog.js");
const { assistantHandoffNotice, workspaceRepositoryInlineBytes } = require("./assistant_workspace_mode.js");
const { projectRepositories } = require("./assistant_workspace_mr.js");
const { borrowedSOPNotice, sopStopped } = require("./assistant_workspace_sop_notice.js");
const { borrowableSOPRun, conversationMayBind, ownWorkspaceRunIDs } = require("./conversation_sop.js"); // 尚未转写
const { errAssistantTurnClosed } = require("./assistant_workspace_turn.js");
const { jsonObject } = require("./assistant.js");
const { truncateRunes } = require("./assistant_prompt.js");

const workspaceOpenSchema = `{"type":"object","properties":{"sandboxProfileId":{"type":"string","maxLength":128,"description":"运行环境（沙箱配置）id；用于新开或切回本对话在该环境自己的工作区，不填沿用当前工作区的环境（没有工作区时用会话设置、AI 助手设置里倾向的环境或 generic-docker）。传入 workspaceRunId 接入已有工作区/SOP 时沿用原运行冻结的沙箱环境，不要传不同的 sandboxProfileId"},"workspaceRunId":{"type":"string","maxLength":128,"description":"可选：要直接接入的同项目 SOP 运行 id（或本对话之前开过的工作区 id）。要求与当前对话在同一执行机器上：会直接绑定并操作该原工作区现场（包括未推送改动与中间产物，改完后也可回 SOP 从后续节点重跑或继续；已回收工作区会自动恢复快照；传子 SOP 时自动定位到父工作区）。日常继续当前工作区或只切换对话自身环境时不要传"}},"additionalProperties":false}`;

/**
 * 返回 workbench_workspace_open 工具的基础描述符。
 * @returns {object} 工具描述符（agentToolDescriptor）。
 */
function workspaceOpenDescriptor() {
  return {
    Name: "workbench_workspace_open",
    Description: "进入工作区模式：在指定的运行环境（沙箱配置）里打开本对话的工作区，或直接接入某次同项目 SOP 运行的原工作区，之后用 CLI 原生的文件、补丁和命令工具工作。需要看代码、改代码、跑命令、构建、访问 GitHub 或 GitLab（查 PR/MR、开 PR/MR、合并、评论等）时调用。新开的普通工作区是空白可写目录，可以直接创建文件、运行命令和预览。涉及已有仓库时，自行 git clone、建分支、提交、推送并开 PR/MR。若要在普通新对话里接着某次历史/暂停 SOP 的原工作区现场干活（保留未推送改动与产物，且支持之后回原 SOP 重跑节点或继续），传 workspaceRunId 直接接入（需与当前对话在同一执行机器，已回收的快照会自动恢复；删除本对话不会删除借用的 SOP 工作区）。平台已按本轮发言人的个人凭证配置好 Git（已配置主机的 HTTPS 自动认证，SSH 用个人 SSH 密钥），gh 和 glab 会按仓库所在主机拿到令牌，环境里没有时可以自己安装；其他 API 需要令牌时用 git credential fill 按主机获取。不要打印、回显或写入任何令牌。一个对话同一时间只有一个活动工作区：不传参数或传相同环境时继续用当前工作区，传不同的 sandboxProfileId 就切换过去；切走的工作区解绑，空闲时保存快照后回收。返回 handoff=true 时只回复一句「好的。」结束本阶段，平台会在工作区里续接同一原生会话。项目对话中开好的 GitHub PR 或 GitLab MR 由平台在本轮结束时自动登记到需求并跟踪合入。子 Agent 不能调用本工具。",
    InputSchema: workspaceOpenSchema,
    Kind: "workspace",
  };
}

/**
 * 为指定会话生成带有可选运行环境与项目仓库清单说明的 workbench_workspace_open 工具描述符。
 * @param {object} s - 当前工具会话（AgentToolSession）。
 * @returns {object} 填充了上下文说明的工具描述符。
 */
function workspaceOpenDescriptorFor(s) {
  const d = workspaceOpenDescriptor();
  let b = d.Description;
  const fixed = String(s.SandboxProfileID || "").trim();
  if (fixed !== "") {
    b += `\n\n用户已在高级设置中指定运行环境 ${fixed}，不要填 sandboxProfileId。`;
  } else {
    const [choices, preferred] = this.conversationSandboxChoices(s);
    b += `\n\n可选运行环境（sandboxProfileId，${workspaceSandboxGuide(choices, preferred)}）：`;
    for (const profile of choices) {
      let name = profile.Name;
      if (profile.Driver !== "" && profile.Driver !== SandboxDriverDocker) {
        name += "，" + profile.Driver + " 沙箱";
      }
      b += `\n- ${profile.ID}：${truncateRunes(name, 80)}`;
    }
  }
  if (s.ProjectID === "") {
    b += "\n\n个人对话可直接打开可写工作区，使用共享运行环境。workspaceRunId 只可切回本对话开过的工作区。";
  } else {
    const repos = projectRepositoryHints(this.repo.Repositories(), s.ProjectID);
    if (repos.length > 0) {
      const catalog = jsonObject(repos);
      if (Buffer.byteLength(catalog, "utf8") <= workspaceRepositoryInlineBytes) {
        b += "\n\n当前项目登记的仓库（JSON 数据，供 git clone 参考）\n" + catalog;
      } else {
        b += "\n\n进入工作区后可以读取完整的项目仓库清单。";
      }
    }
  }
  d.Description = b;
  return d;
}

/**
 * 将沙箱驱动类型归一化为用户偏好可选的工作区驱动大类（docker 或 native）。
 * @param {object} profile - 沙箱配置（domain.SandboxProfile）。
 * @returns {string} 归一化后的驱动类型。
 */
function conversationSandboxKind(profile) {
  switch (String(profile.Driver || "").trim()) {
    case "":
    case SandboxDriverDocker:
      return SandboxDriverDocker;
    default:
      return SandboxDriverNative;
  }
}

/**
 * 列出当前会话可用的运行环境列表（按发言人偏好排序）以及默认推荐的环境 ID。
 * @param {object} s - 当前工具会话。
 * @returns {[Array<object>, string]} 返回 [可用沙箱配置列表, 默认推荐沙箱 ID]。
 */
function conversationSandboxChoices(s) {
  let choices = this.repo.ConversationSandboxes(s.ProjectID) || [];
  let nativeAvailable = NativeSandboxAvailable;
  if (s.ExecutionRunnerID !== "") {
    const [runner] = this.repo.Runner(s.ExecutionRunnerID);
    const targetOS = String(runner.OS || "").trim().toLowerCase();
    nativeAvailable = (driver) => {
      if (!runner.NativeSandboxAvailable) {
        return false;
      }
      try {
        const resolved = ResolveSandboxDriver(driver, targetOS);
        return (resolved === SandboxDriverSeatbelt && targetOS === "darwin") ||
          (resolved === SandboxDriverBwrap && targetOS === "linux");
      } catch (_) {
        return false;
      }
    };
  }
  choices = choices.filter((profile) => !(conversationSandboxKind(profile) === SandboxDriverNative && !nativeAvailable(profile.Driver)));
  const prefer = this.repo.AssistantPreferences(s.UserID).WorkspaceDriver;
  if (prefer === "") {
    return [choices, ""];
  }
  const rank = (profile) => {
    if (conversationSandboxKind(profile) !== prefer) {
      return 2;
    }
    if (profile.ID === DefaultSandboxProfileID) {
      return 0;
    }
    return 1;
  };
  choices = [...choices].sort((a, b) => rank(a) - rank(b));
  if (choices.length === 0 || rank(choices[0]) === 2) {
    return [choices, ""];
  }
  return [choices, choices[0].ID];
}

/**
 * 根据用户偏好和可选沙箱列表生成沙箱选择引导文案。
 * @param {Array<object>} choices - 可选沙箱列表。
 * @param {string} preferred - 偏好沙箱 ID。
 * @returns {string} 引导文案。
 */
function workspaceSandboxGuide(choices, preferred) {
  for (const profile of choices) {
    if (profile.ID !== preferred) {
      continue;
    }
    if (conversationSandboxKind(profile) === SandboxDriverNative) {
      return `用户在 AI 助手设置里倾向 native 沙箱（执行机器上的系统轻量隔离，使用执行机器已装的工具链）：新开工作区且没有特殊要求时用 ${preferred}，任务需要的语言或工具链只有其他环境具备时再换`;
    }
    return `用户在 AI 助手设置里倾向 Docker 沙箱：新开工作区且没有特殊要求时用 ${preferred}，任务需要的语言或工具链只有其他环境具备时再换`;
  }
  return "按要做的事需要的语言、工具链选择，拿不准用 generic-docker";
}

/**
 * 提供给模型参考的项目仓库精简信息。
 */
class workspaceRepositoryHint {
  /**
   * 构造仓库提示对象。
   * @param {object} [init={}] - 初始化字段。
   */
  constructor(init = {}) {
    this.id = init.ID ?? init.id ?? "";
    this.name = init.Name ?? init.name ?? "";
    if (init.CloneURL || init.cloneUrl) {
      this.cloneUrl = init.CloneURL ?? init.cloneUrl;
    }
    if (init.WebURL || init.webUrl) {
      this.webUrl = init.WebURL ?? init.webUrl;
    }
    if (init.DefaultBranch || init.defaultBranch) {
      this.defaultBranch = init.DefaultBranch ?? init.defaultBranch;
    }
  }
}

/**
 * 从全部仓库列表中筛选出指定项目的仓库，脱敏 URL 并按名称与 ID 排序。
 * @param {Array<object>} all - 全部仓库列表。
 * @param {string} projectID - 项目 ID。
 * @returns {Array<workspaceRepositoryHint>} 排序后的仓库提示列表。
 */
function projectRepositoryHints(all, projectID) {
  const repositories = projectRepositories(all, projectID);
  const hints = [];
  for (const r of repositories) {
    const cloneUrl = workspaceRepositoryURL(r.CloneURL);
    const hintInit = {
      ID: r.ID,
      Name: r.Name,
      CloneURL: cloneUrl,
      DefaultBranch: String(r.DefaultBranch || "").trim(),
    };
    if (cloneUrl === "") {
      hintInit.WebURL = workspaceRepositoryURL(r.WebURL);
    }
    hints.push(new workspaceRepositoryHint(hintInit));
  }
  hints.sort((a, b) => {
    if (a.name !== b.name) {
      return a.name < b.name ? -1 : 1;
    }
    if (a.id !== b.id) {
      return a.id < b.id ? -1 : 1;
    }
    return 0;
  });
  return hints;
}

/**
 * 清理仓库 URL 中的凭证、查询参数与锚点，仅保留基础地址。
 * @param {string} raw - 原始仓库 URL。
 * @returns {string} 脱敏后的基础地址。
 */
function workspaceRepositoryURL(raw) {
  let base = String(raw || "").trim();
  const separator = base.indexOf("://");
  if (separator < 0) {
    return base;
  }
  let scheme = "";
  try {
    const prefix = new URL(base.slice(0, separator + 3) + "placeholder");
    scheme = prefix.protocol.replace(/:$/, "");
  } catch (_) {
    return base;
  }
  if (scheme === "") {
    return base;
  }
  if (scheme !== "file") {
    const qIdx = base.indexOf("?");
    const hIdx = base.indexOf("#");
    const i = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : Math.max(qIdx, hIdx);
    if (i >= 0) {
      base = base.slice(0, i);
    }
  }
  try {
    new URL(base);
  } catch (_) {
    return "";
  }
  return StripURLCredentials(base);
}

/**
 * 解析后的 workbench_workspace_open 参数选项。
 */
class workspaceOpenChoice {
  /**
   * 构造工作区打开参数对象。
   * @param {object} [init={}] - 初始化字段。
   */
  constructor(init = {}) {
    this.SandboxID = init.SandboxID || "";
    this.WorkspaceRunID = init.WorkspaceRunID || "";
  }
}

/**
 * 校验并解析 workbench_workspace_open 的工具入参。
 * @param {object} args - 工具入参对象。
 * @returns {workspaceOpenChoice} 解析后的选项对象。
 */
function parseWorkspaceOpenChoice(args) {
  const choice = new workspaceOpenChoice();
  const input = args || {};
  for (const key of Object.keys(input)) {
    if (key !== "sandboxProfileId" && key !== "workspaceRunId") {
      throw new Error(`workbench_workspace_open 只接收 sandboxProfileId 和可选的 workspaceRunId：普通工作区不再预先检出仓库或分支，进入工作区后自己 git clone / checkout（收到多余参数 ${key}）`);
    }
  }
  const readString = (key) => {
    if (!(key in input) || input[key] == null) {
      return "";
    }
    if (typeof input[key] !== "string") {
      throw new Error(`${key} 必须是字符串`);
    }
    return input[key].trim();
  };
  choice.SandboxID = readString("sandboxProfileId");
  choice.WorkspaceRunID = readString("workspaceRunId");
  return choice;
}

/**
 * 为普通对话绑定或切换工作区环境（或借用同项目 SOP 运行的工作区），预热目录树并触发模式交接。
 * 若当前是任务对话则直接进入任务自身工作区。
 * @param {object} ctx - 上下文对象。
 * @param {object} s - 当前工具会话（AgentToolSession）。
 * @param {object} args - 工具入参对象。
 * @returns {string} JSON 字符串格式的结果。
 */
function openConversationWorkspace(ctx, s, args) {
  const { mainBotWorkspaceKey } = require("./assistant_workspace.js");
  const choice = parseWorkspaceOpenChoice(args);
  if (s.RunID !== "") {
    if (choice.WorkspaceRunID !== "" && choice.WorkspaceRunID !== s.RunID) {
      throw new Error(`任务对话固定使用自身工作区，不能切换到其他运行 ${choice.WorkspaceRunID}`);
    }
    return this.openTaskWorkspace(s);
  }
  if (!s.canOpenConversationWorkspace()) {
    throw errAgentToolForbidden;
  }
  const bound = this.bindConversationWorkspace(ctx, s, choice);
  const run = bound.Run;
  const out = {
    runId: run.ID,
    reused: bound.Reused,
    created: bound.Created,
    sandboxProfileId: run.WorkflowSnapshot.SandboxProfileID,
  };
  let notice = "";
  if (!run.IsWorkspace()) {
    out.sopRunId = run.ID;
    out.sopStatus = run.Status;
    out.issueId = run.ExecutionContext.IssueID;
    if (bound.Reused) {
      notice += `继续使用本对话当前绑定的需求 ${run.ExecutionContext.IssueID} 的 SOP 运行 ${run.ID} 的工作区。`;
    } else {
      notice += `已将本对话绑定到需求 ${run.ExecutionContext.IssueID} 的 SOP 运行 ${run.ID} 的工作区。`;
    }
    notice += borrowedSOPNotice(run);
  } else if (bound.Created) {
    notice += `已在运行环境 ${run.WorkflowSnapshot.SandboxProfileID} 中为本对话新开工作区。`;
  } else if (bound.Reused) {
    notice += "继续使用本对话当前的工作区。";
    if (choice.SandboxID !== "" && !this.workspaceSandboxIDsMatch(choice.SandboxID, run.WorkflowSnapshot.SandboxProfileID)) {
      notice += "本次选择的环境没有生效。";
    }
  } else {
    notice += `已切回运行环境 ${run.WorkflowSnapshot.SandboxProfileID} 中本对话之前开过的工作区 ${run.ID}。`;
  }
  if (run.IsWorkspace() && bound.Created && (run.RepositoryContexts() || []).length === 0) {
    notice += "工作区已提供空白可写目录，可创建文件、运行命令和预览。有仓库相关任务时，用 git clone 拉取所需仓库。";
  }
  const [previous, hasPrevious] = this.repo.RunState(bound.Previous);
  if (hasPrevious) {
    out.previousRunId = previous.ID;
    if (previous.IsWorkspace()) {
      notice += `之前的工作区 ${previous.ID} 已解绑，空闲时保存快照并回收。`;
    } else {
      notice += `之前接入的 SOP 工作区 ${previous.ID} 已解绑，本对话修改保留在原工作区中。`;
    }
    if (bound.CheckpointError !== "") {
      out.previousCheckpointError = bound.CheckpointError;
      notice += "切换前保存它的快照没有成功，它的文件仍原样保留，回收前会再次保存，保存成功之前不会回收。";
    }
  }
  const treeCtx = ctx && typeof ctx.WithValue === "function" ? ctx.WithValue(mainBotWorkspaceKey, run.ID) : ctx;
  let tree;
  try {
    tree = this.callMainBotWorkspace(treeCtx, s, "workbench_workspace_tree", {});
  } catch (err) {
    if (bound.Reused) {
      throw new Error(`工作区已绑定（${run.ID}），但准备时失败：${err.message || err}`);
    }
    let active;
    try {
      active = this.rollbackConversationWorkspaceBinding(ctx, s, bound);
    } catch (rollbackErr) {
      throw new Error(`工作区 ${run.ID} 准备失败：${err.message || err}。恢复绑定失败：${rollbackErr.message || rollbackErr}`);
    }
    if (bound.Created) {
      throw new Error(`工作区准备失败（已放弃这个工作区）：${err.message || err}`);
    }
    if (active === bound.Previous) {
      throw new Error(`打开工作区 ${run.ID} 失败（已恢复原绑定）：${err.message || err}`);
    }
    throw new Error(`打开工作区 ${run.ID} 失败：${err.message || err}`);
  }
  try {
    out.files = JSON.parse(truncateJSONForTool(tree, 6000));
  } catch (_) {
    out.files = truncateJSONForTool(tree, 6000);
  }
  if (run.IsWorkspace() || sopStopped(run)) {
    s.requestMode(AssistantModeWorkspace);
    out.handoff = true;
    notice += "工作区已准备。" + assistantHandoffNotice;
  } else {
    out.handoff = false;
    if (s.RuntimeMode === AssistantModeWorkspace) {
      s.requestMode(AssistantModePlatform);
    } else {
      s.requestMode("");
    }
  }
  out.notice = notice;
  return JSON.stringify(out);
}

/**
 * 解析并校验显式传入的 workspaceRunId（允许借用同项目 SOP 工作区或切回本对话历史工作区）。
 * @param {object} conv - 对话会话对象（domain.AssistantSession）。
 * @param {string} projectID - 项目 ID。
 * @param {string} targetID - 目标运行 ID。
 * @returns {object} 解析后的目标运行对象（domain.Run）。
 */
function resolveWorkspaceRunTarget(conv, projectID, targetID) {
  let [run, ok] = this.repo.RunState(targetID);
  if (projectID === "") {
    if (!ok || !run.IsPersonalWorkspace() || !conversationMayBind(conv, run, projectID)) {
      throw new Error(`工作区 ${targetID} 不存在或不属于当前个人对话`);
    }
    return run;
  }
  if (!ok || run.ExecutionContext.ProjectID !== projectID) {
    throw new Error(`工作区或运行 ${targetID} 不存在或不属于当前项目`);
  }
  if (!run.IsWorkspace()) {
    const canonicalID = WorkspaceRunID(run);
    if (canonicalID !== "" && canonicalID !== run.ID) {
      const [parent, found] = this.repo.RunState(canonicalID);
      if (!found || !borrowableSOPRun(parent, projectID)) {
        throw new Error(`子 SOP ${run.ID} 所属父工作区 ${canonicalID} 不属于当前项目或不可接入`);
      }
      run = parent;
    }
    if (run.HistoricalGroup()) {
      throw new Error(`运行 ${run.ID} 是历史团队协作记录，不支持直接接入工作区`);
    }
    if (!borrowableSOPRun(run, projectID)) {
      throw new Error(`运行 ${run.ID} 不能作为当前对话的工作区`);
    }
    return run;
  }
  if (TerminalRunStatus(run.Status)) {
    throw new Error(`工作区 ${run.ID} 已结束（${run.Status}），无法再打开`);
  }
  if (!ownWorkspaceRunIDs(conv).includes(run.ID)) {
    throw new Error(`工作区 ${run.ID} 属于其他对话的私有工作区，不能直接共用；如需基于其中的代码继续开发，请进入本对话工作区后自行 git clone 并 checkout 对应分支`);
  }
  return run;
}

/**
 * 获取持有指定运行工作区的执行机器 ID（兼容未冻结执行模式的历史运行）。
 * @param {object} run - 运行对象（domain.Run）。
 * @returns {string} 执行机器 Runner ID，平台内置环境为空字符串。
 */
function workspaceExecutionRunner(run) {
  if (String(run.ExecutionContext.ExecutionMode || "").trim() === "" && this.engine != null) {
    return this.engine.RunExecutionRunner(run);
  }
  return String(run.ExecutionContext.ExecutionRunnerID || "").trim();
}

/**
 * 格式化执行机器的可读展示名称。
 * @param {string} runnerID - 执行机器 ID。
 * @returns {string} 可读标签。
 */
function executionMachineLabel(runnerID) {
  runnerID = String(runnerID || "").trim();
  if (runnerID === "") {
    return "平台内置环境（cloud）";
  }
  const [r, ok] = this.repo.Runner(runnerID);
  if (ok && String(r.Name || "").trim() !== "" && r.Name !== runnerID) {
    return `执行机器 ${r.Name}（${runnerID}）`;
  }
  return `执行机器 ${runnerID}`;
}

/**
 * 将任务对话切换至其任务自身工作区（要求 SOP 已停止）。
 * @param {object} s - 当前工具会话（AgentToolSession）。
 * @returns {string} JSON 字符串格式的交接结果。
 */
function openTaskWorkspace(s) {
  const [run, ok] = this.repo.RunState(s.RunID);
  if (!ok || run.IsPersonalWorkspace() || run.ExecutionContext.ProjectID !== s.ProjectID) {
    throw errAgentToolForbidden;
  }
  if (!run.IsWorkspace() && !sopStopped(run)) {
    throw new Error(`SOP 运行 ${run.ID}（${run.Status}）执行中，工作区只读：先暂停（runs_pause）或取消（runs_cancel）后再进入工作区`);
  }
  s.requestMode(AssistantModeWorkspace);
  return JSON.stringify({
    runId: run.ID,
    handoff: true,
    notice: "进入任务工作区。" + assistantHandoffNotice,
  });
}

/**
 * 当新绑定的工作区准备失败时，取消未就绪的新工作区并回滚对话的工作区绑定记录。
 * @param {object} ctx - 上下文对象。
 * @param {object} s - 当前工具会话。
 * @param {conversationWorkspaceBinding} bound - 失败的绑定结果。
 * @returns {string} 回滚后当前生效的工作区运行 ID。
 */
function rollbackConversationWorkspaceBinding(ctx, s, bound) {
  if (bound.Created) {
    this.cancelUnpreparedConversationWorkspace(bound.Run.ID);
  }
  const active = this.repo.RollbackAssistantSessionWorkspaceRun(
    s.ChatOwnerID,
    s.ChatSessionID,
    s.ProjectID,
    bound.Run.ID,
    bound.Previous,
    bound.Created,
  );
  if (s.workspaceTurn != null && s.workspaceRunID === bound.Run.ID) {
    try {
      s.workspaceTurn.checkpoint(ctx);
    } catch (err) {
      if (err !== errAssistantTurnClosed) {
        console.log(`release failed workspace lease session=${s.ChatSessionID} run=${bound.Run.ID}: ${err}`);
      }
    }
  }
  s.workspaceRunID = active;
  return active;
}

/**
 * 取消并释放尚未准备成功的对话工作区运行。
 * @param {string} runID - 工作区运行 ID。
 * @returns {void} 无返回值。
 */
function cancelUnpreparedConversationWorkspace(runID) {
  if (this.engine != null) {
    try {
      this.engine.Cancel(runID);
    } catch (err) {
      console.log(`cancel unprepared conversation workspace ${runID}: ${err}`);
    }
    try {
      this.engine.ReleaseConversationWorkspace(runID);
    } catch (err) {
      console.log(`release unprepared conversation workspace ${runID}: ${err}`);
    }
  }
}

/**
 * 描述一次对话工作区绑定操作的结果。
 */
class conversationWorkspaceBinding {
  /**
   * 构造工作区绑定结果对象。
   * @param {object} [init={}] - 初始化字段。
   */
  constructor(init = {}) {
    this.Run = init.Run || null;
    this.Reused = Boolean(init.Reused);
    this.Created = Boolean(init.Created);
    this.Previous = init.Previous || "";
    this.CheckpointError = init.CheckpointError || "";
  }
}

/**
 * 为普通对话解析并持久化工作区绑定：优先复用或恢复本对话在目标环境的工作区，
 * 或按 workspaceRunId 接入目标工作区；切换前保存旧工作区快照并释放旧绑定。
 * @param {object} ctx - 上下文对象。
 * @param {object} s - 当前工具会话。
 * @param {workspaceOpenChoice} choice - 工作区打开选项。
 * @returns {conversationWorkspaceBinding} 绑定结果。
 */
function bindConversationWorkspace(ctx, s, choice) {
  if (s.workspaceTurn != null) {
    s.workspaceTurn.usable();
  }
  const [conv, exists] = this.repo.AssistantSession(s.ChatOwnerID, s.ChatSessionID);
  if (s.ProjectID === "") {
    if (!s.canOpenConversationWorkspace() || s.User.ID !== s.UserID || !exists || conv.ProjectID !== "" || conv.Shared || conv.RunID !== "") {
      throw errAgentToolForbidden;
    }
  } else {
    const [, projectOk] = this.repo.Project(s.ProjectID);
    if (!projectOk) {
      throw new Error("项目不存在");
    }
  }
  const binding = new conversationWorkspaceBinding();
  if (choice.WorkspaceRunID !== "") {
    const target = this.resolveWorkspaceRunTarget(conv, s.ProjectID, choice.WorkspaceRunID);
    if (choice.SandboxID !== "" && target.WorkflowSnapshot.SandboxProfileID !== "" && !this.workspaceSandboxIDsMatch(choice.SandboxID, target.WorkflowSnapshot.SandboxProfileID)) {
      throw new Error(`接入已有工作区 ${target.ID} 时沿用其原本冻结的沙箱环境 ${target.WorkflowSnapshot.SandboxProfileID}，不能同时切换到 ${choice.SandboxID}`);
    }
    binding.Run = target;
  } else {
    let wanted = String(s.SandboxProfileID || "").trim();
    if (wanted === "") {
      wanted = choice.SandboxID;
    }
    let reuse = false;
    if (s.workspaceRunID !== "") {
      const [run, ok] = this.repo.RunState(s.workspaceRunID);
      if (ok && conversationMayBind(conv, run, s.ProjectID) && (wanted === "" || this.workspaceSandboxIDsMatch(wanted, run.WorkflowSnapshot.SandboxProfileID) || (!run.IsWorkspace() && choice.SandboxID === ""))) {
        binding.Run = run;
        reuse = true;
      }
    }
    if (!reuse && wanted === "") {
      [, wanted] = this.conversationSandboxChoices(s);
    }
    if (!reuse && wanted !== "") {
      const [run, ok] = this.ownConversationWorkspace(conv, s.ProjectID, wanted);
      if (ok) {
        binding.Run = run;
        reuse = true;
      }
    }
    if (!reuse) {
      const run = this.startConversationWorkspace(s, conv, wanted);
      binding.Run = run;
      binding.Created = true;
    }
  }
  if (!binding.Run.IsWorkspace() && !this.speakerProjectWriter(s.ProjectID, s.User, s.UserID)) {
    throw new Error(`只读成员不能接入或进入 SOP 运行 ${binding.Run.ID} 的工作区：工作区写入需要项目成员、项目 Owner 或平台管理员权限`);
  }
  const runRunner = this.workspaceExecutionRunner(binding.Run);
  if (runRunner !== conv.Execution().RunnerID) {
    const srcMachine = this.executionMachineLabel(runRunner);
    const convMachine = this.executionMachineLabel(conv.Execution().RunnerID);
    throw new Error(`工作区 ${binding.Run.ID} 位于${srcMachine}，与当前对话绑定的${convMachine}不在同一执行机器上；如需直接操作该工作区，请在「${srcMachine}」下新建对话后再接入`);
  }
  const snapshot = binding.Run.WorkflowSnapshot.SandboxSnapshot;
  if (snapshot != null && !ConversationSandboxDriver(snapshot.Profile.Driver)) {
    throw new Error(`对话工作区只支持 Docker 或 native 沙箱（工作区 ${binding.Run.ID} 使用的是 ${snapshot.Profile.Driver}）`);
  }
  if (binding.Run.ID === s.workspaceRunID) {
    binding.Reused = true;
    return binding;
  }
  if (s.workspaceTurn != null) {
    try {
      s.workspaceTurn.checkpoint(ctx);
    } catch (err) {
      if (err === errAssistantTurnClosed) {
        if (binding.Created) {
          this.cancelUnpreparedConversationWorkspace(binding.Run.ID);
        }
        throw err;
      }
      binding.CheckpointError = err.message || String(err);
      console.log(`checkpoint conversation workspace before switch session=${s.ChatSessionID}: ${err}`);
    }
  }
  binding.Previous = s.workspaceRunID;
  try {
    this.repo.SetAssistantSessionWorkspaceRun(s.ChatOwnerID, s.ChatSessionID, s.ProjectID, binding.Run.ID, binding.Run.IsWorkspace());
  } catch (err) {
    if (binding.Created) {
      this.cancelUnpreparedConversationWorkspace(binding.Run.ID);
    }
    throw new Error(`保存对话工作区绑定失败：${err.message || err}`);
  }
  s.workspaceRunID = binding.Run.ID;
  if (binding.Previous !== "" && this.engine != null) {
    try {
      this.engine.ReleaseConversationWorkspace(binding.Previous);
    } catch (err) {
      console.log(`release conversation workspace session=${s.ChatSessionID} run=${binding.Previous}: ${err}`);
    }
  }
  return binding;
}

/**
 * 查找本对话最近一次在指定沙箱环境中打开且仍可绑定的自有工作区。
 * @param {object} conv - 对话会话对象。
 * @param {string} projectID - 项目 ID。
 * @param {string} sandboxID - 目标沙箱 ID。
 * @returns {[object|null, boolean]} 返回 [工作区运行对象, 是否找到]。
 */
function ownConversationWorkspace(conv, projectID, sandboxID) {
  const own = ownWorkspaceRunIDs(conv);
  for (let i = own.length - 1; i >= 0; i--) {
    const [run, ok] = this.repo.RunState(own[i]);
    if (ok && conversationMayBind(conv, run, projectID) && this.workspaceSandboxIDsMatch(sandboxID, run.WorkflowSnapshot.SandboxProfileID)) {
      return [run, true];
    }
  }
  return [null, false];
}

/**
 * 判断两个沙箱配置 ID 是否等价（包含平台内置默认保留 ID 的兼容别名）。
 * @param {string} a - 沙箱 ID A。
 * @param {string} b - 沙箱 ID B。
 * @returns {boolean} 是否匹配。
 */
function workspaceSandboxIDsMatch(a, b) {
  if (a === b) {
    return true;
  }
  for (const id of [a, b]) {
    try {
      const reserved = this.repo.IsReservedSandboxID(id);
      if (!reserved) {
        return false;
      }
    } catch (_) {
      return false;
    }
  }
  return true;
}

/**
 * 为对话在指定沙箱配置中创建并启动一个新的对话工作区运行。
 * @param {object} s - 当前工具会话。
 * @param {object} conv - 对话会话对象。
 * @param {string} sandboxID - 沙箱配置 ID。
 * @returns {object} 新创建的运行对象（domain.Run）。
 */
function startConversationWorkspace(s, conv, sandboxID) {
  const sandbox = this.repo.ResolveConversationSandbox(s.ProjectID, sandboxID);
  if (this.engine == null) {
    throw new Error("执行引擎不可用");
  }
  const title = "对话工作区：" + truncateRunes(sandbox.Name, 80);
  const target = conv.Execution();
  return this.engine.StartConversationWorkspace(
    title,
    new TelemetryContext({
      ProjectID: s.ProjectID,
      ResponsibleUserID: s.UserID,
      ExecutionPinned: true,
      ExecutionMode: target.Pool,
      ExecutionRunnerID: target.RunnerID,
    }),
    sandbox.ID,
  );
}

/**
 * 对超过长度限制的工具 JSON 输出进行截断并包裹为预览结构。
 * @param {string} raw - 原始 JSON 字符串。
 * @param {number} limit - 最大长度限制。
 * @returns {string} 原字符串或截断后的 JSON 字符串。
 */
function truncateJSONForTool(raw, limit) {
  if (Buffer.byteLength(raw, "utf8") <= limit) {
    return raw;
  }
  return JSON.stringify({ truncated: true, preview: truncateRunes(raw, limit) });
}

/**
 * 将领域仓库定义转换为运行仓库上下文结构。
 * @param {object} r - 仓库定义（domain.Repository）。
 * @returns {object} 仓库运行上下文（domain.RepositoryContext）。
 */
function repositoryRunContext(r) {
  return new RepositoryContext({
    RepositoryID: r.ID,
    Provider: r.Provider,
    Name: r.Name,
    GongfengProjectID: r.GongfengProjectID,
    WebURL: r.WebURL,
    CloneURL: r.CloneURL,
    BaseBranch: r.DefaultBranch,
    DefaultBranch: r.DefaultBranch,
    LocalPath: r.LocalPath,
    PipelineProjectID: r.PipelineProjectID,
    PipelineDefID: r.PipelineDefID,
    PipelineURLPattern: r.PipelineURLPattern,
  });
}

// 挂载到 agentToolGateway 原型
agentToolGateway.prototype.workspaceOpenDescriptorFor = workspaceOpenDescriptorFor;
agentToolGateway.prototype.conversationSandboxChoices = conversationSandboxChoices;
agentToolGateway.prototype.openConversationWorkspace = openConversationWorkspace;
agentToolGateway.prototype.resolveWorkspaceRunTarget = resolveWorkspaceRunTarget;
agentToolGateway.prototype.workspaceExecutionRunner = workspaceExecutionRunner;
agentToolGateway.prototype.executionMachineLabel = executionMachineLabel;
agentToolGateway.prototype.openTaskWorkspace = openTaskWorkspace;
agentToolGateway.prototype.rollbackConversationWorkspaceBinding = rollbackConversationWorkspaceBinding;
agentToolGateway.prototype.cancelUnpreparedConversationWorkspace = cancelUnpreparedConversationWorkspace;
agentToolGateway.prototype.bindConversationWorkspace = bindConversationWorkspace;
agentToolGateway.prototype.ownConversationWorkspace = ownConversationWorkspace;
agentToolGateway.prototype.workspaceSandboxIDsMatch = workspaceSandboxIDsMatch;
agentToolGateway.prototype.startConversationWorkspace = startConversationWorkspace;

module.exports = {
  workspaceOpenSchema,
  workspaceOpenDescriptor,
  conversationSandboxKind,
  workspaceSandboxGuide,
  workspaceRepositoryHint,
  projectRepositoryHints,
  workspaceRepositoryURL,
  workspaceOpenChoice,
  parseWorkspaceOpenChoice,
  conversationWorkspaceBinding,
  truncateJSONForTool,
  repositoryRunContext,
  openConversationWorkspace,
};
