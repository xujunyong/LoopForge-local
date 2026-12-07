// merge_mr.js —— 对应 Go 文件：internal/tracker/merge_mr.go
//
// 文件作用与职责边界：
// 负责工蜂（及分发至 GitHub 的）Merge Request 查找、创建与合并：
// 包括按源分支/目标分支检索已有打开 MR、创建后二次检索防并发竞态、查询分支关联权威交付 MR、
// 按运行凭据查询指定目标分支的全部 MR 列表，以及兼容多种嵌套形态的工蜂 MCP MR 响应解析。
//
// Go 与 JS 语法差异说明：
// - Go 的 `gongfengListedMR` 结构体译为带 `constructor(init = {})` 的类；
// - Go 的 `map[int]struct{}`（非字符串键）按 §5.2 译为 `Map` 或 `Set`；
// - Go 的 `(s *Service)` 跨文件方法挂载在 `Service.prototype` 上。

"use strict";

const { DeliveryMR, ParseGongfengMR, GongfengMRURL, SameGitBranch } = require("../domain/delivery.js");
const { bindProjectUserTrackerMCP } = require("./catalog.js");
const { githubPullsInto } = require("./github.js");
const { NewMCPClient } = require("./mcp_client.js");
const { normalizeMRState } = require("./mr_state_lookup.js");
const { Service } = require("./service.js"); // 待翻译

const ErrNoOpenMR = new Error("no open MR for source branch");

/**
 * 工蜂 `search_merge_request` 返回的 MR 条目模型（对应 Go `gongfengListedMR` 结构体）。
 */
class gongfengListedMR {
  /**
   * 创建工蜂 MR 列表条目对象，兼容 JSON 小写字段与 Go 大写字段初始化。
   *
   * @param {Object} [init={}] 原始 JSON 或结构体初始值。
   * @returns {gongfengListedMR} 新的 `gongfengListedMR` 实例。
   */
  constructor(init = {}) {
    this.ID = init.ID ?? init.id ?? 0;
    this.IID = init.IID ?? init.iid ?? 0;
    this.State = init.State ?? init.state ?? "";
    this.TargetBranch = init.TargetBranch ?? init.target_branch ?? "";
    this.SourceBranch = init.SourceBranch ?? init.source_branch ?? "";
    this.MergedAt = init.MergedAt ?? init.merged_at ?? "";
    this.ResolvedAt = init.ResolvedAt ?? init.resolved_at ?? "";
    this.UpdatedAt = init.UpdatedAt ?? init.updated_at ?? "";
    this.WebURL = init.WebURL ?? init.web_url ?? "";
    this.SHA = init.SHA ?? init.sha ?? "";
  }
}

/**
 * 合并源分支对应的首个打开工蜂 MR（未指定目标分支时不自动新建 MR）。
 * 使用场景：兼容仅知源分支的旧调用方；已知目标分支时优先使用 `EnsureAndMergeBranchMR`。
 *
 * @param {string} project 远端仓库项目标识。
 * @param {string} sourceBranch 源分支名。
 * @returns {string} 合并成功的 MR 引用（如 `"!12"`）。
 */
Service.prototype.MergeSourceBranchMR = function MergeSourceBranchMR(project, sourceBranch) {
  return this.EnsureAndMergeBranchMR(project, sourceBranch, "", "", "");
};

/**
 * 查找或创建从 `sourceBranch` 指向 `targetBranch` 的 MR 并以 merge commit 方式合入（保留源分支）；
 * 若目标分支为空则仅合入已有打开 MR；源分支与目标分支相同时直接空操作返回 `""`。
 * 使用场景：SOP 或定时集成自动合入代码分支。
 *
 * @param {string} project 远端仓库项目标识（`github:` 前缀自动路由至 GitHub 实现）。
 * @param {string} sourceBranch 源分支名。
 * @param {string} targetBranch 目标分支名（可为空）。
 * @param {string} title MR 标题及合并提交信息。
 * @param {string} description MR 描述正文。
 * @returns {string} 合并成功的 MR 引用（如 `"!12"` 或 `"#12"`），同分支返回 `""`。
 */
Service.prototype.EnsureAndMergeBranchMR = function EnsureAndMergeBranchMR(
  project,
  sourceBranch,
  targetBranch,
  title,
  description
) {
  if ((project ?? "").startsWith("github:")) {
    return this.githubMergeBranch(project, sourceBranch, targetBranch, title, description);
  }
  project = (project ?? "").trim();
  const src = (sourceBranch ?? "").trim();
  const tgt = (targetBranch ?? "").trim();
  if (src === "") {
    throw new Error("source branch is required");
  }
  if (tgt !== "" && src === tgt) {
    return "";
  }
  if (tgt !== "" && project === "") {
    throw new Error("project, source branch and target branch are required");
  }
  const [client] = this.gongfengClientForRemoteProject(project);
  let [globalID, iid, found] = this.findOpenBranchMR(client, project, src, tgt);
  if (!found) {
    if (tgt === "") {
      throw ErrNoOpenMR;
    }
    const createTitle = (title ?? "").trim() || `LoopForge: ${src} → ${tgt}`;
    const createDesc = (description ?? "").trim() || `定时 SOP 将 \`${src}\` 合入 \`${tgt}\`。`;
    let createErr = null;
    try {
      client.Clone(30 * 1000).CallTool("create_merge_request", {
        project_id: project,
        source_branch: src,
        target_branch: tgt,
        title: createTitle,
        description: createDesc,
      });
    } catch (err) {
      createErr = err;
    }
    // 即使创建报错也再查一次：可能并发实例已创建了可复用的打开 MR。
    [globalID, iid, found] = this.findOpenBranchMR(client, project, src, tgt);
    if (!found) {
      if (createErr != null) {
        throw new Error(`create MR ${src} → ${tgt}: ${createErr.message}`, { cause: createErr });
      }
      throw new Error("create_merge_request did not return an id");
    }
  }
  const mergeArgs = {
    project_id: project,
    merge_request_id: globalID,
    merge_type: "merge",
  };
  const msg = (title ?? "").trim();
  if (msg !== "") {
    mergeArgs["merge_commit_message"] = msg;
  }
  try {
    client.Clone(60 * 1000).CallTool("merge_merge_request", mergeArgs);
  } catch (err) {
    throw new Error(`merge MR !${iid}: ${err.message}`, { cause: err });
  }
  return "!" + String(iid);
};

/**
 * 通过工蜂 MCP `search_merge_request` 查找匹配源分支与可选目标分支的打开 MR。
 *
 * @param {Object} client 工蜂 MCP 客户端。
 * @param {string} project 工蜂项目标识。
 * @param {string} sourceBranch 源分支名。
 * @param {string} targetBranch 可选目标分支名。
 * @returns {[number, number, boolean]} 三元组 `[globalID, iid, found]`。
 */
Service.prototype.findOpenBranchMR = function findOpenBranchMR(client, project, sourceBranch, targetBranch) {
  const args = {
    project_id: project,
    source_branch: sourceBranch,
    state: "opened",
    per_page: 5,
  };
  if (targetBranch !== "") {
    args["target_branch"] = targetBranch;
  }
  let raw;
  try {
    raw = client.Clone(30 * 1000).CallTool("search_merge_request", args);
  } catch (err) {
    throw new Error(`search MR for ${sourceBranch}: ${err.message}`, { cause: err });
  }
  return parseGongfengOpenMR(raw, targetBranch);
};

/**
 * 从 `search_merge_request` 响应中提取首个打开 MR 的 `(globalID, iid)` 对。
 *
 * @param {string} raw 原始 JSON 响应文本。
 * @returns {[number, number, boolean]} 三元组 `[globalID, iid, ok]`。
 */
function parseGongfengMROpenID(raw) {
  return parseGongfengOpenMR(raw, "");
}

/**
 * 查找指定源分支对应的权威交付 MR：优先最新非关闭 MR，否则返回最新关闭 MR。
 * 使用场景：工作流交付采集确定仓库主 MR 链接。
 *
 * @param {string} project 远端仓库项目标识。
 * @param {string} sourceBranch 源分支名。
 * @returns {[DeliveryMR, boolean]} 二元组 `[mr, found]`。
 */
Service.prototype.FindBranchMR = function FindBranchMR(project, sourceBranch) {
  if ((project ?? "").startsWith("github:")) {
    return this.githubFindBranch(project, sourceBranch);
  }
  project = (project ?? "").trim();
  const src = (sourceBranch ?? "").trim();
  if (project === "" || src === "") {
    return [new DeliveryMR(), false];
  }
  const [client] = this.gongfengClientForRemoteProject(project);
  let raw;
  try {
    raw = client.Clone(15 * 1000).CallTool("search_merge_request", {
      project_id: project,
      source_branch: src,
      per_page: 20,
    });
  } catch (err) {
    throw new Error(`search MR for ${src}: ${err.message}`, { cause: err });
  }
  const [item, ok] = pickBranchMR(parseGongfengMRRecords(raw), src);
  if (!ok) {
    return [new DeliveryMR(), false];
  }
  let url = (item.WebURL ?? "").trim();
  const [, , parsed, parsedOK] = ParseGongfengMR(url);
  if (parsedOK) {
    url = parsed;
  } else {
    url = GongfengMRURL(project, item.IID);
  }
  return [
    new DeliveryMR({
      Project: project,
      IID: item.IID,
      URL: url,
      TargetBranch: item.TargetBranch,
      GongfengState: normalizeMRState(item.State),
    }),
    true,
  ];
};

/**
 * 按运行凭据查询从 `SourceBranch` 指向 `TargetBranch` 的全部 MR（附带远端报告的 `HeadSHA`）。
 * 使用场景：验证门禁确认当前最新提交是否已有对应目标分支的 MR 或已合入。
 *
 * @param {Object} q 查询条件对象（`domain.BranchMRQuery`）。
 * @returns {DeliveryMR[]} 匹配的交付 MR 列表。
 */
Service.prototype.FindBranchMRsInto = function FindBranchMRsInto(q) {
  const project = (q?.RemoteProject ?? "").trim();
  const src = (q?.SourceBranch ?? "").trim();
  const target = (q?.TargetBranch ?? "").trim();
  if (project === "" || src === "" || target === "") {
    return [];
  }
  if (project.startsWith("github:")) {
    const [g, identity] = this.githubClientForRun(project, q.ProjectID, q.GitToken);
    let pulls;
    try {
      pulls = g.listPulls(src, target);
    } catch (err) {
      throw new Error(`以${identity}查询 GitHub 失败：${err.message}`, { cause: err });
    }
    return githubPullsInto(pulls, project, src, target);
  }
  const [client, source] = this.gongfengClientForRun(project, q);
  let raw;
  try {
    raw = client.Clone(15 * 1000).CallTool("search_merge_request", {
      project_id: project,
      source_branch: src,
      target_branch: target,
      per_page: 20,
    });
  } catch (err) {
    throw new Error(`以 ${source} 查询工蜂 MR ${src} 失败：${err.message}`, { cause: err });
  }
  return gongfengMRsInto(parseGongfengMRRecords(raw), project, src, target);
};

/**
 * 按运行所属项目及责任人解析工蜂 MCP 客户端；未指定项目时回退到首个绑定该仓库的项目。
 *
 * @param {string} project 工蜂远端项目标识。
 * @param {Object} q 分支 MR 查询对象。
 * @returns {[Object, string]} 二元组 `[mcpClient, bindingSource]`。
 */
Service.prototype.gongfengClientForRun = function gongfengClientForRun(project, q) {
  const local = (q?.ProjectID ?? "").trim();
  if (local === "" || this.projectAuth == null) {
    return this.gongfengClientForRemoteProject(project);
  }
  if ((q?.ResponsibleUserID ?? 0) <= 0) {
    return this.trackerClientForProject("gongfeng", local);
  }
  const [user, ok] = this.projectAuth.User(q.ResponsibleUserID);
  if (!ok) {
    throw new Error(`本轮责任人 ${q.ResponsibleUserID} 不存在`);
  }
  const binding = bindProjectUserTrackerMCP(
    "gongfeng",
    this.cfg.Get(),
    this.projectAuth.MCPServers(),
    local,
    user,
    "责任人"
  );
  return [NewMCPClient(binding.URL, binding.Headers), binding.Source];
};

/**
 * 将工蜂 MR 原始记录过滤为匹配指定源分支与目标分支的 `DeliveryMR` 列表。
 *
 * @param {gongfengListedMR[]} items 工蜂 MR 记录列表。
 * @param {string} project 工蜂项目标识。
 * @param {string} sourceBranch 源分支名。
 * @param {string} targetBranch 目标分支名。
 * @returns {DeliveryMR[]} 过滤后的 `DeliveryMR` 列表。
 */
function gongfengMRsInto(items, project, sourceBranch, targetBranch) {
  const out = [];
  for (const item of items ?? []) {
    const s = (item.SourceBranch ?? "").trim();
    if (s !== "" && !SameGitBranch(s, sourceBranch)) {
      continue;
    }
    if (!SameGitBranch(item.TargetBranch, targetBranch)) {
      continue;
    }
    let url = (item.WebURL ?? "").trim();
    const [, , parsed, ok] = ParseGongfengMR(url);
    if (ok) {
      url = parsed;
    } else {
      url = GongfengMRURL(project, item.IID);
    }
    out.push(
      new DeliveryMR({
        Project: project,
        IID: item.IID,
        URL: url,
        TargetBranch: item.TargetBranch,
        GongfengState: normalizeMRState(item.State),
        HeadSHA: (item.SHA ?? "").trim(),
      })
    );
  }
  return out;
}

/**
 * 从候选 MR 列表中挑选最佳分支 MR：优先未关闭且 IID 最大者，否则取已关闭中 IID 最大者。
 *
 * @param {gongfengListedMR[]} items 候选 MR 列表。
 * @param {string} sourceBranch 目标源分支名。
 * @returns {[gongfengListedMR, boolean]} 二元组 `[bestMR, found]`。
 */
function pickBranchMR(items, sourceBranch) {
  let best = new gongfengListedMR();
  let found = false;
  let bestClosed = false;
  for (const item of items ?? []) {
    const s = (item.SourceBranch ?? "").trim();
    if (s !== "" && !SameGitBranch(s, sourceBranch)) {
      continue;
    }
    const closed = normalizeMRState(item.State) === "closed";
    if (!found || (bestClosed && !closed) || (bestClosed === closed && item.IID > best.IID)) {
      best = item;
      found = true;
      bestClosed = closed;
    }
  }
  return [best, found];
}

/**
 * 解析工蜂 `search_merge_request` 响应文本，按 `IID` 去重提取全部有效 `gongfengListedMR` 条目。
 *
 * @param {string} raw 原始 JSON 字符串。
 * @returns {gongfengListedMR[]} 去重后的 MR 记录数组。
 */
function parseGongfengMRRecords(raw) {
  const out = [];
  // 键为整数 IID，对应 Go `map[int]struct{}`（非字符串键使用 Map）。
  const seen = new Map();
  const add = (items) => {
    for (const item of items ?? []) {
      if (item.IID <= 0 || seen.has(item.IID)) {
        continue;
      }
      seen.set(item.IID, true);
      out.push(item);
    }
  };
  visitGongfengMRPayload(raw, (items) => {
    add(items);
    return false;
  });
  return out;
}

/**
 * 解析工蜂常见时间格式字符串为 UTC `Date` 对象；无法解析时返回 `null`。
 *
 * @param {string} raw 原始时间字符串。
 * @returns {Date | null} 解析成功的 `Date` 或 `null`。
 */
function parseGongfengTime(raw) {
  raw = (raw ?? "").trim();
  if (raw === "") {
    return null;
  }
  const normalized = raw.includes(" ") && !raw.includes("T") ? raw.replace(" ", "T") + "Z" : raw;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) {
    return null;
  }
  return d;
}

/**
 * 提取已合入工蜂 MR 的合入时间（依次读取 `MergedAt`、`ResolvedAt`，绝不误用 `UpdatedAt`）。
 *
 * @param {gongfengListedMR} mr MR 记录对象。
 * @returns {Date | null} 合入时间或 `null`。
 */
function gongfengMRMergedAt(mr) {
  if (normalizeMRState(mr.State) === "merged") {
    for (const raw of [mr.MergedAt, mr.ResolvedAt]) {
      const at = parseGongfengTime(raw);
      if (at != null) {
        return at;
      }
    }
  }
  return null;
}

/**
 * 从工蜂响应中提取首个打开状态且匹配可选目标分支的 MR `(globalID, iid)`。
 *
 * @param {string} raw 原始 JSON 字符串。
 * @param {string} wantTarget 期望目标分支（为空表示不限）。
 * @returns {[number, number, boolean]} 三元组 `[globalID, iid, ok]`。
 */
function parseGongfengOpenMR(raw, wantTarget) {
  let globalID = 0;
  let iid = 0;
  let ok = false;
  const want = (wantTarget ?? "").trim();
  visitGongfengMRPayload(raw, (items) => {
    for (const item of items ?? []) {
      const state = normalizeMRState(item.State);
      if (state === "opened" || state === "reopened") {
        const tgt = (item.TargetBranch ?? "").trim();
        if (want !== "" && tgt !== "" && tgt.toLowerCase() !== want.toLowerCase()) {
          continue;
        }
        globalID = item.ID;
        iid = item.IID;
        ok = item.ID !== 0 || item.IID !== 0;
        if (ok) {
          return true;
        }
      }
    }
    return false;
  });
  return [globalID, iid, ok];
}

/**
 * 按多层兼容顺序遍历工蜂 MCP 响应负载（`{"data":[...]}`、`{"data":{...}}`、`{"items":[...]}`、裸数组、裸对象），
 * 一旦回调 `visit` 返回 `true` 即停止。
 *
 * @param {string} raw 原始 JSON 字符串。
 * @param {function(gongfengListedMR[]): boolean} visit 候选列表访问回调。
 * @returns {void} 无返回值。
 */
function visitGongfengMRPayload(raw, visit) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (parsed && !Array.isArray(parsed) && typeof parsed === "object") {
    if (Array.isArray(parsed.data)) {
      if (visit(parsed.data.map((x) => new gongfengListedMR(x)))) {
        return;
      }
    } else if (parsed.data && typeof parsed.data === "object") {
      if (visit([new gongfengListedMR(parsed.data)])) {
        return;
      }
    }
    if (Array.isArray(parsed.items)) {
      if (visit(parsed.items.map((x) => new gongfengListedMR(x)))) {
        return;
      }
    }
    visit([new gongfengListedMR(parsed)]);
    return;
  }
  if (Array.isArray(parsed)) {
    visit(parsed.map((x) => new gongfengListedMR(x)));
  }
}

module.exports = {
  ErrNoOpenMR,
  gongfengListedMR,
  parseGongfengMROpenID,
  parseGongfengMRRecords,
  parseGongfengTime,
  gongfengMRMergedAt,
  parseGongfengOpenMR,
  visitGongfengMRPayload,
  gongfengMRsInto,
  pickBranchMR,
};
