// service.js —— 对应 Go 文件：internal/tracker/service.go
//
// 文件作用与职责边界：
// 实现外部需求跟踪系统（工蜂 Issues、TAPD 需求/缺陷/任务、GitHub Issues）与本地需求库之间的
// 双向同步编排服务（`Service`）：涵盖 MCP 客户端装配与项目级权限认证、后台自动同步、
// 全量/定时拉取、单条链接导入与重新同步、创建外部工单、澄清结论回写评论以及重复外部需求去重合并。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Mutex` / `sync.RWMutex` 在单线程 JS 中直接略去；`sync.Map`（`mrCache`、`landedOnDefault`）译为 `Map`；
// - Go 的 `IssueStoreAdapter`、`ProjectAuthStore`、`tapdUserDirectory` 接口以 JSDoc `@typedef` 保留；
// - Go 的泛型辅助函数 `decodeCreatedRecord[T]` 译为普通函数 `decodeCreatedRecord(raw)`；
// - Go 的 `time.NewTicker` + `chan struct{}` 译为 `setInterval` / `clearInterval`。

"use strict";

const { ExternalRef, Issue } = require("../domain/issue.js");
const { SyncConfig, SyncLog } = require("../domain/sync.js");
const { User } = require("../domain/user.js");
const { bindTrackerMCP, bindProjectOwnerTrackerMCP, bindProjectUserTrackerMCP } = require("./catalog.js");
const { NewMCPClient } = require("./mcp_client.js");
const { ParseTAPDStoryURL, tapdWorkItemURL } = require("./tapd_url.js");

const tapdStoryFields = "id,name,description,status,owner,priority,iteration_id,created,modified";
const tapdBugFields = "id,title,description,status,current_owner,severity,priority,iteration_id,created,modified";
const tapdTaskFields = "id,name,description,status,owner,priority_label,story_id,iteration_id,created,modified";

/**
 * 同步服务所需的需求与配置持久化仓储契约（对应 Go `IssueStoreAdapter` 接口）。
 *
 * @typedef {Object} IssueStoreAdapter
 * @property {function(): Array<Object>} Issues 列出全部需求。
 * @property {function(string): [Object, boolean]} Issue 按 ID 查询需求。
 * @property {function(): Array<Object>} Repositories 列出全部仓库。
 * @property {function(string): [Object, boolean]} Repository 按 ID 查询仓库。
 * @property {function(): Array<Object>} Projects 列出全部项目。
 * @property {function(string): [Object, boolean]} Project 按 ID 查询项目。
 * @property {function(Object): void} PutIssue 写入或更新需求。
 * @property {function(Object): void} PutSyncedIssue 写入或更新同步来源需求。
 * @property {function(string): void} DeleteIssue 删除需求。
 * @property {function(Object): void} PutSyncConfig 持久化同步配置。
 * @property {function(): Object} SyncConfig 读取同步配置。
 */

/**
 * 项目级外部同步鉴权所需的仓储契约（对应 Go `ProjectAuthStore` 接口）。
 *
 * @typedef {Object} ProjectAuthStore
 * @property {function(): Array<Object>} Projects 列出全部项目。
 * @property {function(string): [Object, boolean]} Project 按 ID 查询项目。
 * @property {function(): Array<Object>} Repositories 列出全部仓库。
 * @property {function(number): [Object, boolean]} User 按 ID 查询用户。
 * @property {function(): Array<Object>} MCPServers 列出全部 MCP 服务定义。
 */

/**
 * TAPD 处理人匹配平台用户时使用的目录契约（对应 Go `tapdUserDirectory` 接口）。
 *
 * @typedef {Object} tapdUserDirectory
 * @property {function(): Array<Object>} Users 列出全部用户。
 * @property {function(string): [Object, boolean]} UserByLoginName 按登录名查询用户。
 */

/**
 * 同步配置内存持有者（对应 Go `syncConfigHolder` 结构体）。
 */
class syncConfigHolder {
  /**
   * 创建同步配置持有者，按 Go 零值初始化 `data`。
   *
   * @param {Partial<syncConfigHolder>} [init={}] 可选初始字段值。
   * @returns {syncConfigHolder} 新的 `syncConfigHolder` 实例。
   */
  constructor(init = {}) {
    this.data = init.data ?? new SyncConfig();
  }

  /**
   * 读取当前同步配置对象。
   *
   * @returns {SyncConfig} 当前同步配置。
   */
  Get() {
    return this.data;
  }

  /**
   * 更新当前同步配置对象。
   *
   * @param {SyncConfig} cfg 新的同步配置。
   * @returns {void} 无返回值。
   */
  Set(cfg) {
    this.data = cfg;
  }
}

/**
 * 工蜂 Issue 原始响应模型（对应 Go `gongfengIssue` 结构体）。
 */
class gongfengIssue {
  /**
   * 创建工蜂 Issue 对象，兼容 JSON 小写字段与 Go 大写字段初始化。
   *
   * @param {Object} [init={}] 原始 JSON 或结构体初始值。
   * @returns {gongfengIssue} 新的 `gongfengIssue` 实例。
   */
  constructor(init = {}) {
    this.ID = init.ID ?? init.id ?? 0;
    this.IID = init.IID ?? init.iid ?? 0;
    this.Title = init.Title ?? init.title ?? "";
    this.Description = init.Description ?? init.description ?? "";
    this.State = init.State ?? init.state ?? "";
    this.Priority = init.Priority ?? init.priority ?? null;
    this.Author = {
      Username: init.Author?.Username ?? init.author?.username ?? "",
      Name: init.Author?.Name ?? init.author?.name ?? "",
    };
    const rawAssignee = init.Assignee ?? init.assignee ?? null;
    this.Assignee = rawAssignee
      ? { Username: rawAssignee.Username ?? rawAssignee.username ?? "", Name: rawAssignee.Name ?? rawAssignee.name ?? "" }
      : null;
    this.Labels = (init.Labels ?? init.labels ?? []).map((l) => ({ Name: l?.Name ?? l?.name ?? "" }));
    this.CreatedAt = init.CreatedAt ?? init.created_at ?? "";
    this.UpdatedAt = init.UpdatedAt ?? init.updated_at ?? "";
  }
}

/**
 * TAPD 需求/缺陷/任务统一原始响应模型（对应 Go `tapdStory` 结构体）。
 */
class tapdStory {
  /**
   * 创建 TAPD 工作项对象，兼容 JSON 小写字段与 Go 大写字段初始化。
   *
   * @param {Object} [init={}] 原始 JSON 或结构体初始值。
   * @returns {tapdStory} 新的 `tapdStory` 实例。
   */
  constructor(init = {}) {
    this.ID = init.ID ?? (init.id != null ? String(init.id) : "");
    this.Name = init.Name ?? init.name ?? "";
    this.Description = init.Description ?? init.description ?? "";
    this.Status = init.Status ?? init.status ?? "";
    this.Priority = init.Priority ?? init.priority ?? "";
    this.PriorityLabel = init.PriorityLabel ?? init.priority_label ?? "";
    this.StoryID = init.StoryID ?? (init.story_id != null ? String(init.story_id) : "");
    this.Owner = init.Owner ?? init.owner ?? "";
    this.IterationID = init.IterationID ?? (init.iteration_id != null ? String(init.iteration_id) : "");
    this.Created = init.Created ?? init.created ?? "";
    this.Modified = init.Modified ?? init.modified ?? "";
    this.CurrentOwner = init.CurrentOwner ?? init.current_owner ?? "";
    this.Severity = init.Severity ?? init.severity ?? "";
  }
}

/**
 * 单个 TAPD 需求池定位信息（对应 Go `tapdPool` 结构体）。
 */
class tapdPool {
  /**
   * 创建 TAPD 需求池对象，按 Go 零值初始化字段。
   *
   * @param {Partial<tapdPool>} [init={}] 可选初始字段值。
   * @returns {tapdPool} 新的 `tapdPool` 实例。
   */
  constructor(init = {}) {
    this.ProjectID = init.ProjectID ?? "";
    this.WorkspaceID = init.WorkspaceID ?? "";
    this.IterationID = init.IterationID ?? "";
  }
}

/**
 * 外部需求跟踪系统双向同步服务（对应 Go `Service` 结构体）。
 */
class Service {
  /**
   * 创建同步服务实例，按 Go 零值初始化字段。
   *
   * @param {Partial<Service>} [init={}] 可选初始字段值。
   * @returns {Service} 新的 `Service` 实例。
   */
  constructor(init = {}) {
    this.githubAPIBase = init.githubAPIBase ?? "";
    this.gitHostAPIBase = init.gitHostAPIBase ?? "";
    this.cfg = init.cfg ?? new syncConfigHolder();
    this.gongfeng = init.gongfeng ?? null;
    this.tapd = init.tapd ?? null;
    this.authToken = init.authToken ?? "";
    this.gfSource = init.gfSource ?? "";
    this.tapdSource = init.tapdSource ?? "";
    this.mrCache = init.mrCache ?? new Map();
    this.landedOnDefault = init.landedOnDefault ?? new Map();
    this.logs = init.logs ?? [];
    this.syncing = init.syncing ?? false;
    this.ticker = init.ticker ?? null;
    this.stopped = init.stopped ?? false;
    this.mrTicker = init.mrTicker ?? null;
    this.mrStopped = init.mrStopped ?? false;
    this.deliveryReconciled = init.deliveryReconciled ?? false;
    this.projectAuth = init.projectAuth ?? null;
  }

  /**
   * 更新同步配置并重建默认 MCP 客户端。
   *
   * @param {SyncConfig} cfg 同步配置对象。
   * @returns {void} 无返回值。
   */
  Configure(cfg) {
    this.ConfigureWithCatalog(cfg, null);
  }

  /**
   * 结合 MCP 资产目录更新同步配置并重建工蜂/TAPD MCP 客户端。
   *
   * @param {SyncConfig} cfg 同步配置对象。
   * @param {Array<Object> | null} servers MCP 服务定义列表。
   * @returns {void} 无返回值。
   */
  ConfigureWithCatalog(cfg, servers) {
    this.cfg.Set(cfg);
    const gf = bindTrackerMCP("gongfeng", cfg, servers, this.authToken);
    const tapd = bindTrackerMCP("tapd", cfg, servers, this.authToken);
    this.gfSource = gf.Source;
    this.tapdSource = tapd.Source;
    this.gongfeng = gf.URL !== "" ? NewMCPClient(gf.URL, gf.Headers) : null;
    this.tapd = tapd.URL !== "" ? NewMCPClient(tapd.URL, tapd.Headers) : null;
  }

  /**
   * 启用项目级鉴权模式：后续外部同步按目标项目绑定其专属 MCP 资产并以项目 Owner 身份调用。
   *
   * @param {SyncConfig} cfg 同步配置对象。
   * @param {ProjectAuthStore | null} store 项目鉴权仓储。
   * @returns {void} 无返回值。
   */
  ConfigureWithStore(cfg, store) {
    this.projectAuth = store;
    const servers = store != null ? store.MCPServers() : null;
    this.ConfigureWithCatalog(cfg, servers);
  }

  /**
   * 解析指定项目的 TAPD 或工蜂 MCP 客户端及认证来源说明。
   *
   * @param {string} kind 目标类型（`"tapd"` 或 `"gongfeng"`）。
   * @param {string} projectID 平台项目 ID。
   * @returns {[Object, string]} 二元组 `[mcpClient, source]`。
   */
  trackerClientForProject(kind, projectID) {
    if (this.projectAuth == null) {
      if ((kind ?? "").trim().toLowerCase() === "tapd") {
        if (this.tapd == null) {
          throw new Error("tapd client not configured");
        }
        return [this.tapd, this.tapdSource];
      }
      if (this.gongfeng == null) {
        throw new Error("gongfeng client not configured");
      }
      return [this.gongfeng, this.gfSource];
    }
    const [project, ok] = this.projectAuth.Project((projectID ?? "").trim());
    if (!ok) {
      throw new Error(`项目 ${projectID} 不存在`);
    }
    if (project.OwnerID <= 0) {
      throw new Error(`项目 ${project.ID} 未设置 Owner`);
    }
    const [owner, ownerOK] = this.projectAuth.User(project.OwnerID);
    if (!ownerOK) {
      throw new Error(`项目 ${project.ID} 的 Owner 不存在`);
    }
    const binding = bindProjectOwnerTrackerMCP(kind, this.cfg.Get(), this.projectAuth.MCPServers(), project.ID, owner);
    return [NewMCPClient(binding.URL, binding.Headers), binding.Source];
  }

  /**
   * 解析写回原单评论使用的 MCP 客户端：若需求已指定责任人则以责任人身份绑定，否则回退项目 Owner。
   *
   * @param {string} kind 目标类型。
   * @param {string} projectID 项目 ID。
   * @param {Object} issue 需求对象。
   * @returns {[Object, string]} 二元组 `[mcpClient, source]`。
   */
  trackerClientForWriteBack(kind, projectID, issue) {
    if (this.projectAuth == null) {
      return this.trackerClientForProject(kind, projectID);
    }
    const [project, ok] = this.projectAuth.Project((projectID ?? "").trim());
    if (!ok) {
      throw new Error(`项目 ${projectID} 不存在`);
    }
    if ((issue.AssigneeUserID ?? 0) > 0) {
      const [user, userOK] = this.projectAuth.User(issue.AssigneeUserID);
      if (!userOK) {
        throw new Error("需求责任人未关联有效用户，无法写回原单");
      }
      const binding = bindProjectUserTrackerMCP(
        kind,
        this.cfg.Get(),
        this.projectAuth.MCPServers(),
        project.ID,
        user,
        "责任人"
      );
      return [NewMCPClient(binding.URL, binding.Headers), binding.Source];
    }
    return this.trackerClientForProject(kind, project.ID);
  }

  /**
   * 根据远端工蜂项目标识查找首个绑定的本地项目并构造对应工蜂 MCP 客户端。
   *
   * @param {string} remoteProject 远端工蜂项目路径或 ID。
   * @returns {[Object, string]} 二元组 `[mcpClient, source]`。
   */
  gongfengClientForRemoteProject(remoteProject) {
    if (this.projectAuth != null) {
      remoteProject = (remoteProject ?? "").trim();
      for (const repo of this.projectAuth.Repositories() ?? []) {
        if ((repo.GongfengProjectID ?? "").trim() === remoteProject) {
          return this.trackerClientForProject("gongfeng", repo.ProjectID);
        }
      }
      throw new Error(`工蜂项目 ${remoteProject} 未绑定本地项目`);
    }
    return this.trackerClientForProject("gongfeng", "");
  }

  /**
   * 设置 MCP 网关兜底 Bearer 令牌（不含 `"Bearer "` 前缀）。
   *
   * @param {string} token 令牌字符串。
   * @returns {void} 无返回值。
   */
  SetAuthToken(token) {
    this.authToken = token;
  }

  /**
   * 按当前配置启动后台自动拉取定时循环（最小周期 30 秒）。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @returns {void} 无返回值。
   */
  StartAutoSync(store) {
    this.stopAutoSyncLocked();
    const cfg = this.cfg.Get();
    if (!cfg.AutoSyncEnabled || cfg.AutoSyncIntervalSec <= 0) {
      return;
    }
    let interval = cfg.AutoSyncIntervalSec * 1000;
    if (interval < 30 * 1000) {
      interval = 30 * 1000;
    }
    this.stopped = false;
    this.ticker = setInterval(() => {
      if (this.stopped) {
        return;
      }
      try {
        this.PullAll(store);
      } catch (err) {
        console.log(`auto-sync error: ${err.message}`);
      }
    }, interval);
  }

  /**
   * 停止后台自动同步定时器。
   *
   * @returns {void} 无返回值。
   */
  StopAutoSync() {
    this.stopAutoSyncLocked();
  }

  /**
   * 内部停止自动同步定时器实现。
   *
   * @returns {void} 无返回值。
   */
  stopAutoSyncLocked() {
    this.stopped = true;
    if (this.ticker != null) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  /**
   * 返回最近最多 100 条同步日志（按时间倒序排列）。
   *
   * @returns {SyncLog[]} 同步日志数组。
   */
  Logs() {
    const out = [...this.logs].reverse();
    if (out.length > 100) {
      return out.slice(0, 100);
    }
    return out;
  }

  /**
   * 追加一条同步日志，内存最多保留最新 200 条。
   *
   * @param {SyncLog} l 同步日志对象。
   * @returns {void} 无返回值。
   */
  addLog(l) {
    this.logs.push(l);
    if (this.logs.length > 200) {
      this.logs = this.logs.slice(this.logs.length - 200);
    }
  }

  /**
   * 尝试占用全局同步状态标志，防止重入并发拉取。
   *
   * @returns {boolean} 是否成功进入同步态。
   */
  beginSync() {
    if (this.syncing) {
      return false;
    }
    this.syncing = true;
    return true;
  }

  /**
   * 释放全局同步状态标志。
   *
   * @returns {void} 无返回值。
   */
  endSync() {
    this.syncing = false;
  }

  /**
   * 返回当前是否正处于同步执行中。
   *
   * @returns {boolean} 是否正在同步。
   */
  IsSyncing() {
    return this.syncing;
  }

  /**
   * 全量拉取所有已绑定 GitHub/工蜂仓库的 Issues 与项目配置的 TAPD 需求池，去重合并后持久化同步状态。
   * 使用场景：手动触发全量同步或后台自动同步定时触发。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @returns {void} 无返回值。
   */
  PullAll(store) {
    if (!this.beginSync()) {
      throw new Error("sync already in progress");
    }
    try {
      let lastErr = null;
      const repositories = store.Repositories() ?? [];
      for (const repo of repositories) {
        if (repo.Provider === "github") {
          const started = new Date();
          let n = 0;
          let err = null;
          try {
            n = this.pullGitHubIssues(store, repo);
          } catch (e) {
            err = e;
          }
          const status = err != null ? "failed" : "success";
          const message = err != null ? err.message : `GitHub: imported ${n} work items`;
          this.addLog(
            new SyncLog({
              ID: `sync-${started.getTime() * 1e6}`,
              Direction: "pull",
              Source: "github",
              Action: "sync_issues",
              Status: status,
              Message: message,
              ProjectID: repo.ProjectID,
              StartedAt: started,
              FinishedAt: new Date(),
            })
          );
          if (err != null) {
            lastErr = err;
          }
          continue;
        }
        if (repo.Provider !== "gongfeng" || (repo.GongfengProjectID ?? "") === "") {
          continue;
        }
        let client;
        let source;
        try {
          [client, source] = this.trackerClientForProject("gongfeng", repo.ProjectID);
        } catch (err) {
          lastErr = err;
          continue;
        }
        try {
          this.pullGongfengIssues(client, store, repo);
        } catch (err) {
          lastErr = new Error(this.authError("工蜂", source, err));
        }
      }

      try {
        this.pullTAPDStories(store);
      } catch (err) {
        if (lastErr == null) {
          lastErr = err;
        } else {
          lastErr = new Error(`${lastErr.message}；${err.message}`);
        }
      }

      pruneDuplicateExternalIssues(store);

      const cfg = new SyncConfig({
        ...this.cfg.Get(),
        LastSyncAt: new Date(),
        LastSyncStatus: lastErr != null ? "failed" : "success",
        LastSyncError: lastErr != null ? lastErr.message : "",
      });
      this.cfg.Set(cfg);
      try {
        store.PutSyncConfig(cfg);
      } catch {
        // 忽略同步配置写回异常。
      }
      if (lastErr != null) {
        throw lastErr;
      }
    } finally {
      this.endSync();
    }
  }

  /**
   * 按定时任务指定的单一数据源（`github` / `gongfeng` / `tapd`）执行定向拉取。
   * 使用场景：定时同步任务拉取目标项目或迭代的需求池。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {Object} job 定时任务对象（`domain.ScheduleJob`）。
   * @returns {[number, string[] | null]} 二元组 `[count, issueIDs]`。
   */
  PullScheduleJob(store, job) {
    if (!this.beginSync()) {
      throw new Error("sync already in progress");
    }
    try {
      const source = (job.Source ?? "").trim().toLowerCase();
      switch (source) {
        case "github": {
          let count = 0;
          let last = null;
          for (const repo of store.Repositories() ?? []) {
            if (repo.Provider === "github" && ((job.ProjectID ?? "") === "" || repo.ProjectID === job.ProjectID)) {
              try {
                count += this.pullGitHubIssues(store, repo);
              } catch (err) {
                last = err;
              }
            }
          }
          if (last != null) {
            throw last;
          }
          return [count, null];
        }
        case "gongfeng": {
          let count = 0;
          let last = null;
          for (const repo of store.Repositories() ?? []) {
            if ((job.ProjectID ?? "") !== "" && repo.ProjectID !== job.ProjectID) {
              continue;
            }
            if (repo.Provider !== "gongfeng" || (repo.GongfengProjectID ?? "") === "") {
              continue;
            }
            let client;
            try {
              [client] = this.trackerClientForProject("gongfeng", repo.ProjectID);
            } catch (err) {
              last = err;
              continue;
            }
            try {
              count += this.pullGongfengIssues(client, store, repo);
            } catch (err) {
              last = err;
            }
          }
          if (last != null) {
            throw last;
          }
          return [count, null];
        }
        case "tapd": {
          if ((job.TAPDWorkspaceID ?? "").trim() === "" || (job.TAPDIterationID ?? "").trim() === "") {
            throw new Error("schedule job needs TAPD workspace and iteration");
          }
          return this.pullScheduledTAPDPool(store, job);
        }
        default:
          throw new Error(`unknown schedule source "${job.Source}"`);
      }
    } finally {
      this.endSync();
    }
  }

  /**
   * 分页拉取单个工蜂仓库的 `opened` 与 `closed` Issues 并增量写入本地需求库。
   *
   * @param {Object} client 工蜂 MCP 客户端。
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {Object} repo 仓库对象。
   * @returns {number} 本次同步写入的条数。
   */
  pullGongfengIssues(client, store, repo) {
    const started = new Date();
    // 键为整数 IID，对应 Go `map[int]gongfengIssue`（非字符串键使用 Map）。
    const issuesByIID = new Map();
    for (const state of ["opened", "closed"]) {
      for (let page = 1; page <= 20; page++) {
        let raw;
        try {
          raw = client.CallTool("search_project_issues", {
            project_id: repo.GongfengProjectID,
            per_page: 100,
            page,
            state,
            order_by: "updated_at",
            sort: "desc",
          });
        } catch (err) {
          this.addLog(
            new SyncLog({
              ID: `sync-${started.getTime() * 1e6}`,
              Direction: "pull",
              Source: "gongfeng",
              Action: "sync_issues",
              Status: "failed",
              Message: actionableAuthError("工蜂", err),
              ProjectID: repo.ProjectID,
              StartedAt: started,
              FinishedAt: new Date(),
            })
          );
          throw err;
        }
        const pageIssues = parseGongfengIssues(raw);
        for (const issue of pageIssues) {
          issuesByIID.set(issue.IID, issue);
        }
        if (pageIssues.length < 100) {
          break;
        }
      }
    }
    const issues = Array.from(issuesByIID.values());
    if (issues.length === 0) {
      this.addLog(
        new SyncLog({
          ID: `sync-${started.getTime() * 1e6}`,
          Direction: "pull",
          Source: "gongfeng",
          Action: "sync_issues",
          Status: "success",
          Message: "工蜂未返回工作项",
          ProjectID: repo.ProjectID,
          StartedAt: started,
          FinishedAt: new Date(),
        })
      );
      return 0;
    }
    let count = 0;
    for (const gi of issues) {
      const [existing, found] = findGongfengIssue(store, repo, gi);
      const issue = gongfengSyncedIssue(repo, gi, existing, found);
      try {
        store.PutSyncedIssue(issue);
        count += 1;
      } catch (err) {
        console.log(`sync gongfeng issue ${gi.IID}: ${err.message}`);
      }
    }
    this.addLog(
      new SyncLog({
        ID: `sync-${started.getTime() * 1e6}`,
        Direction: "pull",
        Source: "gongfeng",
        Action: "sync_issues",
        Status: "success",
        Count: count,
        Message: `同步 ${count} 条工蜂 issue`,
        ProjectID: repo.ProjectID,
        StartedAt: started,
        FinishedAt: new Date(),
      })
    );
    return count;
  }

  /**
   * 将本地需求推送到工蜂创建新 Issue，并将本地 ID 切换为稳定格式 `gf-<repoID>-<iid>`。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {Object} issue 本地需求对象。
   * @returns {Issue} 更新外部引用后的需求对象。
   */
  CreateGongfengIssue(store, issue) {
    const started = new Date();
    const [repo, ok] = store.Repository(issue.RepositoryID);
    if (!ok || repo.Provider !== "gongfeng" || (repo.GongfengProjectID ?? "") === "") {
      throw new Error("issue must bind a valid gongfeng repository");
    }
    const [client] = this.trackerClientForProject("gongfeng", repo.ProjectID);
    const args = {
      project_id: repo.GongfengProjectID,
      title: issue.Title,
      description: issue.Description,
    };
    if ((issue.Priority ?? "") !== "") {
      args["labels"] = "priority-" + issue.Priority;
    }
    let raw;
    try {
      raw = client.CallTool("create_issue", args);
    } catch (err) {
      this.addLog(
        new SyncLog({
          ID: `sync-${started.getTime() * 1e6}`,
          Direction: "push",
          Source: "gongfeng",
          Action: "create_issue",
          Status: "failed",
          Message: actionableAuthError("工蜂", err),
          StartedAt: started,
          FinishedAt: new Date(),
        })
      );
      throw err;
    }
    let gi;
    try {
      gi = new gongfengIssue(decodeCreatedRecord(raw));
    } catch (err) {
      throw new Error(`decode created issue: ${err.message}`, { cause: err });
    }
    issue.Source = "gongfeng";
    issue.ExternalRef = new ExternalRef({
      Source: "gongfeng",
      ExternalID: String(gi.ID),
      ExternalIID: gi.IID,
      ExternalURL: (repo.WebURL ?? "").replace(/\/$/, "") + `/issues/${gi.IID}`,
      ExternalState: gi.State,
      ExternalType: "issue",
      SyncedAt: new Date(),
    });
    if (gi.IID > 0) {
      issue.Number = gi.IID;
      const stableID = `gf-${repo.ID}-${gi.IID}`;
      const oldID = issue.ID;
      issue.ID = stableID;
      if (oldID !== "" && oldID !== stableID && !oldID.startsWith("gf-")) {
        try {
          store.DeleteIssue(oldID);
        } catch {
          // 忽略旧临时行删除失败。
        }
      }
    }
    try {
      store.PutIssue(issue);
    } catch {
      // 忽略落库失败。
    }
    this.addLog(
      new SyncLog({
        ID: `sync-${started.getTime() * 1e6}`,
        Direction: "push",
        Source: "gongfeng",
        Action: "create_issue",
        Status: "success",
        Count: 1,
        Message: `创建工蜂 issue #${gi.IID}: ${gi.Title}`,
        ProjectID: issue.ProjectID,
        StartedAt: started,
        FinishedAt: new Date(),
      })
    );
    return issue;
  }

  /**
   * 将需求澄清摘要以评论形式写回关联的外部工单（工蜂或 TAPD），避免覆盖原始描述而被后续拉取冲掉。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {Object} issue 需求对象。
   * @param {string} body 澄清摘要正文。
   * @returns {void} 无返回值。
   */
  WriteBackClarification(store, issue, body) {
    body = (body ?? "").trim();
    if (body === "") {
      throw new Error("clarification summary is empty");
    }
    if (issue.ExternalRef == null) {
      return;
    }
    switch ((issue.Source ?? "").trim().toLowerCase()) {
      case "gongfeng": {
        const [repo, ok] = store.Repository(issue.RepositoryID);
        if (!ok || (repo.GongfengProjectID ?? "").trim() === "") {
          throw new Error("issue must bind a valid gongfeng repository");
        }
        const issueID = Number.parseInt((issue.ExternalRef.ExternalID ?? "").trim(), 10);
        if (!Number.isFinite(issueID) || issueID <= 0) {
          throw new Error("gongfeng external issue id is invalid");
        }
        const [client] = this.trackerClientForWriteBack("gongfeng", repo.ProjectID, issue);
        client.CallTool("create_issue_note", {
          project_id: repo.GongfengProjectID,
          issue_id: issueID,
          note_message: body,
        });
        return;
      }
      case "tapd": {
        const [project, ok] = store.Project(issue.ProjectID);
        if (!ok) {
          throw new Error(`project "${issue.ProjectID}" does not exist`);
        }
        let workspaceID = tapdWorkspaceFromURL(issue.ExternalRef.ExternalURL);
        if (workspaceID === "") {
          workspaceID = (project.TAPDWorkspaceID ?? "").trim();
        }
        if (workspaceID === "") {
          throw new Error(`project "${issue.ProjectID}" needs tapdWorkspaceId configured`);
        }
        const entryID = (issue.ExternalRef.ExternalID ?? "").trim();
        if (entryID === "") {
          throw new Error("tapd external work item id is missing");
        }
        const [client] = this.trackerClientForWriteBack("tapd", project.ID, issue);
        client.CallTool("proxy_execute_tool", {
          tool_name: "comments_create",
          tool_args: {
            workspace_id: workspaceID,
            entry_type: tapdExternalType(issue),
            entry_id: entryID,
            description: body,
          },
        });
        return;
      }
      default:
        return;
    }
  }

  /**
   * 收集所有配置了 TAPD 工作空间与迭代 ID 的项目需求池（按 `workspace|iteration` 去重）。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @returns {tapdPool[]} 去重后的 TAPD 需求池数组。
   */
  tapdPools(store) {
    const pools = [];
    const seenKey = {};
    for (const p of store.Projects() ?? []) {
      const ws = (p.TAPDWorkspaceID ?? "").trim();
      const it = (p.TAPDIterationID ?? "").trim();
      if (ws === "" || it === "") {
        continue;
      }
      const key = ws + "|" + it;
      if (seenKey[key]) {
        continue;
      }
      seenKey[key] = true;
      pools.push(new tapdPool({ ProjectID: p.ID, WorkspaceID: ws, IterationID: it }));
    }
    return pools;
  }

  /**
   * 拉取全部项目配置的 TAPD 需求与缺陷池；仅在全部需求池均成功时对账移除已移出迭代的本地条目。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @returns {number} 拉取同步总条数。
   */
  pullTAPDStories(store) {
    const started = new Date();
    const pools = this.tapdPools(store);
    if (pools.length === 0) {
      return 0;
    }
    const seen = {};
    let total = 0;
    let lastErr = null;
    for (const pool of pools) {
      let client;
      let source;
      try {
        [client, source] = this.trackerClientForProject("tapd", pool.ProjectID);
      } catch (err) {
        lastErr = err;
        this.addLog(
          new SyncLog({
            ID: `sync-${started.getTime() * 1e6}`,
            Direction: "pull",
            Source: "tapd",
            Action: "sync_stories",
            Status: "failed",
            Count: 0,
            Message: actionableAuthError("TAPD", err),
            ProjectID: pool.ProjectID,
            StartedAt: started,
            FinishedAt: new Date(),
          })
        );
        continue;
      }
      try {
        const n = this.pullTAPDPool(client, store, pool, seen);
        total += n;
      } catch (err) {
        lastErr = new Error(`项目 ${pool.ProjectID}：${this.authError("TAPD", source, err)}`);
        this.addLog(
          new SyncLog({
            ID: `sync-${started.getTime() * 1e6}`,
            Direction: "pull",
            Source: "tapd",
            Action: "sync_stories",
            Status: "failed",
            Count: 0,
            Message: actionableAuthError("TAPD", err),
            ProjectID: pool.ProjectID,
            StartedAt: started,
            FinishedAt: new Date(),
          })
        );
      }
    }
    let removed = 0;
    if (lastErr == null) {
      removed = reconcileTAPDIssues(store, seen);
    }
    if (lastErr != null) {
      throw lastErr;
    }
    this.addLog(
      new SyncLog({
        ID: `sync-${started.getTime() * 1e6}`,
        Direction: "pull",
        Source: "tapd",
        Action: "sync_stories",
        Status: "success",
        Count: total,
        Message: `同步 ${pools.length} 个需求池：拉取 ${total} 条（需求+缺陷），清理 ${removed} 条`,
        StartedAt: started,
        FinishedAt: new Date(),
      })
    );
    return total;
  }

  /**
   * 仅拉取定时任务指定的单个 TAPD 迭代池（非破坏性，不对账删除其他项目池的需求）。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {Object} job 定时任务对象。
   * @returns {[number, string[]]} 二元组 `[count, issueIDs]`。
   */
  pullScheduledTAPDPool(store, job) {
    const started = new Date();
    const projectID = (job.ProjectID ?? "").trim() || "platform";
    const pool = new tapdPool({
      ProjectID: projectID,
      WorkspaceID: (job.TAPDWorkspaceID ?? "").trim(),
      IterationID: (job.TAPDIterationID ?? "").trim(),
    });
    const seen = {};
    const [client] = this.trackerClientForProject("tapd", projectID);
    let count = 0;
    let err = null;
    try {
      count = this.pullTAPDPool(client, store, pool, seen);
    } catch (e) {
      err = e;
    }
    const status = err != null ? "failed" : "success";
    const message = err != null ? actionableAuthError("TAPD", err) : tapdPullMessage(pool.IterationID, count, 0);
    this.addLog(
      new SyncLog({
        ID: `sync-${started.getTime() * 1e6}`,
        Direction: "pull",
        Source: "tapd",
        Action: "sync_stories",
        Status: status,
        Count: count,
        Message: message,
        ProjectID: projectID,
        StartedAt: started,
        FinishedAt: new Date(),
      })
    );
    if (err != null) {
      throw err;
    }
    return [count, scheduledTAPDIssueIDs(store, projectID, seen)];
  }

  /**
   * 分页拉取单个 TAPD 需求池中的需求与缺陷并写入仓储，同时记录所有外部 ID 到 `seen`。
   *
   * @param {Object} client TAPD MCP 客户端。
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {tapdPool} pool 目标需求池。
   * @param {Object.<string, boolean>} seen 已见外部 ID 集合。
   * @returns {number} 同步写入条数（需求 + 缺陷）。
   */
  pullTAPDPool(client, store, pool, seen) {
    const pageSize = 50;
    const stories = [];
    for (let page = 1; page <= 40; page++) {
      const raw = client.CallTool("proxy_execute_tool", {
        tool_name: "stories_get",
        tool_args: {
          workspace_id: pool.WorkspaceID,
          iteration_id: pool.IterationID,
          limit: pageSize,
          page,
          fields: tapdStoryFields,
        },
      });
      const pageStories = parseTAPDStories(raw);
      stories.push(...pageStories);
      if (pageStories.length < pageSize) {
        break;
      }
    }
    let count = 0;
    for (const st of stories) {
      st.ID = (st.ID ?? "").trim();
      if (st.ID === "" || seen[st.ID]) {
        continue;
      }
      seen[st.ID] = true;
      try {
        this.upsertTAPDStory(store, pool.ProjectID, pool.WorkspaceID, st, 0, false);
        count += 1;
      } catch (err) {
        console.log(`sync tapd story ${st.ID}: ${err.message}`);
      }
    }
    const bugCount = this.pullTAPDBugs(client, store, pool, seen, pageSize);
    return count + bugCount;
  }

  /**
   * 分页拉取单个 TAPD 需求池中的缺陷并写入为 `kind="bug"` 的需求（无缺陷时的空结果错误视作正常结束）。
   *
   * @param {Object} client TAPD MCP 客户端。
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {tapdPool} pool 目标需求池。
   * @param {Object.<string, boolean>} seen 已见外部 ID 集合。
   * @param {number} pageSize 每页拉取条数。
   * @returns {number} 同步写入的缺陷条数。
   */
  pullTAPDBugs(client, store, pool, seen, pageSize) {
    const bugs = [];
    for (let page = 1; page <= 40; page++) {
      let raw;
      try {
        raw = client.CallTool("proxy_execute_tool", {
          tool_name: "bugs_get",
          tool_args: {
            workspace_id: pool.WorkspaceID,
            iteration_id: pool.IterationID,
            limit: pageSize,
            page,
            fields: tapdBugFields,
          },
        });
      } catch (err) {
        if (isTAPDEmptyError(err)) {
          break;
        }
        throw err;
      }
      const pageBugs = parseTAPDBugs(raw);
      bugs.push(...pageBugs);
      if (pageBugs.length < pageSize) {
        break;
      }
    }
    let count = 0;
    for (const bg of bugs) {
      bg.ID = (bg.ID ?? "").trim();
      if (bg.ID === "" || seen[bg.ID]) {
        continue;
      }
      seen[bg.ID] = true;
      try {
        this.upsertTAPDBug(store, pool.ProjectID, pool.WorkspaceID, bg, 0, false);
        count += 1;
      } catch (err) {
        console.log(`sync tapd bug ${bg.ID}: ${err.message}`);
      }
    }
    return count;
  }

  /**
   * 按用户粘贴的 TAPD 网页链接导入单条需求、缺陷或任务到指定项目，不要求属于项目配置的迭代池。
   * 使用场景：前端「通过链接导入 TAPD 工作项」接口。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {string} projectID 目标项目 ID。
   * @param {string} rawURL 粘贴的 TAPD 链接或文本。
   * @param {number} fallbackUserID 当 TAPD 处理人无法匹配平台用户时的兜底责任人 ID。
   * @returns {Issue} 导入并持久化后的需求对象。
   */
  ImportTAPDStory(store, projectID, rawURL, fallbackUserID) {
    const started = new Date();
    projectID = (projectID ?? "").trim();
    if (projectID === "") {
      throw new Error("projectId is required");
    }
    const [, ok] = store.Project(projectID);
    if (!ok) {
      throw new Error(`项目 ${projectID} 不存在`);
    }
    const ref = ParseTAPDStoryURL(rawURL);
    let client;
    try {
      [client] = this.trackerClientForProject("tapd", projectID);
    } catch (err) {
      this.addLog(
        new SyncLog({
          ID: `sync-${started.getTime() * 1e6}`,
          Direction: "pull",
          Source: "tapd",
          Action: "import_story",
          Status: "failed",
          Message: actionableAuthError("TAPD", err),
          ProjectID: projectID,
          StartedAt: started,
          FinishedAt: new Date(),
        })
      );
      throw err;
    }
    let raw;
    try {
      raw = callTAPDRecordGet(client, ref.Kind, ref.WorkspaceID, ref.StoryID);
    } catch (err) {
      this.addLog(
        new SyncLog({
          ID: `sync-${started.getTime() * 1e6}`,
          Direction: "pull",
          Source: "tapd",
          Action: "import_story",
          Status: "failed",
          Message: actionableAuthError("TAPD", err),
          ProjectID: projectID,
          StartedAt: started,
          FinishedAt: new Date(),
        })
      );
      throw err;
    }
    const st = pickTAPDRecord(raw, ref.Kind, ref.StoryID);
    const issue = this.upsertTAPDByKind(store, ref.Kind, projectID, ref.WorkspaceID, st, fallbackUserID, true);
    const recordLabel = tapdRecordLabel(ref.Kind);
    this.addLog(
      new SyncLog({
        ID: `sync-${started.getTime() * 1e6}`,
        Direction: "pull",
        Source: "tapd",
        Action: "import_story",
        Status: "success",
        Count: 1,
        Message: `导入 TAPD ${recordLabel} ${st.ID}: ${st.Name}`,
        ProjectID: projectID,
        StartedAt: started,
        FinishedAt: new Date(),
      })
    );
    return issue;
  }

  /**
   * 按已有需求的 TAPD 外部引用重新拉取最新标题、描述、优先级与原始状态，保留本地生命周期与澄清状态。
   * 使用场景：需求详情页手动点击「重新同步」。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {Object} issue 待重新同步的需求对象。
   * @returns {Issue} 更新后的需求对象。
   */
  ResyncTAPDIssue(store, issue) {
    const started = new Date();
    if ((issue.ProjectID ?? "").trim() === "") {
      throw new Error("projectId is required");
    }
    const ref = issue.ExternalRef;
    if (issue.Source !== "tapd" || ref == null || (ref.ExternalID ?? "").trim() === "") {
      throw new Error("仅 TAPD 来源的需求支持重新同步");
    }
    const kind = tapdExternalType(issue);
    let workspaceID = tapdWorkspaceFromURL(ref.ExternalURL);
    if (workspaceID === "") {
      const [project, ok] = store.Project(issue.ProjectID);
      if (ok) {
        workspaceID = (project.TAPDWorkspaceID ?? "").trim();
      }
    }
    if (workspaceID === "") {
      throw new Error("无法确定 TAPD 项目 ID，请先在项目设置中配置 TAPD 工作空间");
    }
    let client;
    try {
      [client] = this.trackerClientForProject("tapd", issue.ProjectID);
    } catch (err) {
      this.addLog(
        new SyncLog({
          ID: `sync-${started.getTime() * 1e6}`,
          Direction: "pull",
          Source: "tapd",
          Action: "resync",
          Status: "failed",
          Message: actionableAuthError("TAPD", err),
          ProjectID: issue.ProjectID,
          StartedAt: started,
          FinishedAt: new Date(),
        })
      );
      throw err;
    }
    let raw;
    try {
      raw = callTAPDRecordGet(client, kind, workspaceID, ref.ExternalID);
    } catch (err) {
      this.addLog(
        new SyncLog({
          ID: `sync-${started.getTime() * 1e6}`,
          Direction: "pull",
          Source: "tapd",
          Action: "resync",
          Status: "failed",
          Message: actionableAuthError("TAPD", err),
          ProjectID: issue.ProjectID,
          StartedAt: started,
          FinishedAt: new Date(),
        })
      );
      throw err;
    }
    const st = pickTAPDRecord(raw, kind, ref.ExternalID);
    const updated = this.upsertTAPDByKind(store, kind, issue.ProjectID, workspaceID, st, 0, false);
    const recordLabel = tapdRecordLabel(kind);
    this.addLog(
      new SyncLog({
        ID: `sync-${started.getTime() * 1e6}`,
        Direction: "pull",
        Source: "tapd",
        Action: "resync",
        Status: "success",
        Count: 1,
        Message: `重新同步 TAPD ${recordLabel} ${st.ID}: ${st.Name}`,
        ProjectID: issue.ProjectID,
        StartedAt: started,
        FinishedAt: new Date(),
      })
    );
    return updated;
  }

  /**
   * 根据 TAPD 工作项类型分发至对应的 upsert 方法。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {string} kind 类型（`"story"` / `"bug"` / `"task"`）。
   * @param {string} projectID 项目 ID。
   * @param {string} workspaceID TAPD 项目 ID。
   * @param {tapdStory} st TAPD 记录对象。
   * @param {number} fallbackUserID 兜底责任人 ID。
   * @param {boolean} gateClarification 是否标记为显式导入（触发澄清门禁）。
   * @returns {Issue} 落库后的需求对象。
   */
  upsertTAPDByKind(store, kind, projectID, workspaceID, st, fallbackUserID, gateClarification) {
    switch (kind) {
      case "task":
        return this.upsertTAPDTask(store, projectID, workspaceID, st, fallbackUserID, gateClarification);
      case "bug":
        return this.upsertTAPDBug(store, projectID, workspaceID, st, fallbackUserID, gateClarification);
      default:
        return this.upsertTAPDStory(store, projectID, workspaceID, st, fallbackUserID, gateClarification);
    }
  }

  /**
   * 将 TAPD 需求（story）写入或更新为本地 `kind="requirement"` 需求。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {string} projectID 项目 ID。
   * @param {string} workspaceID TAPD 项目 ID。
   * @param {tapdStory} st TAPD 需求对象。
   * @param {number} fallbackUserID 兜底责任人 ID。
   * @param {boolean} gateClarification 是否显式导入。
   * @returns {Issue} 落库后的需求对象。
   */
  upsertTAPDStory(store, projectID, workspaceID, st, fallbackUserID, gateClarification) {
    return this.upsertTAPDRecord(store, projectID, workspaceID, st, "requirement", fallbackUserID, gateClarification);
  }

  /**
   * 将 TAPD 缺陷（bug）写入或更新为本地 `kind="bug"` 需求。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {string} projectID 项目 ID。
   * @param {string} workspaceID TAPD 项目 ID。
   * @param {tapdStory} bg TAPD 缺陷对象。
   * @param {number} fallbackUserID 兜底责任人 ID。
   * @param {boolean} gateClarification 是否显式导入。
   * @returns {Issue} 落库后的需求对象。
   */
  upsertTAPDBug(store, projectID, workspaceID, bg, fallbackUserID, gateClarification) {
    return this.upsertTAPDRecord(store, projectID, workspaceID, bg, "bug", fallbackUserID, gateClarification);
  }

  /**
   * 将 TAPD 任务（task）写入或更新为本地 `kind="requirement"`、`ExternalType="task"` 需求。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {string} projectID 项目 ID。
   * @param {string} workspaceID TAPD 项目 ID。
   * @param {tapdStory} task TAPD 任务对象。
   * @param {number} fallbackUserID 兜底责任人 ID。
   * @param {boolean} gateClarification 是否显式导入。
   * @returns {Issue} 落库后的需求对象。
   */
  upsertTAPDTask(store, projectID, workspaceID, task, fallbackUserID, gateClarification) {
    return this.upsertTAPDRecord(store, projectID, workspaceID, task, "task", fallbackUserID, gateClarification);
  }

  /**
   * 统一执行 TAPD 需求/缺陷/任务的本地落库与字段合并，保留已有本地状态与责任人配置。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {string} projectID 项目 ID。
   * @param {string} workspaceID TAPD 项目 ID。
   * @param {tapdStory} st TAPD 记录对象。
   * @param {string} kind 本地类型标识（`"requirement"` / `"bug"` / `"task"`）。
   * @param {number} fallbackUserID 兜底责任人 ID。
   * @param {boolean} gateClarification 是否标记为显式导入。
   * @returns {Issue} 落库后的需求对象。
   */
  upsertTAPDRecord(store, projectID, workspaceID, st, kind, fallbackUserID, gateClarification) {
    st.ID = (st.ID ?? "").trim();
    if (st.ID === "") {
      throw new Error("TAPD 需求缺少 ID");
    }
    let externalType = "story";
    let issueKind = kind;
    if (kind === "bug" || kind === "task") {
      externalType = kind;
    }
    if (kind === "task") {
      issueKind = "requirement";
    }
    const assignee = kind === "bug" ? st.CurrentOwner : st.Owner;
    let status = tapdStatusToStatus(st.Status);
    let priority = tapdPriority(st.Priority);
    if (kind === "bug") {
      status = tapdBugStatusToStatus(st.Status);
    } else if (kind === "task") {
      status = tapdTaskStatusToStatus(st.Status);
      priority = tapdTaskPriority(st.PriorityLabel);
    }
    const [existing, found] = findTAPDRecord(store, st.ID, externalType, workspaceID);
    let issueID = externalType === "task" ? "tapd-task-" + st.ID : `tapd-${st.ID}`;
    if (found) {
      issueID = existing.ID;
    } else {
      const [, occupied] = store.Issue(issueID);
      if (occupied) {
        issueID = `tapd-${workspaceID}-${externalType}-${st.ID}`;
        const [, occupied2] = store.Issue(issueID);
        if (occupied2) {
          throw new Error(`TAPD 工作项 ${st.ID} 的本地 ID 已被占用`);
        }
      }
    }
    if (workspaceID === "" && found && existing.ExternalRef != null) {
      workspaceID = tapdWorkspaceFromURL(existing.ExternalRef.ExternalURL);
    }
    const now = new Date();
    const issue = new Issue({
      ID: issueID,
      ProjectID: projectID,
      Title: st.Name,
      Description: st.Description,
      Priority: priority,
      Status: status,
      CloseSource: closeSourceForStatus(status),
      Kind: issueKind,
      Source: "tapd",
      ExternalRef: new ExternalRef({
        Source: "tapd",
        ExternalID: st.ID,
        ExternalURL: tapdWorkItemURL(workspaceID, externalType, st.ID),
        ExternalState: st.Status,
        ExternalType: externalType,
        SyncedAt: now,
        Imported: gateClarification,
      }),
    });
    if (found) {
      applyExistingIssue(issue, existing);
      if (issue.AssigneeUserID === 0) {
        issue.AssigneeUserID = this.resolveTAPDAssignee(store, projectID, assignee, fallbackUserID);
      }
    } else {
      issue.CreatedAt = parseTime(st.Created);
      issue.AssigneeUserID = this.resolveTAPDAssignee(store, projectID, assignee, fallbackUserID);
    }
    issue.UpdatedAt = now;
    store.PutSyncedIssue(issue);
    const [stored, storedOK] = store.Issue(issue.ID);
    if (storedOK) {
      return stored;
    }
    return issue;
  }

  /**
   * 解析实现了 `tapdUserDirectory` 的用户目录对象（依次检查 `store` 与 `projectAuth`）。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @returns {tapdUserDirectory | null} 用户目录对象或 `null`。
   */
  tapdUserDirectory(store) {
    if (store && typeof store.Users === "function" && typeof store.UserByLoginName === "function") {
      return store;
    }
    if (this.projectAuth && typeof this.projectAuth.Users === "function" && typeof this.projectAuth.UserByLoginName === "function") {
      return this.projectAuth;
    }
    return null;
  }

  /**
   * 按 TAPD 处理人匹配平台用户 ID，未命中时依次回退 `fallbackUserID` 与项目 Owner ID。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {string} projectID 项目 ID。
   * @param {string} owner TAPD 处理人原始字符串。
   * @param {number} fallbackUserID 兜底用户 ID。
   * @returns {number} 解析得到的用户 ID（未找到返回 `0`）。
   */
  resolveTAPDAssignee(store, projectID, owner, fallbackUserID) {
    const [user, ok] = matchUserByTAPDOwner(this.tapdUserDirectory(store), owner);
    if (ok) {
      return user.ID;
    }
    if (fallbackUserID > 0) {
      return fallbackUserID;
    }
    const [project, projOK] = store.Project(projectID);
    if (projOK) {
      return project.OwnerID;
    }
    return 0;
  }

  /**
   * 将本地需求推送到 TAPD 创建新需求（story），并更新本地稳定 ID 与外部引用。
   *
   * @param {IssueStoreAdapter} store 需求仓储适配器。
   * @param {Object} issue 本地需求对象。
   * @returns {Issue} 更新后的需求对象。
   */
  CreateTAPDStory(store, issue) {
    const started = new Date();
    let workspaceID = "";
    let iterationID = "";
    if ((issue.ProjectID ?? "") !== "") {
      const [p, ok] = store.Project(issue.ProjectID);
      if (ok) {
        workspaceID = (p.TAPDWorkspaceID ?? "").trim();
        iterationID = (p.TAPDIterationID ?? "").trim();
      }
    }
    if (workspaceID === "" || iterationID === "") {
      throw new Error(`project "${issue.ProjectID}" needs tapdWorkspaceId and tapdIterationId configured`);
    }
    const [client] = this.trackerClientForProject("tapd", issue.ProjectID);
    let raw;
    try {
      raw = client.CallTool("proxy_execute_tool", {
        tool_name: "stories_create",
        tool_args: {
          workspace_id: workspaceID,
          name: issue.Title,
          description: issue.Description,
          iteration_id: iterationID,
        },
      });
    } catch (err) {
      this.addLog(
        new SyncLog({
          ID: `sync-${started.getTime() * 1e6}`,
          Direction: "push",
          Source: "tapd",
          Action: "create_story",
          Status: "failed",
          Message: actionableAuthError("TAPD", err),
          ProjectID: issue.ProjectID,
          StartedAt: started,
          FinishedAt: new Date(),
        })
      );
      throw err;
    }
    let st;
    try {
      st = new tapdStory(decodeCreatedRecord(raw));
    } catch (err) {
      st = extractTAPDStory(raw);
      if (st.ID === "") {
        throw new Error(`decode created story: ${err.message}`, { cause: err });
      }
    }
    if ((issue.Kind ?? "") === "") {
      issue.Kind = "requirement";
    }
    issue.Source = "tapd";
    issue.ExternalRef = new ExternalRef({
      Source: "tapd",
      ExternalID: st.ID,
      ExternalURL: tapdWorkItemURL(workspaceID, "story", st.ID),
      ExternalState: st.Status,
      ExternalType: "story",
      SyncedAt: new Date(),
      Imported: true,
    });
    if (st.ID !== "") {
      const stableID = `tapd-${st.ID}`;
      const oldID = issue.ID;
      issue.ID = stableID;
      if (oldID !== "" && oldID !== stableID && !oldID.startsWith("tapd-")) {
        try {
          store.DeleteIssue(oldID);
        } catch {
          // 忽略旧行删除异常。
        }
      }
    }
    try {
      store.PutIssue(issue);
    } catch {
      // 忽略落库失败。
    }
    this.addLog(
      new SyncLog({
        ID: `sync-${started.getTime() * 1e6}`,
        Direction: "push",
        Source: "tapd",
        Action: "create_story",
        Status: "success",
        Count: 1,
        Message: `创建 TAPD 需求 ${st.ID}: ${st.Name}`,
        ProjectID: issue.ProjectID,
        StartedAt: started,
        FinishedAt: new Date(),
      })
    );
    return issue;
  }

  /**
   * 格式化同步认证错误，在出现 HTTP 401 时附带当前生效的鉴权来源说明。
   *
   * @param {string} source 平台名称（`"工蜂"` 或 `"TAPD"`）。
   * @param {string} origin 鉴权来源标识。
   * @param {Error} err 原始错误对象。
   * @returns {string} 面向用户的可操作错误文案。
   */
  authError(source, origin, err) {
    const message = actionableAuthError(source, err);
    if (origin !== "" && message.includes("401")) {
      return message + "（当前鉴权：" + origin + "）";
    }
    return message;
  }
}

/**
 * 创建新的跟踪同步服务实例。
 * 使用场景：控制面启动装配 `tracker.Service`。
 *
 * @returns {Service} 新的 `Service` 实例。
 */
function NewService() {
  return new Service({ cfg: new syncConfigHolder() });
}

/**
 * 将单条工蜂 Issue 映射为本地 `domain.Issue`；若本地已存在则保留平台拥有的状态与指派字段。
 *
 * @param {Object} repo 仓库对象。
 * @param {gongfengIssue} gi 工蜂 Issue 对象。
 * @param {Object} existing 已有本地需求。
 * @param {boolean} found 本地是否已存在。
 * @returns {Issue} 合并后的需求对象。
 */
function gongfengSyncedIssue(repo, gi, existing, found) {
  const issueID = found ? existing.ID : `gf-${repo.ID}-${gi.IID}`;
  const status = gongfengStateToStatus(gi.State);
  const now = new Date();
  const issue = new Issue({
    ID: issueID,
    ProjectID: repo.ProjectID,
    RepositoryID: repo.ID,
    Kind: "issue",
    Title: gi.Title,
    Description: gi.Description,
    Priority: gongfengPriority(gi.Priority),
    Status: status,
    CloseSource: closeSourceForStatus(status),
    Source: "gongfeng",
    ExternalRef: new ExternalRef({
      Source: "gongfeng",
      ExternalID: String(gi.ID),
      ExternalIID: gi.IID,
      ExternalURL: (repo.WebURL ?? "").replace(/\/$/, "") + `/issues/${gi.IID}`,
      ExternalState: gi.State,
      ExternalType: "issue",
      SyncedAt: now,
    }),
  });
  if (found) {
    applyExistingIssue(issue, existing);
  } else {
    issue.Number = gi.IID;
    issue.CreatedAt = parseTime(gi.CreatedAt);
  }
  issue.UpdatedAt = now;
  return issue;
}

/**
 * 解析工蜂 `search_project_issues` 响应 JSON（兼容裸数组、`{"data":[...]}` 与 `{"issues":[...]}`）。
 *
 * @param {string} raw 原始 JSON 字符串。
 * @returns {gongfengIssue[]} 解析后的工蜂 Issue 数组。
 */
function parseGongfengIssues(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("could not parse Gongfeng issues response");
  }
  if (Array.isArray(parsed)) {
    return parsed.map((x) => new gongfengIssue(x));
  }
  if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.data)) {
      return parsed.data.map((x) => new gongfengIssue(x));
    }
    if (Array.isArray(parsed.issues)) {
      return parsed.issues.map((x) => new gongfengIssue(x));
    }
  }
  throw new Error("could not parse Gongfeng issues response");
}

/**
 * 按定时拉取记录的 `seen` 集合收集目标项目下对应的本地需求 ID 列表并升序排列。
 *
 * @param {IssueStoreAdapter} store 需求仓储适配器。
 * @param {string} projectID 项目 ID。
 * @param {Object.<string, boolean>} seen 已拉取的 TAPD 外部 ID 集合。
 * @returns {string[]} 排序后的本地需求 ID 数组。
 */
function scheduledTAPDIssueIDs(store, projectID, seen) {
  const issueIDs = [];
  for (const storyID of Object.keys(seen ?? {})) {
    const [issue, ok] = findTAPDIssue(store, storyID);
    if (ok && issue.ProjectID === projectID) {
      issueIDs.push(issue.ID);
    }
  }
  issueIDs.sort();
  return issueIDs;
}

/**
 * 调用 TAPD MCP `proxy_execute_tool` 查询单条需求/缺陷/任务详情。
 *
 * @param {Object} client TAPD MCP 客户端。
 * @param {string} kind 类型（`"story"` / `"bug"` / `"task"`）。
 * @param {string} workspaceID TAPD 项目 ID。
 * @param {string} id 工作项 ID。
 * @returns {string} 工具返回的原始响应文本。
 */
function callTAPDRecordGet(client, kind, workspaceID, id) {
  const [toolName, fields] = tapdReadTool(kind);
  return client.CallTool("proxy_execute_tool", {
    tool_name: toolName,
    tool_args: {
      workspace_id: workspaceID,
      id,
      limit: 1,
      page: 1,
      fields,
    },
  });
}

/**
 * 解析 `callTAPDRecordGet` 的结果并按 ID 选出目标 TAPD 记录。
 *
 * @param {string} raw 原始响应文本。
 * @param {string} kind 工作项类型。
 * @param {string} id 期望匹配的工作项 ID。
 * @returns {tapdStory} 匹配的 TAPD 记录对象。
 */
function pickTAPDRecord(raw, kind, id) {
  const records = parseTAPDRecords(raw, kind + "s");
  const [st, ok] = pickTAPDStory(records, id);
  if (!ok) {
    throw new Error(`未找到 TAPD ${tapdRecordLabel(kind)} ${id}`);
  }
  return st;
}

/**
 * 根据 TAPD 工作项类型返回对应的查询工具名与字段白名单。
 *
 * @param {string} kind 类型标识。
 * @returns {[string, string]} 二元组 `[toolName, fields]`。
 */
function tapdReadTool(kind) {
  switch (kind) {
    case "bug":
      return ["bugs_get", tapdBugFields];
    case "task":
      return ["tasks_get", tapdTaskFields];
    default:
      return ["stories_get", tapdStoryFields];
  }
}

/**
 * 返回 TAPD 工作项类型的中文标签。
 *
 * @param {string} kind 类型标识。
 * @returns {string} `"缺陷"` / `"任务"` / `"需求"`。
 */
function tapdRecordLabel(kind) {
  switch (kind) {
    case "bug":
      return "缺陷";
    case "task":
      return "任务";
    default:
      return "需求";
  }
}

/**
 * 从 TAPD 记录列表中查找与 `storyID` 精确匹配的条目。
 *
 * @param {tapdStory[]} stories 记录列表。
 * @param {string} storyID 目标工作项 ID。
 * @returns {[tapdStory, boolean]} 二元组 `[record, found]`。
 */
function pickTAPDStory(stories, storyID) {
  storyID = (storyID ?? "").trim();
  for (const st of stories ?? []) {
    if ((st.ID ?? "").trim() === storyID) {
      return [st, true];
    }
  }
  return [new tapdStory(), false];
}

/**
 * 从以 `;` 分隔的 TAPD 处理人字符串中提取首位非空处理人。
 *
 * @param {string} raw TAPD 处理人原始字符串。
 * @returns {string} 首位非空处理人名称。
 */
function firstTAPDOwner(raw) {
  for (const part of (raw ?? "").split(";")) {
    const trimmed = part.trim();
    if (trimmed !== "") {
      return trimmed;
    }
  }
  return "";
}

/**
 * 提取 TAPD 处理人用于匹配平台用户的候选名称列表（兼容 `"中文名(login)"` 格式）。
 *
 * @param {string} raw TAPD 处理人原始字符串。
 * @returns {string[]} 候选名称列表。
 */
function tapdOwnerMatchNames(raw) {
  const owner = firstTAPDOwner(raw);
  if (owner === "") {
    return [];
  }
  const names = [owner];
  const idx = owner.lastIndexOf("(");
  if (idx >= 0 && owner.endsWith(")")) {
    const nick = owner.slice(0, idx).trim();
    const login = owner.slice(idx + 1, -1).trim();
    if (nick !== "" && nick !== owner) {
      names.push(nick);
    }
    if (login !== "" && login !== owner) {
      names.push(login);
    }
  }
  return names;
}

/**
 * 在用户目录中按登录名或中文名（忽略大小写）匹配 TAPD 处理人对应的平台用户。
 *
 * @param {tapdUserDirectory | null} dir 用户目录。
 * @param {string} owner TAPD 处理人字符串。
 * @returns {[User, boolean]} 二元组 `[user, matched]`。
 */
function matchUserByTAPDOwner(dir, owner) {
  if (dir == null) {
    return [new User(), false];
  }
  for (const name of tapdOwnerMatchNames(owner)) {
    const [user, ok] = dir.UserByLoginName(name);
    if (ok) {
      return [user, true];
    }
    const lowerName = name.toLowerCase();
    for (const candidate of dir.Users() ?? []) {
      if ((candidate.ChineseName ?? "").trim().toLowerCase() === lowerName) {
        return [candidate, true];
      }
    }
  }
  return [new User(), false];
}

/**
 * 从 TAPD 外部链接中提取工作空间 ID；解析失败时返回 `""`。
 *
 * @param {string} raw 外部详情页 URL。
 * @returns {string} 工作空间 ID 或 `""`。
 */
function tapdWorkspaceFromURL(raw) {
  try {
    return ParseTAPDStoryURL(raw).WorkspaceID;
  } catch {
    return "";
  }
}

/**
 * 解析 TAPD `stories_get` 响应。
 *
 * @param {string} raw 原始响应文本。
 * @returns {tapdStory[]} 去重后的需求数组。
 */
function parseTAPDStories(raw) {
  return parseTAPDRecords(raw, "stories");
}

/**
 * 解析 TAPD `bugs_get` 响应（将缺陷的 `title` 统一归一化到 `tapdStory.Name`）。
 *
 * @param {string} raw 原始响应文本。
 * @returns {tapdStory[]} 去重后的缺陷数组。
 */
function parseTAPDBugs(raw) {
  return parseTAPDRecords(raw, "bugs");
}

/**
 * 通用解析 TAPD 需求/缺陷/任务 MCP 响应 JSON，识别空结果提示文本并递归提取去重记录。
 *
 * @param {string} raw 原始响应文本。
 * @param {string} kind 种类名称（用于报错）。
 * @returns {tapdStory[]} 去重后的记录数组。
 */
function parseTAPDRecords(raw, kind) {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "" || isTAPDEmptyResult(trimmed)) {
    return [];
  }
  let value;
  try {
    value = JSON.parse(trimmed);
  } catch {
    throw new Error(compactTAPDMessage(trimmed));
  }
  const records = uniqueTAPDStories(collectTAPDStories(value));
  if (records == null) {
    throw new Error(`could not parse TAPD ${kind} response`);
  }
  return records;
}

/**
 * 判断 TAPD 文本是否表示“未找到匹配记录”的空结果提示。
 *
 * @param {string} raw 原始文本。
 * @returns {boolean} 是否为空结果提示。
 */
function isTAPDEmptyResult(raw) {
  return raw.includes("未找到匹配的需求记录") || raw.includes("未找到匹配") || raw.includes("未查询到符合条件的");
}

/**
 * 判断 MCP 工具错误是否实际属于 TAPD 空结果返回。
 *
 * @param {Error | null} err 错误对象。
 * @returns {boolean} 是否为空结果错误。
 */
function isTAPDEmptyError(err) {
  if (err == null) {
    return false;
  }
  return isTAPDEmptyResult(String(err.message ?? err));
}

/**
 * 截断并压缩 TAPD 非 JSON 文本消息（最多首行 120 字符）供错误展示。
 *
 * @param {string} raw 原始文本。
 * @returns {string} 精简后的错误消息。
 */
function compactTAPDMessage(raw) {
  let line = (raw ?? "").split("\n")[0].trim();
  if (line === "") {
    return "TAPD 返回了无法解析的内容";
  }
  const chars = Array.from(line);
  if (chars.length > 120) {
    line = chars.slice(0, 120).join("") + "…";
  }
  return "TAPD：" + line;
}

/**
 * 生成 TAPD 定时拉取日志摘要文案。
 *
 * @param {string} iterationID 迭代 ID。
 * @param {number} count 本次同步条数。
 * @param {number} removed 本次清理条数。
 * @returns {string} 中文日志消息。
 */
function tapdPullMessage(iterationID, count, removed) {
  if (count === 0 && removed === 0) {
    if (iterationID === "") {
      return "该迭代下暂无 TAPD 需求/缺陷";
    }
    return `迭代 ${iterationID} 下暂无 TAPD 需求/缺陷`;
  }
  if (count === 0 && removed > 0) {
    return `迭代 ${iterationID} 下暂无 TAPD 需求/缺陷，已移除本地 ${removed} 条`;
  }
  if (removed > 0) {
    return `同步 ${count} 条 TAPD 需求/缺陷，移除 ${removed} 条已不在该迭代中的项`;
  }
  return `同步 ${count} 条 TAPD 需求/缺陷`;
}

/**
 * 提取本地 TAPD 需求对应的外部工作项 ID。
 *
 * @param {Object} issue 需求对象。
 * @returns {string} 外部 ID 字符串。
 */
function tapdExternalID(issue) {
  if (issue.ExternalRef != null && (issue.ExternalRef.ExternalID ?? "").trim() !== "") {
    return issue.ExternalRef.ExternalID.trim();
  }
  let id = (issue.ID ?? "").startsWith("tapd-") ? issue.ID.slice("tapd-".length) : issue.ID ?? "";
  const idx = id.lastIndexOf("-");
  if (idx >= 0) {
    id = id.slice(idx + 1);
  }
  return id;
}

/**
 * 判断本地 TAPD 需求是否属于手动导入记录（全量对账时予以保留）。
 *
 * @param {Object} issue 需求对象。
 * @returns {boolean} 是否应保留。
 */
function retainImportedTAPDIssue(issue) {
  if (issue.ExternalRef != null && issue.ExternalRef.Imported) {
    return true;
  }
  return Boolean(issue.Clarification?.Gated);
}

/**
 * 对账删除所有已不在任何成功查询的 TAPD 需求池中的非手动导入需求。
 *
 * @param {IssueStoreAdapter} store 需求仓储适配器。
 * @param {Object.<string, boolean>} remoteIDs 远端存在的 TAPD ID 集合。
 * @returns {number} 实际移除条数。
 */
function reconcileTAPDIssues(store, remoteIDs) {
  let removed = 0;
  for (const issue of store.Issues() ?? []) {
    if (issue.Source !== "tapd" || retainImportedTAPDIssue(issue)) {
      continue;
    }
    if (remoteIDs[tapdExternalID(issue)]) {
      continue;
    }
    try {
      store.DeleteIssue(issue.ID);
      removed += 1;
    } catch (err) {
      console.log(`remove stale tapd issue ${issue.ID}: ${err.message}`);
    }
  }
  return removed;
}

/**
 * 按去空白后的 `ID` 对 TAPD 记录列表去重。
 *
 * @param {tapdStory[]} stories 原始记录列表。
 * @returns {tapdStory[]} 去重后的记录列表。
 */
function uniqueTAPDStories(stories) {
  const seen = {};
  const out = [];
  for (const story of stories ?? []) {
    story.ID = (story.ID ?? "").trim();
    if (story.ID === "" || seen[story.ID]) {
      continue;
    }
    seen[story.ID] = true;
    out.push(story);
  }
  return out;
}

/**
 * 递归遍历任意嵌套结构的 TAPD JSON 负载，提取所有包含 `id` 与 `name`/`title` 的工作项对象。
 *
 * @param {any} value 已解析的 JSON 值。
 * @returns {tapdStory[]} 提取出的 `tapdStory` 数组。
 */
function collectTAPDStories(value) {
  const out = [];
  const walk = (current) => {
    if (Array.isArray(current)) {
      for (const child of current) {
        walk(child);
      }
      return;
    }
    if (current && typeof current === "object") {
      for (const key of ["Story", "story", "Bug", "bug", "Task", "task"]) {
        if (Object.prototype.hasOwnProperty.call(current, key)) {
          walk(current[key]);
          return;
        }
      }
      if (
        Object.prototype.hasOwnProperty.call(current, "id") &&
        String(current.id ?? "") !== "" &&
        (current.name != null || current.title != null)
      ) {
        const story = new tapdStory(current);
        if (story.Name === "" && current.title != null) {
          story.Name = String(current.title);
        }
        out.push(story);
        return;
      }
      for (const key of ["data", "items", "stories", "bugs", "tasks", "results"]) {
        if (Object.prototype.hasOwnProperty.call(current, key)) {
          walk(current[key]);
        }
      }
    }
  };
  walk(value);
  return out;
}

/**
 * 解码外部创建工具返回的 JSON 负载（支持单对象或取首元素的数组）。
 *
 * @param {string} raw 原始 JSON 字符串。
 * @returns {Object} 解码得到的单条记录对象。
 */
function decodeCreatedRecord(raw) {
  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed)) {
    if (parsed.length > 0 && parsed[0] && typeof parsed[0] === "object") {
      return parsed[0];
    }
    throw new Error("created record array is empty");
  }
  if (parsed && typeof parsed === "object") {
    return parsed;
  }
  throw new Error("unexpected created record payload");
}

/**
 * 兼容提取嵌套在 `{"data":{"Story":{...}}}` 或 `{"Story":{...}}` 中的 TAPD 需求记录。
 *
 * @param {string} raw 原始 JSON 字符串。
 * @returns {tapdStory} 提取到的 `tapdStory`（失败返回零值对象）。
 */
function extractTAPDStory(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.data?.Story) {
      return new tapdStory(parsed.data.Story);
    }
    if (parsed?.Story) {
      return new tapdStory(parsed.Story);
    }
  } catch {
    // 忽略解析失败。
  }
  return new tapdStory();
}

/**
 * 将工蜂/GitHub Issue 状态映射为平台本地状态。
 *
 * @param {string} state 外部状态字符串。
 * @returns {string} 本地状态（`"todo"` / `"closed"` / `"backlog"`）。
 */
function gongfengStateToStatus(state) {
  switch (state) {
    case "opened":
      return "todo";
    case "closed":
      return "closed";
    default:
      return "backlog";
  }
}

/**
 * 将工蜂数字优先级（1/2/3/4）映射为平台优先级字符串。
 *
 * @param {number | null} p 工蜂优先级指针值。
 * @returns {string} 平台优先级。
 */
function gongfengPriority(p) {
  if (p == null) {
    return "medium";
  }
  switch (p) {
    case 1:
    case 2:
      return "urgent";
    case 3:
      return "high";
    case 4:
      return "medium";
    default:
      return "low";
  }
}

/**
 * 将 TAPD 需求状态映射为平台本地状态。
 *
 * @param {string} status TAPD 需求状态。
 * @returns {string} 平台本地状态。
 */
function tapdStatusToStatus(status) {
  switch ((status ?? "").trim().toLowerCase()) {
    case "open":
    case "开发中":
    case "开发-中":
      return "in_progress";
    case "resolved":
    case "已解决":
      return "in_review";
    case "closed":
    case "已关闭":
      return "closed";
    case "done":
    case "status_4":
    case "合入":
    case "已合入":
    case "已完成":
    case "完成":
      return "done";
    case "rejected":
    case "已拒绝":
      return "cancelled";
    case "planned":
    case "规划中":
      return "todo";
    default:
      return "backlog";
  }
}

/**
 * 将 TAPD 任务（task）状态映射为平台本地状态（`open` 为未开始 `todo`，`progressing` 为 `in_progress`）。
 *
 * @param {string} status TAPD 任务状态。
 * @returns {string} 平台本地状态。
 */
function tapdTaskStatusToStatus(status) {
  switch ((status ?? "").trim().toLowerCase()) {
    case "open":
      return "todo";
    case "progressing":
      return "in_progress";
    default:
      return tapdStatusToStatus(status);
  }
}

/**
 * 将 TAPD 任务优先级标签映射为平台优先级。
 *
 * @param {string} label 优先级标签。
 * @returns {string} `"high"` / `"low"` / `"medium"`。
 */
function tapdTaskPriority(label) {
  switch ((label ?? "").trim().toLowerCase()) {
    case "high":
      return "high";
    case "low":
      return "low";
    default:
      return "medium";
  }
}

/**
 * 将 TAPD 缺陷工作流状态映射为平台本地状态。
 *
 * @param {string} status TAPD 缺陷状态。
 * @returns {string} 平台本地状态。
 */
function tapdBugStatusToStatus(status) {
  switch ((status ?? "").trim().toLowerCase()) {
    case "new":
    case "新建":
      return "todo";
    case "in_progress":
    case "处理中":
    case "修复中":
    case "开发中":
    case "reopened":
    case "重新打开":
      return "in_progress";
    case "resolved":
    case "已解决":
    case "verified":
    case "已验证":
      return "in_review";
    case "closed":
    case "已关闭":
      return "closed";
    case "rejected":
    case "已拒绝":
    case "invalid":
    case "无效":
      return "cancelled";
    case "postponed":
    case "挂起":
    case "推迟":
    default:
      return "backlog";
  }
}

/**
 * 当外部状态为已关闭时返回 `"external"`，否则返回空串。
 *
 * @param {string} status 本地映射后的状态。
 * @returns {string} 关闭来源标识。
 */
function closeSourceForStatus(status) {
  return status === "closed" ? "external" : "";
}

/**
 * 将 TAPD 需求优先级映射为平台优先级。
 *
 * @param {string} p TAPD 优先级字符串。
 * @returns {string} 平台优先级。
 */
function tapdPriority(p) {
  switch ((p ?? "").toLowerCase()) {
    case "high":
    case "紧急":
      return "urgent";
    case "middle":
    case "中":
      return "medium";
    case "low":
    case "低":
      return "low";
    default:
      return "medium";
  }
}

/**
 * 尝试按多种常见日期时间格式解析外部时间字符串，解析失败回退当前 UTC 时间。
 *
 * @param {string} s 原始时间字符串。
 * @returns {Date} 解析得到的 `Date` 对象。
 */
function parseTime(s) {
  const trimmed = (s ?? "").trim();
  if (trimmed !== "") {
    const normalized = trimmed.includes(" ") && !trimmed.includes("T") ? trimmed.replace(" ", "T") + "Z" : trimmed;
    const d = new Date(normalized);
    if (!Number.isNaN(d.getTime())) {
      return d;
    }
  }
  return new Date();
}

/**
 * 将同步过程中的 401/Unauthorized 错误转化为面向用户的排查提示。
 *
 * @param {string} source 平台名称。
 * @param {Error} err 原始错误对象。
 * @returns {string} 可操作错误消息。
 */
function actionableAuthError(source, err) {
  const message = String(err?.message ?? err ?? "");
  if (message.includes("401") || message.toLowerCase().includes("unauthorized")) {
    return source + "认证已失效（HTTP 401）。同步应使用资产目录里对应 HTTP MCP 的 Headers，请检查工蜂/TAPD MCP 资产后重试";
  }
  return message;
}

/**
 * 在本地需求库中查找与指定工蜂仓库和 IID 对应的最佳已有需求记录。
 *
 * @param {IssueStoreAdapter} store 需求仓储适配器。
 * @param {Object} repo 仓库对象。
 * @param {gongfengIssue} gi 工蜂 Issue 对象。
 * @returns {[Issue, boolean]} 二元组 `[issue, found]`。
 */
function findGongfengIssue(store, repo, gi) {
  const matches = [];
  const seen = {};
  const add = (issue) => {
    if ((issue.ID ?? "") === "" || seen[issue.ID] || !sameGongfengRepo(issue, repo, gi.IID)) {
      return;
    }
    seen[issue.ID] = true;
    matches.push(issue);
  };
  if ((repo.ID ?? "") !== "") {
    const [issue, ok] = store.Issue(`gf-${repo.ID}-${gi.IID}`);
    if (ok) {
      add(issue);
    }
  }
  const [legacy, legacyOK] = store.Issue(`gf-${gi.IID}`);
  if (legacyOK) {
    add(legacy);
  }
  for (const issue of store.Issues() ?? []) {
    if (issue.Source !== "gongfeng") {
      continue;
    }
    let iid = issue.ExternalRef != null ? issue.ExternalRef.ExternalIID : 0;
    if (iid === 0) {
      iid = parseGongfengIID(issue.ID);
    }
    if (iid !== gi.IID) {
      continue;
    }
    add(issue);
  }
  if (matches.length === 0) {
    return [new Issue(), false];
  }
  return [pickIssueKeeper(matches), true];
}

/**
 * 判断本地工蜂需求是否归属指定仓库对象。
 *
 * @param {Object} issue 本地需求对象。
 * @param {Object} repo 仓库对象。
 * @param {number} iid 工蜂 Issue IID。
 * @returns {boolean} 是否归属同一仓库。
 */
function sameGongfengRepo(issue, repo, iid) {
  if ((repo.ID ?? "").trim() === "") {
    return false;
  }
  const repoID = (issue.RepositoryID ?? "").trim();
  if (repoID !== "") {
    return repoID === repo.ID;
  }
  if (issue.ExternalRef != null) {
    const urlPath = gongfengProjectPathFromURL(issue.ExternalRef.ExternalURL);
    if (urlPath !== "") {
      return (
        urlPath.toLowerCase() === (repo.GongfengProjectID ?? "").trim().toLowerCase() ||
        urlPath.toLowerCase() === gongfengProjectPathFromURL((repo.WebURL ?? "").replace(/\/$/, "") + "/issues/0").toLowerCase()
      );
    }
  }
  const [parsedRepo, parsedIID] = parseGongfengIssueID(issue.ID);
  if (parsedIID === iid && parsedRepo !== "") {
    return parsedRepo === repo.ID;
  }
  return false;
}

/**
 * 推导本地 TAPD 需求对应的外部工作项类型（`"story"` / `"bug"` / `"task"`）。
 *
 * @param {Object} issue 需求对象。
 * @returns {string} 外部工作项类型。
 */
function tapdExternalType(issue) {
  if (issue.ExternalRef != null) {
    const kind = (issue.ExternalRef.ExternalType ?? "").trim();
    if (kind === "story" || kind === "bug" || kind === "task") {
      return kind;
    }
    try {
      return ParseTAPDStoryURL(issue.ExternalRef.ExternalURL).Kind;
    } catch {
      // 回退下方启发式判断。
    }
  }
  if ((issue.ID ?? "").startsWith("tapd-task-")) {
    return "task";
  }
  if (issue.Kind === "bug") {
    return "bug";
  }
  return "story";
}

/**
 * 判断需求是否为 TAPD 任务（`task`）。
 *
 * @param {Object} issue 需求对象。
 * @returns {boolean} 是否为 TAPD 任务。
 */
function tapdIssueIsTask(issue) {
  return tapdExternalType(issue) === "task";
}

/**
 * 按 TAPD 外部 ID 查找非任务类型的本地 TAPD 需求。
 *
 * @param {IssueStoreAdapter} store 需求仓储适配器。
 * @param {string} storyID TAPD 外部 ID。
 * @returns {[Issue, boolean]} 二元组 `[issue, found]`。
 */
function findTAPDIssue(store, storyID) {
  return findTAPDRecord(store, storyID, "", "");
}

/**
 * 按外部 ID、可选类型与工作空间 ID 查找本地已存在的 TAPD 需求记录。
 *
 * @param {IssueStoreAdapter} store 需求仓储适配器。
 * @param {string} recordID TAPD 外部 ID。
 * @param {string} kind 可选类型过滤。
 * @param {string} workspaceID 可选工作空间过滤。
 * @returns {[Issue, boolean]} 二元组 `[issue, found]`。
 */
function findTAPDRecord(store, recordID, kind, workspaceID) {
  const stableID = kind === "task" ? "tapd-task-" + recordID : "tapd-" + recordID;
  const matches = (issue) => {
    if (issue.Source !== "tapd" || tapdExternalID(issue) !== recordID) {
      return false;
    }
    if (kind !== "" && tapdExternalType(issue) !== kind) {
      return false;
    }
    if (kind === "" && tapdIssueIsTask(issue)) {
      return false;
    }
    let storedWorkspace = "";
    if (issue.ExternalRef != null) {
      storedWorkspace = tapdWorkspaceFromURL(issue.ExternalRef.ExternalURL);
    }
    if (storedWorkspace === "") {
      const [project, ok] = store.Project(issue.ProjectID);
      if (ok) {
        storedWorkspace = (project.TAPDWorkspaceID ?? "").trim();
      }
    }
    return workspaceID === "" || storedWorkspace === "" || storedWorkspace === workspaceID;
  };
  const [direct, directOK] = store.Issue(stableID);
  if (directOK && matches(direct)) {
    return [direct, true];
  }
  for (const issue of store.Issues() ?? []) {
    if (matches(issue)) {
      return [issue, true];
    }
  }
  return [new Issue(), false];
}

/**
 * 将本地已有需求的平台私有字段（状态、指派、工作流、交付、澄清、多仓库绑定与分支映射）保留合并到新拉取的 `dst` 上。
 * 使用场景：工蜂、GitHub 与 TAPD 同步刷新已有需求时防止冲掉本地生命周期。
 *
 * @param {Object} dst 待落库的新需求对象（会被原地修改）。
 * @param {Object} existing 本地已有需求对象。
 * @returns {void} 无返回值。
 */
function applyExistingIssue(dst, existing) {
  dst.Status = existing.Status;
  dst.CloseSource = existing.CloseSource;
  dst.ID = existing.ID;
  dst.CreatedAt = existing.CreatedAt;
  if (existing.Number > 0) {
    dst.Number = existing.Number;
  }
  dst.AssigneeType = existing.AssigneeType;
  dst.AssigneeID = existing.AssigneeID;
  dst.AssigneeUserID = existing.AssigneeUserID;
  dst.WorkflowID = existing.WorkflowID;
  dst.LatestTaskID = existing.LatestTaskID;
  dst.AutomationState = existing.AutomationState;
  dst.DeliveryState = existing.DeliveryState;
  dst.DeliveryMRURL = existing.DeliveryMRURL;
  dst.DeliveryMRState = existing.DeliveryMRState;
  dst.DeliveryMRs = existing.DeliveryMRs;
  dst.DeliveryUpdatedAt = existing.DeliveryUpdatedAt;
  if ((existing.Kind ?? "") !== "") {
    dst.Kind = existing.Kind;
  }
  dst.Clarification = existing.Clarification;
  if (existing.ExternalRef != null && existing.ExternalRef.Imported) {
    if (dst.ExternalRef == null) {
      dst.ExternalRef = new ExternalRef(existing.ExternalRef);
    } else {
      dst.ExternalRef.Imported = true;
    }
  }
  if ((existing.ProjectID ?? "") !== "") {
    dst.ProjectID = existing.ProjectID;
  }
  if ((existing.RepositoryID ?? "") !== "") {
    dst.RepositoryID = existing.RepositoryID;
  }
  if ((existing.RepositoryIDs ?? []).length > 0) {
    dst.RepositoryIDs = [...existing.RepositoryIDs];
    if ((dst.RepositoryID ?? "") === "") {
      dst.RepositoryID = existing.RepositoryIDs[0];
    }
  }
  if ((existing.BaseBranch ?? "") !== "") {
    dst.BaseBranch = existing.BaseBranch;
  }
  dst.RepositoryBranches = existing.RepositoryBranches ? { ...existing.RepositoryBranches } : {};
}

/**
 * 按外部唯一键对重复的工蜂/TAPD 本地需求进行去重合并，保留主行并删除多余副本。
 *
 * @param {IssueStoreAdapter} store 需求仓储适配器。
 * @returns {void} 无返回值。
 */
function pruneDuplicateExternalIssues(store) {
  const groups = {};
  for (const issue of store.Issues() ?? []) {
    const key = externalIssueKey(issue);
    if (key === "") {
      continue;
    }
    if (!groups[key]) {
      groups[key] = [];
    }
    groups[key].push(issue);
  }
  for (const group of Object.values(groups)) {
    if (group.length < 2) {
      continue;
    }
    let keeper = pickIssueKeeper(group);
    for (const extra of group) {
      if (extra.ID === keeper.ID) {
        continue;
      }
      keeper = mergeIssueKeep(keeper, extra);
      try {
        store.DeleteIssue(extra.ID);
      } catch {
        // 忽略删除异常。
      }
    }
    try {
      store.PutSyncedIssue(keeper);
    } catch {
      // 忽略落库异常。
    }
  }
}

/**
 * 计算外部同步需求的去重唯一键。
 *
 * @param {Object} issue 需求对象。
 * @returns {string} 唯一键或 `""`。
 */
function externalIssueKey(issue) {
  if (issue.Source === "gongfeng") {
    let iid = issue.ExternalRef != null ? issue.ExternalRef.ExternalIID : 0;
    if (iid === 0) {
      iid = parseGongfengIID(issue.ID);
    }
    if (iid === 0) {
      return "";
    }
    const scope = gongfengIssueScope(issue);
    if (scope === "") {
      return "";
    }
    return `gongfeng:${scope}:${iid}`;
  }
  if (issue.Source === "tapd") {
    const id = tapdExternalID(issue);
    if (id === "") {
      return "";
    }
    const workspaceID = issue.ExternalRef != null ? tapdWorkspaceFromURL(issue.ExternalRef.ExternalURL) : "";
    return `tapd:${workspaceID}:${tapdExternalType(issue)}:${id}`;
  }
  return "";
}

/**
 * 从重复需求组中挑选应保留的主记录。
 *
 * @param {Array<Object>} issues 候选需求数组。
 * @returns {Object} 最优保留的需求对象。
 */
function pickIssueKeeper(issues) {
  let best = issues[0];
  for (let i = 1; i < issues.length; i++) {
    if (betterIssue(issues[i], best)) {
      best = issues[i];
    }
  }
  return best;
}

/**
 * 比较两条重复需求记录的保留优先级（依次按关联任务、绑定工作流、更早创建时间、更短/更小 ID）。
 *
 * @param {Object} a 候选需求 A。
 * @param {Object} b 候选需求 B。
 * @returns {boolean} A 是否优于 B。
 */
function betterIssue(a, b) {
  if (((a.LatestTaskID ?? "") !== "") !== ((b.LatestTaskID ?? "") !== "")) {
    return (a.LatestTaskID ?? "") !== "";
  }
  if (((a.WorkflowID ?? "") !== "") !== ((b.WorkflowID ?? "") !== "")) {
    return (a.WorkflowID ?? "") !== "";
  }
  const ta = a.CreatedAt ? a.CreatedAt.getTime() : 0;
  const tb = b.CreatedAt ? b.CreatedAt.getTime() : 0;
  if (ta !== tb) {
    return ta < tb;
  }
  if ((a.ID ?? "").length !== (b.ID ?? "").length) {
    return (a.ID ?? "").length < (b.ID ?? "").length;
  }
  return (a.ID ?? "") < (b.ID ?? "");
}

/**
 * 从 `gf-...` 需求 ID 中提取工蜂 Issue IID。
 *
 * @param {string} id 本地需求 ID。
 * @returns {number} 工蜂 IID（解析失败返回 `0`）。
 */
function parseGongfengIID(id) {
  const [, iid] = parseGongfengIssueID(id);
  return iid;
}

/**
 * 从 `gf-<repo>-<iid>` 或 `gf-<iid>` 拆解出仓库 ID 与工蜂 IID。
 *
 * @param {string} id 本地需求 ID。
 * @returns {[string, number]} 二元组 `[repoID, iid]`。
 */
function parseGongfengIssueID(id) {
  const trimmed = (id ?? "").trim();
  if (!trimmed.startsWith("gf-")) {
    return ["", 0];
  }
  const body = trimmed.slice("gf-".length);
  if (body === "") {
    return ["", 0];
  }
  if (/^\d+$/.test(body)) {
    return ["", Number.parseInt(body, 10)];
  }
  const idx = body.lastIndexOf("-");
  if (idx <= 0) {
    return ["", 0];
  }
  const tail = body.slice(idx + 1);
  if (!/^\d+$/.test(tail)) {
    return ["", 0];
  }
  const n = Number.parseInt(tail, 10);
  if (n <= 0) {
    return ["", 0];
  }
  return [body.slice(0, idx), n];
}

/**
 * 推导工蜂需求所属仓库作用域标识（用于重复检测）。
 *
 * @param {Object} issue 需求对象。
 * @returns {string} 仓库作用域字符串。
 */
function gongfengIssueScope(issue) {
  if ((issue.RepositoryID ?? "").trim() !== "") {
    return issue.RepositoryID.trim();
  }
  if (issue.ExternalRef != null) {
    const p = gongfengProjectPathFromURL(issue.ExternalRef.ExternalURL);
    if (p !== "") {
      return p;
    }
  }
  const [repo] = parseGongfengIssueID(issue.ID);
  if (repo !== "") {
    return repo;
  }
  return "";
}

/**
 * 从工蜂 Issue URL 提取 `<group>/<project>` 路径段。
 *
 * @param {string} raw 工蜂 Issue URL。
 * @returns {string} 项目路径或 `""`。
 */
function gongfengProjectPathFromURL(raw) {
  raw = (raw ?? "").trim();
  if (raw === "") {
    return "";
  }
  let urlPath = raw;
  try {
    const u = new URL(raw);
    if (u.pathname.trim() !== "") {
      urlPath = u.pathname;
    }
  } catch {
    // 原始路径直解。
  }
  const parts = urlPath.split("/").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] !== "issues") {
      continue;
    }
    let prefix = parts.slice(0, i);
    if (prefix.length > 0 && prefix[prefix.length - 1] === "-") {
      prefix = prefix.slice(0, -1);
    }
    if (prefix.length >= 2) {
      return prefix.join("/");
    }
  }
  return "";
}

/**
 * 将多余重复需求上的任务、工作流、指派、澄清与更新的交付字段补齐到保留主行中。
 *
 * @param {Object} keeper 保留主需求。
 * @param {Object} extra 待合并的重复需求。
 * @returns {Object} 合并后的主需求。
 */
function mergeIssueKeep(keeper, extra) {
  if ((keeper.LatestTaskID ?? "") === "") {
    keeper.LatestTaskID = extra.LatestTaskID;
  }
  if ((keeper.WorkflowID ?? "") === "") {
    keeper.WorkflowID = extra.WorkflowID;
  }
  if ((keeper.AssigneeID ?? "") === "") {
    keeper.AssigneeID = extra.AssigneeID;
    keeper.AssigneeType = extra.AssigneeType;
  }
  if ((keeper.RepositoryID ?? "") === "") {
    keeper.RepositoryID = extra.RepositoryID;
  }
  if (clarificationEmpty(keeper.Clarification) && !clarificationEmpty(extra.Clarification)) {
    keeper.Clarification = extra.Clarification;
  }
  if (deliveryFieldsPresent(extra)) {
    const extraTime = extra.DeliveryUpdatedAt ? extra.DeliveryUpdatedAt.getTime() : 0;
    const keeperTime = keeper.DeliveryUpdatedAt ? keeper.DeliveryUpdatedAt.getTime() : 0;
    if (!deliveryFieldsPresent(keeper) || extraTime > keeperTime) {
      keeper = copyDeliveryFields(keeper, extra);
    }
  }
  return keeper;
}

/**
 * 判断需求是否已包含非空交付状态字段。
 *
 * @param {Object} issue 需求对象。
 * @returns {boolean} 是否存在交付状态。
 */
function deliveryFieldsPresent(issue) {
  return (issue.DeliveryState ?? "").trim() !== "";
}

/**
 * 将源需求的交付相关字段复制到目标需求。
 *
 * @param {Object} dst 目标需求对象。
 * @param {Object} src 源需求对象。
 * @returns {Object} 更新后的目标需求对象。
 */
function copyDeliveryFields(dst, src) {
  dst.DeliveryState = src.DeliveryState;
  dst.DeliveryMRURL = src.DeliveryMRURL;
  dst.DeliveryMRState = src.DeliveryMRState;
  dst.DeliveryMRs = src.DeliveryMRs;
  dst.DeliveryUpdatedAt = src.DeliveryUpdatedAt;
  return dst;
}

/**
 * 判断需求澄清评估结构是否为空。
 *
 * @param {Object | null} a 澄清评估对象（`domain.ClarificationAssessment`）。
 * @returns {boolean} 是否为空。
 */
function clarificationEmpty(a) {
  return (
    a == null ||
    ((a.Status ?? "") === "" && (a.Summary ?? "").trim() === "" && (a.History ?? []).length === 0)
  );
}

module.exports = {
  Service,
  NewService,
  syncConfigHolder,
  gongfengIssue,
  tapdStory,
  tapdPool,
  gongfengStateToStatus,
  applyExistingIssue,
};
