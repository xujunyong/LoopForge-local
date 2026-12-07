// mr_delivery_sync.js —— 对应 Go 文件：internal/tracker/mr_delivery_sync.go
//
// 文件作用与职责边界：
// 实现后台 MR 交付状态周期同步（`StartMRStateSync` / `StopMRStateSync` / `SyncMRDeliveryStatesOnce`）：
// 从运行产物发现 MR、扫描集成→主干合流 MR、追踪工作分支提交是否已合入默认分支，
// 并刷新工蜂、GitHub、GitHub Enterprise 与 GitLab 的最新合并状态落库。
//
// Go 与 JS 语法差异说明：
// - Go 的 `MRDeliveryStore` 接口以 JSDoc `@typedef` 表达；
// - Go 的 `sync.Once`（`deliveryReconcileOnce`）译为布尔标志 `deliveryReconciled`；
// - Go 的 `time.NewTicker` + `chan struct{}` 译为 `setInterval` / `clearInterval`。

"use strict";

const {
  BaselinePromoteIssueID,
  IsBaselinePromoteIssueID,
  GongfengMRURL,
  NormalizeIntegrateBranch,
  SameGitBranch,
  IsMainlineBranch,
  BranchListed,
} = require("../domain/delivery.js");
const { MRProjectGHE, MRProjectGitLab } = require("../domain/git_http_credential.js");
const { parseGongfengMRRecords, gongfengMRMergedAt } = require("./merge_mr.js");
const { parseGongfengSourceCommit, parseGongfengRefNames, normalizeMRState } = require("./mr_state_lookup.js");
const { Service } = require("./service.js"); // 待翻译

const mrDeliverySyncInterval = 5 * 60 * 1000;
const mrDeliveryStaleAfter = 5 * 60 * 1000;

/**
 * MR 状态后台同步所需的持久化仓储契约（对应 Go `MRDeliveryStore` 接口）。
 *
 * @typedef {Object} MRDeliveryStore
 * @property {function(AbortSignal | null, string): string[]} PlatformGitHTTPSAddresses 解析允许访问的 HTTPS 主机地址列表。
 * @property {function(): void} DiscoverMRDeliveryStatesFromArtifacts 从运行产物中发现并登记 MR 记录。
 * @property {function(Date): Array<Object>} MRDeliveryStatesNeedingRefresh 查询需要刷新状态的过期 MR 行。
 * @property {function(string, number, string, string, Date | null, Date): void} UpdateMRDeliveryState 更新 MR 合并状态与合入时间。
 * @property {function(): void} ReconcileMergedMRDeliveries 对账已合并 MR 关联的交付记录。
 * @property {function(): void} ReconcileCompletedDeliveries 对账已完成交付记录。
 * @property {function(): void} ReconcileUnlinkedDeliveryMRs 对账未关联交付的 MR 记录。
 * @property {function(): void} ReconcileDeliveryMRStates 对账交付表与 MR 状态表一致性。
 * @property {function(): Array<Object>} Repositories 列出所有仓库配置。
 * @property {function(string, number, string, string): void} EnsureMRDeliveryState 确保指定 MR 状态行存在。
 * @property {function(string): Array<Object>} MergedWorkMRs 列出指定项目已合入的工作分支 MR。
 * @property {function(string, string, boolean): void} ApplyDefaultBranchLanding 更新工作提交合入默认分支标记。
 */

/**
 * 启动后台 MR 状态周期同步循环（每 5 分钟发现产物 MR 并从工蜂/GitHub/GitLab 刷新状态落库）。
 * 使用场景：控制面启动时挂载后台同步。
 *
 * @param {MRDeliveryStore | null} store MR 状态持久化仓储。
 * @returns {void} 无返回值。
 */
Service.prototype.StartMRStateSync = function StartMRStateSync(store) {
  if (store == null) {
    return;
  }
  if (this.mrTicker != null) {
    return;
  }
  this.mrStopped = false;
  Promise.resolve().then(() => {
    if (!this.mrStopped) {
      this.syncMRDeliveryStates(store);
    }
  });
  this.mrTicker = setInterval(() => {
    if (!this.mrStopped) {
      this.syncMRDeliveryStates(store);
    }
  }, mrDeliverySyncInterval);
};

/**
 * 停止后台 MR 状态同步定时器。
 * 使用场景：控制面优雅停机时调用。
 *
 * @returns {void} 无返回值。
 */
Service.prototype.StopMRStateSync = function StopMRStateSync() {
  this.mrStopped = true;
  if (this.mrTicker != null) {
    clearInterval(this.mrTicker);
    this.mrTicker = null;
  }
};

/**
 * 立即同步执行一次 MR 发现与状态刷新（供测试或管理接口调用）。
 *
 * @param {MRDeliveryStore | null} store MR 状态持久化仓储。
 * @returns {void} 无返回值。
 */
Service.prototype.SyncMRDeliveryStatesOnce = function SyncMRDeliveryStatesOnce(store) {
  if (store == null) {
    return;
  }
  this.syncMRDeliveryStates(store);
};

/**
 * 执行一轮完整 MR 状态同步：首次历史对账、产物发现、集成分支合流发现、默认分支落盘追踪及过期 MR 状态刷新。
 *
 * @param {MRDeliveryStore | null} store MR 状态持久化仓储。
 * @returns {void} 无返回值。
 */
Service.prototype.syncMRDeliveryStates = function syncMRDeliveryStates(store) {
  if (store == null) {
    return;
  }
  if (!this.deliveryReconciled) {
    this.deliveryReconciled = true;
    try {
      store.ReconcileMergedMRDeliveries();
    } catch (err) {
      console.log(`mr-delivery reconcile: ${err.message}`);
    }
    try {
      store.ReconcileCompletedDeliveries();
    } catch (err) {
      console.log(`delivery reconcile: ${err.message}`);
    }
    try {
      store.ReconcileUnlinkedDeliveryMRs();
    } catch (err) {
      console.log(`delivery unlinked-mr reconcile: ${err.message}`);
    }
  }
  try {
    store.ReconcileDeliveryMRStates();
  } catch (err) {
    console.log(`delivery mr-state reconcile: ${err.message}`);
  }
  try {
    store.DiscoverMRDeliveryStatesFromArtifacts();
  } catch (err) {
    console.log(`mr-delivery discover: ${err.message}`);
    return;
  }
  this.discoverPromoteMRs(store);
  this.syncWorkCommitsOnDefaultBranch(store);
  const staleBefore = new Date(Date.now() - mrDeliveryStaleAfter);
  let pending;
  try {
    pending = store.MRDeliveryStatesNeedingRefresh(staleBefore) ?? [];
  } catch (err) {
    console.log(`mr-delivery list: ${err.message}`);
    return;
  }
  if (pending.length === 0) {
    return;
  }
  const now = new Date();
  let updated = 0;
  for (const row of pending) {
    if ((row.MRProject ?? "").startsWith("github:")) {
      let extHandled = false;
      try {
        const ok = this.refreshExternalDelivery(store, row);
        if (ok) {
          updated += 1;
          extHandled = true;
        }
      } catch (err) {
        console.log(`GitHub delivery refresh: ${err.message}`);
        extHandled = true;
      }
      if (extHandled) {
        continue;
      }
      try {
        this.refreshGitHubDelivery(store, row.MRProject, row.MRIID);
        updated += 1;
      } catch (err) {
        console.log(`GitHub delivery refresh: ${err.message}`);
      }
      continue;
    }
    if ((row.MRProject ?? "").startsWith(MRProjectGHE) || (row.MRProject ?? "").startsWith(MRProjectGitLab)) {
      try {
        const ok = this.refreshExternalDelivery(store, row);
        if (ok) {
          updated += 1;
        }
      } catch (err) {
        console.log(`mr-delivery refresh ${row.MRProject}!${row.MRIID}: ${err.message}`);
      }
      continue;
    }
    let client;
    try {
      [client] = this.gongfengClientForRemoteProject(row.MRProject);
    } catch (clientErr) {
      console.log(`mr-delivery auth ${row.MRProject}: ${clientErr.message}`);
      continue;
    }
    client = client.Clone(5 * 1000);
    const [state, target, mergedAt] = this.lookupMRState(client, row.MRProject, row.MRIID);
    if (state === "" || state === "unknown") {
      // 查询失败时绝不降级历史已合并行。
      continue;
    }
    try {
      store.UpdateMRDeliveryState(row.MRProject, row.MRIID, state, target, mergedAt, now);
      updated += 1;
    } catch (err) {
      console.log(`mr-delivery update ${row.MRProject}!${row.MRIID}: ${err.message}`);
    }
  }
  if (updated > 0) {
    console.log(`mr-delivery sync: refreshed ${updated}/${pending.length} MR states`);
  }
};

/**
 * 扫描所有配置了独立集成分支的工蜂仓库，发现从集成分支合入默认主干的 `opened`/`merged` 晋级 MR 并登记状态。
 *
 * @param {MRDeliveryStore | null} store MR 状态持久化仓储。
 * @returns {void} 无返回值。
 */
Service.prototype.discoverPromoteMRs = function discoverPromoteMRs(store) {
  if (store == null) {
    return;
  }
  const now = new Date();
  for (const repo of store.Repositories() ?? []) {
    const project = (repo.GongfengProjectID ?? "").trim();
    if (project.startsWith("github:")) {
      continue;
    }
    const def = (repo.DefaultBranch ?? "").trim();
    const integ = NormalizeIntegrateBranch(repo.IntegrateBranch);
    if (project === "" || def === "" || integ === "" || SameGitBranch(integ, def)) {
      continue;
    }
    let client;
    try {
      [client] = this.trackerClientForProject("gongfeng", repo.ProjectID);
    } catch (clientErr) {
      console.log(`mr-delivery auth ${repo.ProjectID}: ${clientErr.message}`);
      continue;
    }
    client = client.Clone(15 * 1000);
    for (const state of ["opened", "merged"]) {
      let raw;
      try {
        raw = client.CallTool("search_merge_request", {
          project_id: project,
          source_branch: integ,
          target_branch: def,
          state,
          per_page: 8,
          order_by: "updated_at",
          sort: "desc",
        });
      } catch (err) {
        console.log(`mr-delivery discover promote ${project} ${state}: ${err.message}`);
        continue;
      }
      for (const mr of parseGongfengMRRecords(raw)) {
        if (mr.IID <= 0) {
          continue;
        }
        const url = GongfengMRURL(project, mr.IID);
        try {
          store.EnsureMRDeliveryState(project, mr.IID, url, BaselinePromoteIssueID);
        } catch (err) {
          console.log(`mr-delivery ensure promote ${project}!${mr.IID}: ${err.message}`);
          continue;
        }
        const st = normalizeMRState(mr.State) || state;
        const target = (mr.TargetBranch ?? "").trim() || def;
        mr.State = st;
        try {
          store.UpdateMRDeliveryState(project, mr.IID, st, target, gongfengMRMergedAt(mr), now);
        } catch (err) {
          console.log(`mr-delivery update promote ${project}!${mr.IID}: ${err.message}`);
        }
      }
    }
  }
};

/**
 * 检查已合入集成分支的工作 MR 的源提交是否已包含在默认主干分支中，命中后标记默认分支已落盘并缓存。
 *
 * @param {MRDeliveryStore | null} store MR 状态持久化仓储。
 * @returns {void} 无返回值。
 */
Service.prototype.syncWorkCommitsOnDefaultBranch = function syncWorkCommitsOnDefaultBranch(store) {
  if (store == null) {
    return;
  }
  for (const repo of store.Repositories() ?? []) {
    const project = (repo.GongfengProjectID ?? "").trim();
    if (project.startsWith("github:")) {
      continue;
    }
    const def = (repo.DefaultBranch ?? "").trim();
    if (project === "" || def === "") {
      continue;
    }
    let rows;
    try {
      rows = store.MergedWorkMRs(project) ?? [];
    } catch (err) {
      console.log(`mr-delivery work commits ${project}: ${err.message}`);
      continue;
    }
    let client;
    try {
      [client] = this.trackerClientForProject("gongfeng", repo.ProjectID);
    } catch (clientErr) {
      console.log(`mr-delivery work commits auth ${repo.ProjectID}: ${clientErr.message}`);
      continue;
    }
    client = client.Clone(15 * 1000);
    for (const row of rows) {
      if (row.MRIID <= 0 || IsBaselinePromoteIssueID(row.IssueID)) {
        continue;
      }
      if (IsMainlineBranch(row.TargetBranch, def)) {
        continue;
      }
      const cacheKey = project + "#" + String(row.MRIID);
      if (this.landedOnDefault && this.landedOnDefault.has(cacheKey)) {
        continue;
      }
      const [onDefault, ok] = workCommitOnBranch(client, project, row.MRIID, def);
      if (!ok) {
        continue;
      }
      try {
        store.ApplyDefaultBranchLanding(row.IssueID, row.MRURL, onDefault);
      } catch (err) {
        console.log(`mr-delivery landing ${project}!${row.MRIID}: ${err.message}`);
        continue;
      }
      if (onDefault && this.landedOnDefault) {
        this.landedOnDefault.set(cacheKey, true);
      }
    }
  }
};

/**
 * 查询工蜂 MR 的源提交 SHA 并分页调用 `get_commit_refs` 判断该提交是否已存在于目标分支上。
 *
 * @param {Object | null} client 工蜂 MCP 客户端。
 * @param {string} project 工蜂项目标识。
 * @param {number} iid MR 编号。
 * @param {string} branch 目标默认分支名。
 * @returns {[boolean, boolean]} 二元组 `[onDefault, ok]`；查询失败或分页截断时 `ok` 为 `false`。
 */
function workCommitOnBranch(client, project, iid, branch) {
  if (client == null || iid <= 0 || (branch ?? "").trim() === "") {
    return [false, false];
  }
  let raw;
  try {
    raw = client.CallTool("search_merge_request", {
      project_id: project,
      iid,
      per_page: 1,
    });
  } catch (err) {
    console.log(`mr-delivery source commit ${project}!${iid}: ${err.message}`);
    return [false, false];
  }
  const sha = parseGongfengSourceCommit(raw, iid);
  if (sha === "") {
    return [false, false];
  }
  const pageSize = 100;
  for (let page = 1; page <= 20; page++) {
    let refsRaw;
    try {
      refsRaw = client.CallTool("get_commit_refs", {
        project_id: project,
        commit_sha: sha,
        type: "branch",
        page,
        per_page: pageSize,
      });
    } catch (err) {
      console.log(`mr-delivery commit refs ${project} ${sha}: ${err.message}`);
      return [false, false];
    }
    const [names, parsed] = parseGongfengRefNames(refsRaw);
    if (!parsed) {
      return [false, false];
    }
    if (BranchListed(names, branch)) {
      return [true, true];
    }
    if (names.length < pageSize) {
      return [false, true];
    }
  }
  // 分页截断前未能排除默认分支，返回未知。
  return [false, false];
}

module.exports = {
  normalizeMRState,
  workCommitOnBranch,
};
