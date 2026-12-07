// github.js —— 对应 Go 文件：internal/tracker/github.go
//
// 文件作用与职责边界：
// 实现 GitHub REST API 客户端与服务方法：涵盖项目 Owner/运行令牌鉴权构造、
// Pull Request 查询/创建/合并、GitHub Issues 分页拉取与内容哈希比对，以及单条 PR 交付状态刷新。
//
// Go 与 JS 语法差异说明：
// - Go 的 `githubClient` 与 `githubPull` 结构体译为带 `constructor(init = {})` 的类；
// - Go 的 `(githubPull, bool, error)` 译为成功返回 `[pull, found]`、失败 `throw Error`；
// - Go 的 `(s *Service)` 跨文件方法挂载在 `Service.prototype` 上。

"use strict";

const crypto = require("node:crypto");

const { DeliveryMR, GongfengMRURL } = require("../domain/delivery.js");
const { ExternalRef, Issue } = require("../domain/issue.js");
const { ParseRepositoryURL } = require("../domain/repository.js");
const { Service } = require("./service.js"); // 待翻译

/**
 * GitHub REST API 轻量客户端（对应 Go `githubClient` 结构体）。
 */
class githubClient {
  /**
   * 创建 GitHub API 客户端实例，按 Go 零值初始化字段。
   *
   * @param {Partial<githubClient>} [init={}] 可选初始字段值。
   * @returns {githubClient} 新的 `githubClient` 实例。
   */
  constructor(init = {}) {
    this.base = init.base ?? "";
    this.path = init.path ?? "";
    this.token = init.token ?? "";
    this.http = init.http ?? null;
  }

  /**
   * 向目标仓库的 GitHub API 路径发送 HTTP 请求并可选解码 JSON 响应。
   *
   * @param {string} method HTTP 方法。
   * @param {string} suffix 相对 `/repos/<owner>/<repo>` 的路径后缀。
   * @param {any} input 可选请求体对象。
   * @param {Object | null} output 可选解码输出容器（对象或数组）。
   * @returns {void} 无返回值。
   */
  request(method, suffix, input, output) {
    let body = null;
    if (input != null) {
      body = Buffer.from(JSON.stringify(input), "utf8");
    }
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    };
    if (this.token !== "") {
      headers["Authorization"] = "Bearer " + this.token;
    }
    let res;
    try {
      res = this.http.Do({
        method,
        url: this.base + "/repos/" + this.path + suffix,
        headers,
        body,
      });
    } catch (err) {
      throw new Error("GitHub request failed", { cause: err });
    }
    try {
      if (res.StatusCode < 200 || res.StatusCode >= 300) {
        throw new Error(
          `GitHub returned HTTP ${res.StatusCode}; check the project owner's Git token and repository permissions`
        );
      }
      if (output == null) {
        if (res.ReadLimited) {
          res.ReadLimited(4 << 20);
        }
        return;
      }
      const payload = res.ReadLimited ? res.ReadLimited(8 << 20) : Buffer.from(res.Body ?? "");
      const parsed = JSON.parse(payload.toString("utf8"));
      if (Array.isArray(output) && Array.isArray(parsed)) {
        output.splice(0, output.length, ...parsed);
      } else {
        Object.assign(output, parsed);
      }
    } finally {
      if (res.Body && typeof res.Body.Close === "function") {
        res.Body.Close();
      }
    }
  }

  /**
   * 按源分支（及可选目标分支）查找最近更新的匹配 Pull Request。
   *
   * @param {string} branch 源分支名。
   * @param {string} target 可选目标分支名。
   * @returns {[githubPull, boolean]} 二元组 `[pull, found]`。
   */
  findPull(branch, target) {
    const list = this.listPulls(branch, target);
    for (const p of list) {
      if (p.Head.Ref === branch && (target === "" || p.Base.Ref === target)) {
        return [p, true];
      }
    }
    return [new githubPull(), false];
  }

  /**
   * 列出从 `branch` 发起（及可选指向 `target`）的 Pull Request，按更新时间倒序排列。
   *
   * @param {string} branch 源分支名。
   * @param {string} target 可选目标分支名。
   * @returns {githubPull[]} Pull Request 对象列表。
   */
  listPulls(branch, target) {
    const q = new URLSearchParams({
      state: "all",
      head: this.path.split("/")[0] + ":" + branch,
      per_page: "100",
      sort: "updated",
      direction: "desc",
    });
    if (target !== "") {
      q.set("base", target);
    }
    const rawList = [];
    this.request("GET", "/pulls?" + q.toString(), null, rawList);
    return rawList.map((item) => new githubPull(item));
  }
}

/**
 * GitHub Pull Request 响应模型（对应 Go `githubPull` 结构体）。
 */
class githubPull {
  /**
   * 创建 Pull Request 对象，兼容 JSON 小写字段与 Go 大写字段初始化。
   *
   * @param {Object} [init={}] 原始 JSON 或结构体初始值。
   * @returns {githubPull} 新的 `githubPull` 实例。
   */
  constructor(init = {}) {
    this.Number = init.Number ?? init.number ?? 0;
    this.URL = init.URL ?? init.html_url ?? "";
    this.State = init.State ?? init.state ?? "";
    this.Merged = init.Merged ?? init.merged ?? false;
    const rawMergedAt = init.MergedAt ?? init.merged_at ?? null;
    this.MergedAt = rawMergedAt ? (rawMergedAt instanceof Date ? rawMergedAt : new Date(rawMergedAt)) : null;
    this.Head = {
      Ref: init.Head?.Ref ?? init.head?.ref ?? "",
      SHA: init.Head?.SHA ?? init.head?.sha ?? "",
    };
    this.Base = {
      Ref: init.Base?.Ref ?? init.base?.ref ?? "",
    };
  }

  /**
   * 判断 PR 是否已合入（列表接口可能省略 `merged` 布尔字段，因此任一标志成立即视为已合入）。
   *
   * @returns {boolean} 是否已合入。
   */
  merged() {
    return Boolean(this.Merged || this.MergedAt != null);
  }

  /**
   * 返回形如 `"#N"` 的 PR 引用编号字符串。
   *
   * @returns {string} PR 引用串。
   */
  ref() {
    return "#" + String(this.Number);
  }

  /**
   * 将 GitHub PR 转换为统一的 `domain.DeliveryMR` 视图。
   *
   * @param {string} project 仓库标识（如 `github:owner/repo`）。
   * @returns {DeliveryMR} 标准化交付 MR 对象。
   */
  delivery(project) {
    let state = "opened";
    if (this.merged()) {
      state = "merged";
    } else if (this.State === "closed") {
      state = "closed";
    }
    return new DeliveryMR({
      Project: project,
      IID: this.Number,
      URL: GongfengMRURL(project, this.Number),
      State: state,
      GongfengState: state,
      TargetBranch: this.Base.Ref,
    });
  }

  /**
   * 返回 GitHub 记录的合入时间（未合入时返回 `null`）。
   *
   * @returns {Date | null} 合入时间对象或 `null`。
   */
  mergedAt() {
    if (this.MergedAt == null) {
      return null;
    }
    return new Date(this.MergedAt.getTime());
  }
}

/**
 * 根据 `github:owner/repo` 项目标识构造使用首个绑定项目 Owner Token 的 GitHub 客户端。
 *
 * @param {string} project GitHub 仓库标识。
 * @returns {githubClient} 初始化完成的客户端实例。
 */
Service.prototype.githubClient = function githubClientForProject(project) {
  const repoPath = (project ?? "").startsWith("github:") ? project.slice("github:".length) : project;
  const [info, ok] = ParseRepositoryURL("https://github.com/" + repoPath);
  if (!ok || info.Project !== project) {
    throw new Error("invalid GitHub repository");
  }
  let token = "";
  if (this.projectAuth != null) {
    for (const repo of this.projectAuth.Repositories() ?? []) {
      if (repo.Provider !== "github" || repo.GongfengProjectID !== project) {
        continue;
      }
      const [p, found] = this.projectAuth.Project(repo.ProjectID);
      if (found) {
        token = this.githubTokenForUser(p.OwnerID);
      }
      break;
    }
  }
  const base = this.githubAPIBase || "https://api.github.com";
  return new githubClient({
    base,
    path: repoPath,
    token,
    http: { Timeout: 30 * 1000, Do: this.httpDo },
  });
};

/**
 * 为单次运行选择 GitHub 鉴权客户端并说明所用凭据身份：优先本轮推送令牌，其次运行所属项目 Owner 的令牌。
 *
 * @param {string} project GitHub 仓库标识。
 * @param {string} localProjectID 平台项目 ID。
 * @param {string} gitToken 可选本轮运行使用的 Git Token。
 * @returns {[githubClient, string]} 二元组 `[client, identityLabel]`。
 */
Service.prototype.githubClientForRun = function githubClientForRun(project, localProjectID, gitToken) {
  const g = this.githubClient(project);
  const token = (gitToken ?? "").trim();
  if (token !== "") {
    g.token = token;
    return [g, "本轮责任人的 Git Token"];
  }
  const local = (localProjectID ?? "").trim();
  if (this.projectAuth == null || local === "") {
    return [g, "首个绑定该仓库的项目 Owner 的 Git Token"];
  }
  for (const repo of this.projectAuth.Repositories() ?? []) {
    if (repo.Provider !== "github" || repo.GongfengProjectID !== project || repo.ProjectID !== local) {
      continue;
    }
    g.token = "";
    const [p, found] = this.projectAuth.Project(local);
    if (found) {
      g.token = this.githubTokenForUser(p.OwnerID);
    }
    return [g, "项目 " + local + " Owner 的 Git Token"];
  }
  return [g, "首个绑定该仓库的项目 Owner 的 Git Token"];
};

/**
 * 查询指定用户绑定的 `github.com` 个人访问令牌。
 *
 * @param {number} userID 用户 ID。
 * @returns {string} 令牌字符串，未绑定返回 `""`。
 */
Service.prototype.githubTokenForUser = function githubTokenForUser(userID) {
  if (this.projectAuth && typeof this.projectAuth.GitHTTPCredentialForHost === "function") {
    const [credential, ok] = this.projectAuth.GitHTTPCredentialForHost(null, userID, "github.com");
    if (ok) {
      return credential.Token ?? "";
    }
  }
  return "";
};

/**
 * 从 PR 列表中过滤出源分支为 `branch`、目标分支为 `target` 的条目并转换为 `DeliveryMR`（附带 `HeadSHA`）。
 *
 * @param {githubPull[]} pulls PR 列表。
 * @param {string} project 仓库标识。
 * @param {string} branch 源分支名。
 * @param {string} target 目标分支名。
 * @returns {DeliveryMR[]} 匹配的交付 MR 列表。
 */
function githubPullsInto(pulls, project, branch, target) {
  const out = [];
  for (const p of pulls ?? []) {
    if (p.Head.Ref !== branch || p.Base.Ref !== target) {
      continue;
    }
    const mr = p.delivery(project);
    mr.HeadSHA = (p.Head.SHA ?? "").trim();
    out.push(mr);
  }
  return out;
}

/**
 * 按源分支名查找 GitHub 仓库上对应的 Pull Request 并转换为 `DeliveryMR`。
 *
 * @param {string} project GitHub 仓库标识。
 * @param {string} branch 源分支名。
 * @returns {[DeliveryMR, boolean]} 二元组 `[mr, found]`。
 */
Service.prototype.githubFindBranch = function githubFindBranch(project, branch) {
  const g = this.githubClient(project);
  const [p, ok] = g.findPull(branch, "");
  if (!ok) {
    return [new DeliveryMR(), false];
  }
  return [p.delivery(project), true];
};

/**
 * 将 GitHub 仓库的 `branch` 合并到 `target`：若已有打开 PR 则直接合并，否则先新建 PR 再合并。
 *
 * @param {string} project GitHub 仓库标识。
 * @param {string} branch 源分支名。
 * @param {string} target 目标分支名。
 * @param {string} title PR 标题。
 * @param {string} description PR 描述正文。
 * @returns {string} 合并成功的 PR 引用（如 `"#42"`），同分支返回 `""`。
 */
Service.prototype.githubMergeBranch = function githubMergeBranch(project, branch, target, title, description) {
  const { ErrNoOpenMR } = require("./merge_mr.js"); // 待翻译
  if (branch === "") {
    throw new Error("source branch is required");
  }
  if (branch === target) {
    return "";
  }
  const g = this.githubClient(project);
  let [p, found] = g.findPull(branch, target);
  if (found && p.merged()) {
    return p.ref();
  }
  if (!found || p.State === "closed") {
    if (target === "") {
      throw ErrNoOpenMR;
    }
    const prTitle = title || "LoopForge: " + branch + " → " + target;
    const created = {};
    g.request("POST", "/pulls", { head: branch, base: target, title: prTitle, body: description }, created);
    p = new githubPull(created);
  }
  const result = {};
  g.request("PUT", "/pulls/" + String(p.Number) + "/merge", { merge_method: "merge", sha: p.Head.SHA }, result);
  if (!result.merged) {
    throw new Error(`GitHub did not merge pull request #${p.Number}`);
  }
  return p.ref();
};

/**
 * 分页拉取 GitHub 仓库全部 Issues（跳过 Pull Request，上限 100 页）并同步写入本地需求库。
 *
 * @param {Object} store 需求仓储适配器（`IssueStoreAdapter`）。
 * @param {Object} repo 仓库对象（`domain.Repository`）。
 * @returns {number} 本次同步写入的需求条数。
 */
Service.prototype.pullGitHubIssues = function pullGitHubIssues(store, repo) {
  const { gongfengStateToStatus, applyExistingIssue } = require("./service.js"); // 待翻译
  const g = this.githubClient(repo.GongfengProjectID);
  let count = 0;
  for (let page = 1; page <= 100; page++) {
    const list = [];
    g.request("GET", "/issues?state=all&per_page=100&page=" + String(page), null, list);
    for (const item of list) {
      if (item.pull_request != null) {
        continue;
      }
      const id = `gh-${repo.ID}-${item.number}`;
      const now = new Date();
      const issue = new Issue({
        ID: id,
        Number: item.number,
        ProjectID: repo.ProjectID,
        RepositoryID: repo.ID,
        BaseBranch: repo.DefaultBranch,
        Kind: "issue",
        Title: item.title ?? "",
        Description: item.body ?? "",
        Priority: "medium",
        Source: "github",
        Status: gongfengStateToStatus(item.state ?? ""),
        CreatedAt: item.created_at ? new Date(item.created_at) : null,
        UpdatedAt: now,
        ExternalRef: new ExternalRef({
          Source: "github",
          ExternalID: String(item.id),
          ExternalIID: item.number,
          ExternalURL: item.html_url ?? "",
          ExternalState: item.state ?? "",
          ExternalType: "issue",
          SyncedAt: now,
          SourceContentHash: githubBodyHash(item.body ?? ""),
        }),
      });
      if (item.state === "open") {
        issue.Status = "todo";
      }
      if (item.state === "closed") {
        issue.CloseSource = "external";
      }
      const [old, ok] = store.Issue(id);
      if (ok) {
        applyExistingIssue(issue, old);
        if (
          (old.Clarification?.Status ?? "") !== "" ||
          (old.ExternalRef != null && githubBodyHash(old.Description) !== old.ExternalRef.SourceContentHash)
        ) {
          issue.Description = old.Description;
        }
      }
      store.PutIssue(issue);
      count += 1;
    }
    if (list.length < 100) {
      return count;
    }
  }
  throw new Error("GitHub import exceeded 100 pages; narrow the repository scope");
};

/**
 * 计算 GitHub Issue 正文的 SHA-256 十六进制摘要，用于判断本地是否改写过描述。
 *
 * @param {string} body Issue 正文文本。
 * @returns {string} 64 位小写十六进制 SHA-256 摘要。
 */
function githubBodyHash(body) {
  return crypto.createHash("sha256").update(body ?? "", "utf8").digest("hex");
}

/**
 * 刷新单条 GitHub Pull Request 的最新交付状态并写回 `MRDeliveryStore`。
 *
 * @param {Object} store MR 交付状态仓储。
 * @param {string} project GitHub 仓库标识。
 * @param {number} number Pull Request 编号。
 * @returns {void} 无返回值。
 */
Service.prototype.refreshGitHubDelivery = function refreshGitHubDelivery(store, project, number) {
  const g = this.githubClient(project);
  const rawPull = {};
  g.request("GET", "/pulls/" + String(number), null, rawPull);
  const p = new githubPull(rawPull);
  const d = p.delivery(project);
  store.UpdateMRDeliveryState(project, number, d.GongfengState, d.TargetBranch, p.mergedAt(), new Date());
};

module.exports = {
  githubClient,
  githubPull,
  githubPullsInto,
  githubBodyHash,
};
