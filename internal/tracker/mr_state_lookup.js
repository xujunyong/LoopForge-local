// mr_state_lookup.js —— 对应 Go 文件：internal/tracker/mr_state_lookup.go
//
// 文件作用与职责边界：
// 负责带 2 分钟内存缓存的工蜂 MR 状态查询（`Service.prototype.lookupMRState`），
// 以及从工蜂 MCP 响应中解析 MR 状态/目标分支/合入时间、源提交 SHA 与提交所属分支引用列表。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Map`（`s.mrCache`）译为 `Map`；
// - Go 的多返回值 `(state, targetBranch, mergedAt)` 译为三元组 `[state, targetBranch, mergedAt]`。

"use strict";

const { Service } = require("./service.js"); // 待翻译

const mrStateTTL = 2 * 60 * 1000;

/**
 * 工蜂 MR 状态内存缓存条目（对应 Go `mrCacheEntry` 结构体）。
 */
class mrCacheEntry {
  /**
   * 创建 MR 缓存条目，按 Go 零值初始化字段。
   *
   * @param {Partial<mrCacheEntry>} [init={}] 可选初始字段值。
   * @returns {mrCacheEntry} 新的 `mrCacheEntry` 实例。
   */
  constructor(init = {}) {
    this.state = init.state ?? "";
    this.targetBranch = init.targetBranch ?? "";
    this.mergedAt = init.mergedAt ?? null;
    this.at = init.at ?? null;
  }
}

/**
 * 查询单个工蜂 MR 的最新合并状态、目标分支与合入时间，并按 `project#iid` 缓存 2 分钟。
 * 使用场景：`syncMRDeliveryStates` 批量刷新 MR 交付状态时调用。
 *
 * @param {Object | null} client 工蜂 MCP 客户端（为空时回退 `this.gongfeng`）。
 * @param {string} project 工蜂项目标识。
 * @param {number} iid MR 编号。
 * @returns {[string, string, Date | null]} 三元组 `[state, targetBranch, mergedAt]`。
 */
Service.prototype.lookupMRState = function lookupMRState(client, project, iid) {
  const cacheKey = project + "#" + String(iid);
  if (this.mrCache && this.mrCache.has(cacheKey)) {
    const entry = this.mrCache.get(cacheKey);
    if (entry && entry.at && Date.now() - entry.at.getTime() < mrStateTTL) {
      return [entry.state, entry.targetBranch, entry.mergedAt];
    }
  }
  let state = "unknown";
  let targetBranch = "";
  let mergedAt = null;
  const activeClient = client ?? this.gongfeng;
  if (activeClient != null) {
    try {
      const raw = activeClient.CallTool("search_merge_request", {
        project_id: project,
        iid,
        per_page: 1,
      });
      const [parsed, target, at] = parseGongfengMRDetails(raw, iid);
      if (parsed !== "") {
        state = parsed;
        targetBranch = target;
        mergedAt = at;
      }
    } catch {
      // 查询失败保持 "unknown"。
    }
  }
  if (this.mrCache) {
    this.mrCache.set(cacheKey, new mrCacheEntry({ state, targetBranch, mergedAt, at: new Date() }));
  }
  return [state, targetBranch, mergedAt];
};

/**
 * 从工蜂 `search_merge_request` 响应中仅解析规范化状态字符串。
 *
 * @param {string} raw 原始 JSON 字符串。
 * @param {number} wantIID 期望匹配的 MR IID（`<= 0` 表示不限）。
 * @returns {string} 规范化状态字符串或 `""`。
 */
function parseGongfengMRState(raw, wantIID) {
  const [state] = parseGongfengMRStatus(raw, wantIID);
  return state;
}

/**
 * 从工蜂响应中解析 MR 状态与目标分支。
 *
 * @param {string} raw 原始 JSON 字符串。
 * @param {number} wantIID 期望匹配的 MR IID。
 * @returns {[string, string]} 二元组 `[state, targetBranch]`。
 */
function parseGongfengMRStatus(raw, wantIID) {
  const [state, targetBranch] = parseGongfengMRDetails(raw, wantIID);
  return [state, targetBranch];
}

/**
 * 从工蜂响应中解析 MR 规范化状态、目标分支与合入时间。
 *
 * @param {string} raw 原始 JSON 字符串。
 * @param {number} wantIID 期望匹配的 MR IID。
 * @returns {[string, string, Date | null]} 三元组 `[state, targetBranch, mergedAt]`。
 */
function parseGongfengMRDetails(raw, wantIID) {
  const { visitGongfengMRPayload, gongfengMRMergedAt } = require("./merge_mr.js");
  let state = "";
  let targetBranch = "";
  let mergedAt = null;
  visitGongfengMRPayload(raw, (items) => {
    for (const item of items ?? []) {
      if (wantIID > 0 && item.IID !== 0 && item.IID !== wantIID) {
        continue;
      }
      const parsed = normalizeMRState(item.State);
      if (parsed !== "") {
        state = parsed;
        targetBranch = (item.TargetBranch ?? "").trim();
        mergedAt = gongfengMRMergedAt(item);
        return true;
      }
    }
    return false;
  });
  return [state, targetBranch, mergedAt];
}

/**
 * 从工蜂 `search_merge_request` 响应中提取指定 IID 的 `source_commit` 提交 SHA。
 *
 * @param {string} raw 原始 JSON 字符串。
 * @param {number} wantIID 期望匹配的 MR IID。
 * @returns {string} 源提交 SHA 或 `""`。
 */
function parseGongfengSourceCommit(raw, wantIID) {
  let found = "";
  const tryItems = (items) => {
    for (const item of items ?? []) {
      const itemIID = item?.iid ?? 0;
      if (wantIID > 0 && itemIID !== 0 && itemIID !== wantIID) {
        continue;
      }
      const sha = (item?.source_commit ?? "").trim();
      if (sha !== "") {
        found = sha;
        return;
      }
    }
  };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "";
  }
  if (parsed && !Array.isArray(parsed) && typeof parsed === "object" && parsed.data != null) {
    if (Array.isArray(parsed.data)) {
      tryItems(parsed.data);
    } else if (typeof parsed.data === "object") {
      tryItems([parsed.data]);
    }
  }
  if (found === "" && Array.isArray(parsed)) {
    tryItems(parsed);
  }
  return found;
}

/**
 * 从工蜂 `get_commit_refs` 响应中提取类型为 `branch`（或未指定类型）的分支名称列表。
 *
 * @param {string} raw 原始 JSON 字符串。
 * @returns {[string[] | null, boolean]} 二元组 `[branchNames, parsedOK]`。
 */
function parseGongfengRefNames(raw) {
  const collect = (items) => {
    const names = [];
    for (const item of items ?? []) {
      const name = (item?.name ?? "").trim();
      if (name === "") {
        continue;
      }
      const typ = (item?.type ?? "").trim();
      if (typ !== "" && typ.toLowerCase() !== "branch") {
        continue;
      }
      names.push(name);
    }
    return [names, true];
  };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [null, false];
  }
  if (parsed && !Array.isArray(parsed) && typeof parsed === "object" && Array.isArray(parsed.data)) {
    return collect(parsed.data);
  }
  if (Array.isArray(parsed)) {
    return collect(parsed);
  }
  return [null, false];
}

/**
 * 将工蜂/GitLab MR 状态字符串规范化为 `"merged"`、`"opened"`、`"reopened"` 或 `"closed"`；未知值返回 `""`。
 *
 * @param {string} state 原始状态字符串。
 * @returns {string} 规范化状态串或 `""`。
 */
function normalizeMRState(state) {
  const lower = (state ?? "").trim().toLowerCase();
  switch (lower) {
    case "merged":
    case "opened":
    case "reopened":
    case "closed":
      return lower;
    default:
      return "";
  }
}

module.exports = {
  mrStateTTL,
  mrCacheEntry,
  parseGongfengMRState,
  parseGongfengMRStatus,
  parseGongfengMRDetails,
  parseGongfengSourceCommit,
  parseGongfengRefNames,
  normalizeMRState,
};
