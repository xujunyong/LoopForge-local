// service.js —— 对应 Go 文件：internal/knowledge/service.go
//
// 文件作用与职责边界：
// 实现知识库核心业务服务（`Service`）：负责接入配置校验与持久化、连通性探测、
// 项目级来源列表与试检索/原文读取、角色使用情况统计，以及知识沉淀审核队列的提交、编辑、删除、驳回与写回上游。
//
// Go 与 JS 语法差异说明：
// - Go 的 `Store`/`Upstream` 接口以 JSDoc `@typedef` 保留；
// - Go 的 `SourceView` 单嵌入 `Source` 译为 `class SourceView extends Source`；
// - Go 的 `(值, error)` 译为成功返回值、失败 `throw Error`；`(UsageAgent[], int)` 译为返回 `[agents, total]` 元组。

"use strict";

const apperr = require("../apperr/apperr.js");
const {
  KnowledgeSettings,
  KnowledgeSubmission,
  KnowledgeSubmissionPending,
  KnowledgeSubmissionPublished,
  KnowledgeSubmissionRejected,
} = require("../domain/knowledge.js");
const {
  ErrNotConfigured,
  Source,
  NewClient,
  ScopeSources,
  SourceAllowed,
} = require("./client.js");
const { ParseDistilled, NormalizeDocPath } = require("./rules.js");

const CallTimeout = 30 * 1000;

/**
 * 知识库持久化接口（对应 Go `Store` 接口）。
 *
 * @typedef {Object} Store
 */

/**
 * 上游知识库 MCP 客户端子集接口（对应 Go `Upstream` 接口）。
 *
 * @typedef {Object} Upstream
 */

/**
 * 知识库业务服务（对应 Go `Service` 结构体）。
 */
class Service {
  /**
   * 创建知识库服务实例，按 Go 零值初始化字段。
   *
   * @param {Partial<Service>} [init={}] 可选初始字段值。
   * @returns {Service} 新的 `Service` 实例。
   */
  constructor(init = {}) {
    this.store = init.store ?? null;
    this.dial = init.dial ?? null;
    this.now = init.now ?? null;
    this.newID = init.newID ?? null;
  }

  /**
   * 读取当前已保存的知识库接入配置。
   *
   * @returns {KnowledgeSettings} 当前知识库配置。
   */
  Settings() {
    return this.store.KnowledgeSettings();
  }

  /**
   * 替换保存知识库接入配置；未传新 Token 时沿用旧值（除非显式设置 `ClearToken`）。
   *
   * @param {SettingsInput} input 前端提交的配置入参。
   * @param {string} actor 操作人标识。
   * @returns {KnowledgeSettings} 保存后的最新配置。
   */
  UpdateSettings(input, actor) {
    const current = this.store.KnowledgeSettings();
    const rawURL = (input.URL ?? "").trim();
    if (rawURL !== "") {
      let u = null;
      try {
        u = new URL(rawURL);
      } catch (_err) {
        u = null;
      }
      if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || u.host === "") {
        throw apperr.New(apperr.Invalid, "知识库地址必须是 http(s)://host/mcp 形式");
      }
    }
    const next = new KnowledgeSettings({
      Enabled: Boolean(input.Enabled),
      URL: rawURL,
      WriteEnabled: Boolean(input.WriteEnabled),
      Token: resolveSettingsToken(input, current.Token),
      DefaultSources: cleanSources(input.DefaultSources),
      ProjectSources: cleanProjectSources(input.ProjectSources),
      UpdatedBy: actor,
    });
    if (next.Enabled && (next.URL === "" || next.Token === "")) {
      throw apperr.New(apperr.Invalid, "启用前需要填写知识库地址和 Token");
    }
    this.store.PutKnowledgeSettings(next);
    return this.store.KnowledgeSettings();
  }

  /**
   * 使用已保存配置（可被未保存的临时 URL/Token 覆盖）探测上游知识库连通性与可用工具列表。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} overrideURL 可选覆盖地址。
   * @param {string} overrideToken 可选覆盖 Token。
   * @returns {CheckResult} 探测结果（含耗时、来源与工具列表）。
   */
  Check(ctx, overrideURL, overrideToken) {
    const settings = Object.assign(new KnowledgeSettings(), this.store.KnowledgeSettings());
    const u = (overrideURL ?? "").trim();
    if (u !== "") {
      settings.URL = u;
    }
    const t = (overrideToken ?? "").trim();
    if (t !== "") {
      settings.Token = stripBearer(t);
    }
    let client;
    try {
      client = this.dial(settings);
    } catch (err) {
      return new CheckResult({ Error: err.message });
    }
    const started = this.now();
    let sources;
    try {
      sources = client.ListSources(ctx);
    } catch (err) {
      const latency = this.now().getTime() - started.getTime();
      return new CheckResult({ Error: err.message, LatencyMs: latency });
    }
    const latency = this.now().getTime() - started.getTime();
    if (!Array.isArray(sources)) {
      sources = [];
    }
    const tools = [];
    try {
      const list = client.Tools(ctx);
      for (const tool of list ?? []) {
        tools.push(tool.Name);
      }
    } catch (_err) {
      // 工具列表非强依赖，失败忽略
    }
    return new CheckResult({ OK: true, LatencyMs: latency, Sources: sources, Tools: tools });
  }

  /**
   * 列出上游全部知识库来源，并标注每个来源对指定项目是否已授权可读。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} projectID 项目 ID。
   * @returns {SourceView[]} 带授权标记的来源视图数组。
   */
  Sources(ctx, projectID) {
    const settings = this.store.KnowledgeSettings();
    const client = this.connect(settings);
    let list;
    try {
      list = client.ListSources(ctx);
    } catch (err) {
      throw apperr.New(apperr.Upstream, "知识库不可达：" + err.message);
    }
    const allowed = settings.SourcesForProject(projectID);
    const out = [];
    for (const src of list ?? []) {
      out.push(new SourceView(Object.assign({}, src, { Allowed: SourceAllowed(allowed, src.ID) })));
    }
    return out;
  }

  /**
   * 在项目授权范围内执行知识库试检索，返回命中结果、实际生效来源与耗时。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} projectID 项目 ID。
   * @param {string} query 检索问题或关键词。
   * @param {string[]} sources 可选限定来源列表。
   * @returns {SearchOutput} 检索输出对象。
   */
  Search(ctx, projectID, query, sources) {
    query = (query ?? "").trim();
    if (query === "") {
      throw apperr.New(apperr.Invalid, "请输入要检索的问题或关键词");
    }
    const settings = this.store.KnowledgeSettings();
    let scoped;
    try {
      scoped = ScopeSources(settings.SourcesForProject(projectID), sources);
    } catch (err) {
      throw apperr.New(apperr.Invalid, err.message);
    }
    const client = this.connect(settings);
    const started = this.now();
    let result;
    try {
      result = client.Search(ctx, query, scoped);
    } catch (err) {
      throw apperr.New(apperr.Upstream, "检索失败：" + err.message);
    }
    return new SearchOutput({
      Result: result,
      Sources: scoped,
      LatencyMs: this.now().getTime() - started.getTime(),
    });
  }

  /**
   * 读取项目授权范围内的知识库原文片段。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} projectID 项目 ID。
   * @param {string} source 来源 ID。
   * @param {string} docPath 文档路径。
   * @param {number} start 起始行号。
   * @param {number} end 结束行号。
   * @returns {Object} 文档原文对象（`Document`）。
   */
  Document(ctx, projectID, source, docPath, start, end) {
    source = (source ?? "").trim();
    docPath = (docPath ?? "").trim();
    if (source === "" || docPath === "") {
      throw apperr.New(apperr.Invalid, "source 和 path 必填");
    }
    const settings = this.store.KnowledgeSettings();
    if (!SourceAllowed(settings.SourcesForProject(projectID), source)) {
      throw apperr.New(apperr.Forbidden, "该知识库来源不在当前项目的授权范围");
    }
    const client = this.connect(settings);
    try {
      return client.Fetch(ctx, source, docPath, start, end);
    } catch (err) {
      throw apperr.New(apperr.Upstream, "读取原文失败：" + err.message);
    }
  }

  /**
   * 统计项目可见范围内已开启知识库的角色及其所属工作流，并返回可见角色总数。
   *
   * @param {string} projectID 项目 ID。
   * @returns {[UsageAgent[], number]} `[agents, total]` 元组。
   */
  Usage(projectID) {
    projectID = (projectID ?? "").trim();
    const workflowsByAgent = {};
    for (const wf of this.store.Workflows() ?? []) {
      for (const node of wf.Nodes ?? []) {
        if (node.AgentID !== "") {
          workflowsByAgent[node.AgentID] = appendUnique(workflowsByAgent[node.AgentID] ?? [], wf.Name);
        }
      }
    }
    const agents = [];
    let total = 0;
    for (const agent of this.store.Agents() ?? []) {
      if (projectID !== "" && agent.ProjectID !== projectID && !agent.Shared) {
        continue;
      }
      total++;
      if (!agent.KnowledgeBase) {
        continue;
      }
      const wfs = workflowsByAgent[agent.ID] ?? [];
      agents.push(
        new UsageAgent({
          ID: agent.ID,
          Name: agent.Name,
          ProjectID: agent.ProjectID,
          Shared: agent.Shared,
          Workflows: wfs,
        })
      );
    }
    agents.sort((a, b) => (a.Name < b.Name ? -1 : a.Name > b.Name ? 1 : 0));
    return [agents, total];
  }

  /**
   * 列出近期疑似可沉淀的运行产物，并回填已入队的沉淀条目 ID。
   *
   * @param {string} projectID 项目 ID。
   * @returns {Array<Object>} 候选沉淀产物列表（`domain.KnowledgeCandidate[]`）。
   */
  Candidates(projectID) {
    const list = this.store.KnowledgeArtifacts((projectID ?? "").trim(), 100);
    const ids = [];
    for (const item of list ?? []) {
      ids.push(item.Artifact.ID);
    }
    const queued = this.store.KnowledgeSubmissionIDsByArtifact(ids);
    for (let i = 0; i < (list ?? []).length; i++) {
      list[i].SubmissionID = queued[list[i].Artifact.ID] ?? "";
    }
    return list;
  }

  /**
   * 按项目与状态查询沉淀审核队列（最多 200 条）。
   *
   * @param {string} projectID 项目 ID。
   * @param {string} status 审核状态过滤值。
   * @returns {KnowledgeSubmission[]} 沉淀条目数组。
   */
  Submissions(projectID, status) {
    return this.store.KnowledgeSubmissions(projectID, status, 200);
  }

  /**
   * 按 ID 获取单个沉淀条目；不存在时抛出 `NotFound` 错误。
   *
   * @param {string} id 沉淀条目 ID。
   * @returns {KnowledgeSubmission} 沉淀条目对象。
   */
  Submission(id) {
    const [item, ok] = this.store.KnowledgeSubmission(id);
    if (!ok) {
      throw apperr.New(apperr.NotFound, "沉淀条目不存在");
    }
    return item;
  }

  /**
   * 提交一条知识沉淀到审核队列（支持来自运行产物或手工录入）。
   *
   * @param {SubmissionInput} input 提交入参。
   * @param {string} actor 提交人标识。
   * @returns {KnowledgeSubmission} 持久化后的沉淀条目。
   */
  Submit(input, actor) {
    const item = new KnowledgeSubmission({
      ID: "kbs-" + this.newID(),
      ProjectID: (input.ProjectID ?? "").trim(),
      Status: KnowledgeSubmissionPending,
      CreatedBy: actor,
    });
    let content = input.Content ?? "";
    if ((input.ArtifactID ?? "") !== "") {
      const run = this.store.RunHeader(input.RunID);
      if (typeof run.IsPersonalWorkspace === "function" && run.IsPersonalWorkspace()) {
        throw apperr.New(apperr.Forbidden, "个人工作区产物不能提交到共享知识库");
      }
      if (run.ID === "") {
        throw apperr.New(apperr.NotFound, "运行产物不存在");
      }
      const existing = this.store.KnowledgeSubmissionIDsByArtifact([input.ArtifactID])[input.ArtifactID];
      if (existing) {
        throw apperr.New(apperr.Conflict, "该产物已加入沉淀队列").With("id", existing);
      }
      const [art, ok] = this.store.Artifact(input.RunID, input.ArtifactID);
      if (!ok) {
        throw apperr.New(apperr.NotFound, "运行产物不存在");
      }
      item.RunID = art.RunID;
      item.NodeID = art.NodeID;
      item.ArtifactID = art.ID;
      content = art.Content;
      item.ProjectID = run.ExecutionContext.ProjectID;
      item.IssueID = run.ExecutionContext.IssueID;
      item.WorkflowID = run.WorkflowID;
    }
    const parsed = ParseDistilled(content);
    item.Content = parsed.Body;
    item.Title = firstNonEmpty(input.Title, parsed.Title, "未命名知识").trim();
    item.Source = firstNonEmpty(input.Source, parsed.Source).trim();
    item.Path = firstNonEmpty(input.Path, parsed.Path).trim();
    if (item.Content.trim() === "") {
      throw apperr.New(apperr.Invalid, "沉淀内容不能为空");
    }
    return this.save(item);
  }

  /**
   * 修订待审核条目并重置为 `pending` 状态。
   *
   * @param {string} id 条目 ID。
   * @param {SubmissionEdit} input 编辑入参。
   * @returns {KnowledgeSubmission} 更新后的沉淀条目。
   */
  Edit(id, input) {
    const item = this.mutable(id, "已写回知识库的条目不能再编辑");
    item.Title = firstNonEmpty(input.Title, item.Title).trim();
    item.Source = (input.Source ?? "").trim();
    item.Path = (input.Path ?? "").trim();
    if ((input.Content ?? "").trim() !== "") {
      item.Content = input.Content;
    }
    item.ReviewNote = input.ReviewNote ?? "";
    item.Status = KnowledgeSubmissionPending;
    item.Error = "";
    return this.save(item);
  }

  /**
   * 删除尚未写回知识库的沉淀条目。
   *
   * @param {string} id 条目 ID。
   * @returns {void} 无返回值。
   */
  Delete(id) {
    const item = this.mutable(id, "已写回知识库的条目不能删除");
    this.store.DeleteKnowledgeSubmission(item.ID);
  }

  /**
   * 驳回尚未写回知识库的沉淀条目并记录审核备注。
   *
   * @param {string} id 条目 ID。
   * @param {string} note 驳回备注。
   * @param {string} actor 审核人标识。
   * @returns {KnowledgeSubmission} 更新后的沉淀条目。
   */
  Reject(id, note, actor) {
    const item = this.mutable(id, "已写回知识库的条目不能驳回");
    item.Status = KnowledgeSubmissionRejected;
    item.ReviewNote = (note ?? "").trim();
    item.ReviewedBy = actor;
    return this.save(item);
  }

  /**
   * 将审核通过的沉淀条目写回上游知识库；要求开启平台写回开关且来源在项目授权范围内，失败时在条目上记录错误。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} id 条目 ID。
   * @param {string} actor 审核人标识。
   * @returns {KnowledgeSubmission} 写回后的沉淀条目。
   */
  Publish(ctx, id, actor) {
    const item = this.mutable(id, "该条目已写回知识库");
    const settings = this.store.KnowledgeSettings();
    if (!settings.Ready()) {
      throw apperr.New(apperr.Unavailable, ErrNotConfigured.message);
    }
    if (!settings.WriteEnabled) {
      throw apperr.New(apperr.Forbidden, "平台未开启知识写回：请管理员在「接入配置」中打开「允许审核后写回」");
    }
    const source = (item.Source ?? "").trim();
    if (source === "") {
      throw apperr.New(apperr.Invalid, "请先选择写入的知识库来源");
    }
    if (!SourceAllowed(settings.SourcesForProject(item.ProjectID), source)) {
      throw apperr.New(apperr.Forbidden, "该知识库来源不在项目授权范围内");
    }
    const [docPath, ok] = NormalizeDocPath(item.Path);
    if (!ok) {
      throw apperr.New(apperr.Invalid, "写入路径必须是仓库内的 .md 相对路径，例如 guides/xxx.md");
    }
    let content = item.Content;
    const title = (item.Title ?? "").trim();
    if (title !== "" && !content.trim().startsWith("#")) {
      content = "# " + title + "\n\n" + content;
    }
    const client = this.dial(settings);
    let result;
    item.Path = docPath;
    item.ReviewedBy = actor;
    try {
      result = client.WriteDocument(ctx, source, docPath, content);
    } catch (err) {
      item.Error = err.message;
      try {
        this.store.PutKnowledgeSubmission(item);
      } catch (_ignore) {
        // 尽力记录错误信息
      }
      throw apperr.New(apperr.Upstream, "写回知识库失败：" + err.message);
    }
    item.Status = KnowledgeSubmissionPublished;
    item.Commit = result.Commit;
    item.Error = "";
    item.PublishedAt = this.now();
    return this.save(item);
  }

  /**
   * 加载一条尚未写回的沉淀条目；若已发布则抛出 `Conflict` 错误。
   *
   * @param {string} id 条目 ID。
   * @param {string} publishedMessage 已发布时的冲突提示文案。
   * @returns {KnowledgeSubmission} 可修改的沉淀条目。
   */
  mutable(id, publishedMessage) {
    const item = this.Submission(id);
    if (item.Status === KnowledgeSubmissionPublished) {
      throw apperr.New(apperr.Conflict, publishedMessage);
    }
    return item;
  }

  /**
   * 持久化沉淀条目并回读最新记录。
   *
   * @param {KnowledgeSubmission} item 待保存的条目。
   * @returns {KnowledgeSubmission} 回读后的条目。
   */
  save(item) {
    this.store.PutKnowledgeSubmission(item);
    const [saved] = this.store.KnowledgeSubmission(item.ID);
    return saved;
  }

  /**
   * 拨号连接上游知识库，将未配置等错误包装为 `Unavailable`。
   *
   * @param {KnowledgeSettings} settings 知识库配置。
   * @returns {Upstream} 上游客户端实例。
   */
  connect(settings) {
    try {
      return this.dial(settings);
    } catch (err) {
      throw apperr.New(apperr.Unavailable, err.message);
    }
  }
}

/**
 * 创建知识库业务服务实例，装配默认拨号器与系统时钟。
 *
 * @param {Store} store 持久化存储实现。
 * @param {function(): string} newID 生成随机 ID 后缀的工厂函数。
 * @returns {Service} 新的 `Service` 实例。
 */
function NewService(store, newID) {
  return new Service({
    store,
    dial: (s) => NewClient(s),
    now: () => new Date(),
    newID,
  });
}

/**
 * 知识库接入配置更新入参（对应 Go `SettingsInput` 结构体）。
 */
class SettingsInput {
  /**
   * 创建配置更新入参对象，按 Go 零值初始化字段。
   *
   * @param {Partial<SettingsInput>} [init={}] 可选初始字段值。
   * @returns {SettingsInput} 新的 `SettingsInput` 实例。
   */
  constructor(init = {}) {
    this.Enabled = init.Enabled ?? false;
    this.URL = init.URL ?? "";
    this.Token = init.Token ?? "";
    this.ClearToken = init.ClearToken ?? false;
    this.WriteEnabled = init.WriteEnabled ?? false;
    this.DefaultSources = init.DefaultSources ?? [];
    this.ProjectSources = init.ProjectSources ?? null;
  }
}

/**
 * 规范化项目级来源覆盖映射，过滤空项目键；入参为 `null` 时保留 `null`。
 *
 * @param {Record<string, string[]> | null} input 原始项目来源映射。
 * @returns {Record<string, string[]> | null} 规范化后的映射或 `null`。
 */
function cleanProjectSources(input) {
  if (input == null) {
    return null;
  }
  const out = {};
  for (const [rawProject, list] of Object.entries(input)) {
    const project = rawProject.trim();
    if (project !== "") {
      out[project] = cleanSources(list);
    }
  }
  return out;
}

/**
 * 解析待保存的 Token：有新值则去除 `Bearer ` 前缀；否则除非 `ClearToken` 为真，沿用当前值。
 *
 * @param {SettingsInput} input 配置更新入参。
 * @param {string} current 当前已保存的 Token。
 * @returns {string} 最终待保存的 Token。
 */
function resolveSettingsToken(input, current) {
  const token = (input.Token ?? "").trim();
  if (token !== "") {
    return stripBearer(token);
  }
  if (!input.ClearToken) {
    return current;
  }
  return "";
}

/**
 * 知识库连通性探测结果（对应 Go `CheckResult` 结构体）。
 */
class CheckResult {
  /**
   * 创建连通性探测结果对象，按 Go 零值初始化字段。
   *
   * @param {Partial<CheckResult>} [init={}] 可选初始字段值。
   * @returns {CheckResult} 新的 `CheckResult` 实例。
   */
  constructor(init = {}) {
    this.OK = init.OK ?? false;
    this.Error = init.Error ?? "";
    this.LatencyMs = init.LatencyMs ?? 0;
    this.Sources = init.Sources ?? [];
    this.Tools = init.Tools ?? [];
  }
}

/**
 * 带项目授权标记的知识库来源视图（对应 Go `SourceView` 结构体，单嵌入 `Source`）。
 */
class SourceView extends Source {
  /**
   * 创建来源视图对象，按 Go 零值初始化字段。
   *
   * @param {Partial<SourceView>} [init={}] 可选初始字段值。
   * @returns {SourceView} 新的 `SourceView` 实例。
   */
  constructor(init = {}) {
    super(init);
    this.Allowed = init.Allowed ?? false;
  }
}

/**
 * 知识库试检索输出（对应 Go `SearchOutput` 结构体）。
 */
class SearchOutput {
  /**
   * 创建试检索输出对象，按 Go 零值初始化字段。
   *
   * @param {Partial<SearchOutput>} [init={}] 可选初始字段值。
   * @returns {SearchOutput} 新的 `SearchOutput` 实例。
   */
  constructor(init = {}) {
    this.Result = init.Result ?? null;
    this.Sources = init.Sources ?? [];
    this.LatencyMs = init.LatencyMs ?? 0;
  }
}

/**
 * 已开启知识库的角色使用概览（对应 Go `UsageAgent` 结构体）。
 */
class UsageAgent {
  /**
   * 创建角色使用概览对象，按 Go 零值初始化字段。
   *
   * @param {Partial<UsageAgent>} [init={}] 可选初始字段值。
   * @returns {UsageAgent} 新的 `UsageAgent` 实例。
   */
  constructor(init = {}) {
    this.ID = init.ID ?? "";
    this.Name = init.Name ?? "";
    this.ProjectID = init.ProjectID ?? "";
    this.Shared = init.Shared ?? false;
    this.Workflows = init.Workflows ?? [];
  }
}

/**
 * 提交知识沉淀的入参（对应 Go `SubmissionInput` 结构体）。
 */
class SubmissionInput {
  /**
   * 创建沉淀提交入参对象，按 Go 零值初始化字段。
   *
   * @param {Partial<SubmissionInput>} [init={}] 可选初始字段值。
   * @returns {SubmissionInput} 新的 `SubmissionInput` 实例。
   */
  constructor(init = {}) {
    this.RunID = init.RunID ?? "";
    this.ArtifactID = init.ArtifactID ?? "";
    this.ProjectID = init.ProjectID ?? "";
    this.Title = init.Title ?? "";
    this.Source = init.Source ?? "";
    this.Path = init.Path ?? "";
    this.Content = init.Content ?? "";
  }
}

/**
 * 编辑知识沉淀条目的入参（对应 Go `SubmissionEdit` 结构体）。
 */
class SubmissionEdit {
  /**
   * 创建沉淀编辑入参对象，按 Go 零值初始化字段。
   *
   * @param {Partial<SubmissionEdit>} [init={}] 可选初始字段值。
   * @returns {SubmissionEdit} 新的 `SubmissionEdit` 实例。
   */
  constructor(init = {}) {
    this.Title = init.Title ?? "";
    this.Source = init.Source ?? "";
    this.Path = init.Path ?? "";
    this.Content = init.Content ?? "";
    this.ReviewNote = init.ReviewNote ?? "";
  }
}

/**
 * 去除令牌开头的 `Bearer ` 前缀。
 *
 * @param {string} token 原始令牌字符串。
 * @returns {string} 去除前缀后的令牌。
 */
function stripBearer(token) {
  return (token ?? "").startsWith("Bearer ") ? token.slice("Bearer ".length) : token ?? "";
}

/**
 * 清洗并去重来源 ID 列表，保证返回非空数组。
 *
 * @param {string[] | null} input 原始来源列表。
 * @returns {string[]} 清洗后的来源列表。
 */
function cleanSources(input) {
  const out = ScopeSources([], input);
  return Array.isArray(out) ? out : [];
}

/**
 * 向字符串列表追加不重复元素。
 *
 * @param {string[]} list 目标数组。
 * @param {string} v 待追加元素。
 * @returns {string[]} 更新后的数组。
 */
function appendUnique(list, v) {
  if (list.includes(v)) {
    return list;
  }
  list.push(v);
  return list;
}

/**
 * 返回参数中第一个去除空白后非空的字符串。
 *
 * @param {...string} values 候选字符串列表。
 * @returns {string} 首个非空字符串或空字符串。
 */
function firstNonEmpty(...values) {
  for (const v of values) {
    if ((v ?? "").trim() !== "") {
      return v;
    }
  }
  return "";
}

module.exports = {
  CallTimeout,
  Service,
  NewService,
  SettingsInput,
  CheckResult,
  SourceView,
  SearchOutput,
  UsageAgent,
  SubmissionInput,
  SubmissionEdit,
};
