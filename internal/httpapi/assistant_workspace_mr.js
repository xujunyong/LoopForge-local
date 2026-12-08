"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_workspace_mr.go
 * 职责边界：在对话工作区回合结束后，扫描工作区内的 Git 检出与本轮访问过的 Git 主机，
 *           自动发现发言人新创建的 GitHub PR 或 GitLab MR 并登记到项目需求以便后续合入追踪。
 */

const { GitPlatformGitHub, GitPlatformGitLab } = require("../domain/git_http_credential.js");
const { MRDeliveryKey } = require("../domain/mr_delivery.js");
const { GongfengMRURL } = require("../domain/delivery_mr.js");
const { MRProjectGitLab, ParseDeliveryMRURL } = require("../domain/mr.js");
const { RunnerWorkspaceRequest, RunnerWorkspaceOperationCheckouts } = require("../domain/runner_workspace.js");
const { Client: gitegressClient } = require("../gitegress/client.js");
const { HTTPSRemoteHost, ParseSSHRemote, HTTPSHostScope } = require("../gitwork/http_auth.js");
const { Checkouts } = require("../gitwork/checkouts.js");
const { agentToolGateway } = require("./agent_tool_mcp.js");
const { conversationRequirement } = require("./assistant_conversation_issue.js");
const { runnerWorkspaceRunID } = require("./run_workspace.js");
const { truncateRunes } = require("./assistant_prompt.js");

/** 默认 GitHub API 根地址（测试可替换）。 */
let githubAPIBase = "https://api.github.com";

/**
 * 解析凭证对应的 Git 托管平台 API 根地址。
 * @param {object} cred - Git HTTP 凭证（domain.GitHTTPCredential）。
 * @returns {string} API 根地址。
 */
let gitHostAPIBase = (cred) => {
  if (cred.Host === "github.com") {
    return githubAPIBase;
  }
  return cred.APIBase();
};

/** 控制面访问 Git 主机的 HTTP 客户端工厂（测试可替换）。 */
let gitHostClient = gitegressClient;

const turnDeliveryTimeout = 20 * 1000;
const turnDeliveryRepoMax = 10;
const turnDeliveryPullsMax = 30;

/**
 * 表示已交付并待登记到需求的 PR/MR 信息。
 */
class deliveredMR {
  /**
   * 构造交付 MR 记录。
   * @param {object} [init={}] - 初始化字段。
   */
  constructor(init = {}) {
    this.Repository = init.Repository || "";
    this.URL = init.URL || "";
    this.TargetBranch = init.TargetBranch || "";
    this.RegisteredBy = init.RegisteredBy || 0;
  }
}

/**
 * 从全部仓库列表中筛选出指定项目的仓库。
 * @param {Array<object>} all - 全部仓库列表。
 * @param {string} projectID - 项目 ID。
 * @returns {Array<object>} 属于该项目的仓库列表。
 */
function projectRepositories(all, projectID) {
  const out = [];
  for (const r of all || []) {
    if (r.ProjectID === projectID) {
      out.push(r);
    }
  }
  return out;
}

/**
 * 以 GitHub 字段格式统一表示工作区发现的 GitHub PR 或 GitLab MR。
 */
class workspacePull {
  /**
   * 构造工作区 PR/MR 对象。
   * @param {object} [init={}] - 初始化字段。
   */
  constructor(init = {}) {
    this.Number = init.Number ?? init.number ?? 0;
    this.URL = init.URL ?? init.html_url ?? "";
    this.Title = init.Title ?? init.title ?? "";
    this.Body = init.Body ?? init.body ?? "";
    this.State = init.State ?? init.state ?? "";
    this.MergedAt = init.MergedAt ?? init.merged_at ?? null;
    this.CreatedAt = init.CreatedAt ?? init.created_at ?? null;
    this.User = init.User ?? init.user ?? { Login: "" };
    this.Head = init.Head ?? init.head ?? { SHA: "" };
    this.Base = init.Base ?? init.base ?? { Ref: "" };
    this.mergeRequest = Boolean(init.mergeRequest);
  }

  /**
   * 生成 Markdown 形式的 PR/MR 链接文本。
   * @returns {string} Markdown 链接。
   */
  link() {
    if (this.mergeRequest) {
      return `[MR !${this.Number}](${this.URL})`;
    }
    return `[PR #${this.Number}](${this.URL})`;
  }
}

/**
 * 在回合结束后扫描项目对话工作区中发言人新创建的 GitHub PR 与 GitLab MR，并自动关联/登记到需求。
 * @param {object} ctx - 上下文对象。
 * @param {object} s - 当前工具会话（AgentToolSession）。
 * @returns {string} 面向用户的登记结果提示文本；无新登记时返回空字符串。
 */
function registerTurnDeliveries(ctx, s) {
  if (s == null || s.ProjectID === "" || s.RunID !== "" || this.engine == null) {
    return "";
  }
  const hosts = s.requestedGitHosts();
  if (!hosts || Object.keys(hosts).length === 0) {
    return "";
  }
  const runID = s.conversationWorkspace();
  const [run, ok] = this.repo.RunState(runID);
  if (runID === "" || !ok || run.ExecutionContext.ProjectID !== s.ProjectID || (!run.IsWorkspace() && run.ExecutionContext.IssueID === "")) {
    return "";
  }
  let checkouts;
  try {
    checkouts = this.workspaceCheckouts(ctx, run);
  } catch (err) {
    console.log(`scan conversation workspace ${run.ID} checkouts: ${err}`);
    return "";
  }
  const heads = {};
  const repos = {};
  let count = 0;
  for (const checkout of checkouts || []) {
    for (const head of checkout.Heads || []) {
      heads[head] = true;
    }
    for (const remote of checkout.Remotes || []) {
      const [host, repoPath, parsedOk] = remoteRepository(remote);
      if (!parsedOk || count >= turnDeliveryRepoMax || (repos[host] && repos[host].includes(repoPath))) {
        continue;
      }
      const platform = hosts[host];
      if (platform === GitPlatformGitHub || platform === GitPlatformGitLab) {
        if (!repos[host]) {
          repos[host] = [];
        }
        repos[host].push(repoPath);
        count++;
      }
    }
  }
  if (Object.keys(heads).length === 0 || Object.keys(repos).length === 0) {
    return "";
  }
  const client = gitHostClient(this.repo.PlatformGitHTTPSAddresses.bind(this.repo));
  const pulls = [];
  for (const host of sortedKeys(repos)) {
    const [cred, credOk] = this.repo.GitHTTPCredentialForHost(ctx, s.UserID, host);
    if (!credOk || cred.Token === "") {
      continue;
    }
    try {
      let found;
      if (cred.Platform === GitPlatformGitLab) {
        found = this.workspaceMergeRequests(ctx, client, cred, repos[host], heads, run.CreatedAt);
      } else {
        found = workspacePulls(ctx, client, cred, repos[host], heads, run.CreatedAt);
      }
      pulls.push(...found);
    } catch (err) {
      console.log(`find conversation workspace ${run.ID} pull requests on ${host}: ${err}`);
      continue;
    }
  }
  const keys = [];
  for (const p of pulls) {
    const [project, iid, , parsedOk] = ParseDeliveryMRURL(p.URL);
    if (parsedOk) {
      keys.push(new MRDeliveryKey({ Project: project, IID: iid }));
    }
  }
  const tracked = this.repo.MRDeliveryStatesMap(keys);
  const fresh = [];
  for (const p of pulls) {
    const [project, iid, , parsedOk] = ParseDeliveryMRURL(p.URL);
    if (!parsedOk) {
      continue;
    }
    const state = tracked[`${project}#${iid}`] || tracked.get?.(new MRDeliveryKey({ Project: project, IID: iid }));
    if (state && String(state.IssueID || "").trim() !== "") {
      continue;
    }
    fresh.push(p);
  }
  if (fresh.length === 0) {
    return "";
  }
  const gateway = new agentToolGateway({ deps: this.deps });
  let issue;
  let created;
  try {
    [issue, created] = gateway.linkConversationRequirement(
      s,
      run,
      new conversationRequirement({ Title: fresh[0].Title.trim(), Description: fresh[0].Body.trim() }),
      true,
    );
  } catch (err) {
    console.log(`link conversation workspace ${run.ID} requirement for its pull requests: ${err}`);
    return "";
  }
  if (!issue || issue.ID === "") {
    return "";
  }
  const mrs = [];
  const links = [];
  for (const p of fresh) {
    mrs.push(new deliveredMR({ URL: p.URL, TargetBranch: p.Base.Ref, RegisteredBy: s.UserID }));
    links.push(p.link());
  }
  try {
    gateway.recordConversationMRs(issue.ID, mrs, projectRepositories(this.repo.Repositories(), s.ProjectID));
  } catch (err) {
    console.log(`record conversation workspace ${run.ID} delivery: ${err}`);
    return "";
  }
  if (created) {
    return `已新建需求 ${issue.ID}「${truncateRunes(issue.Title, 60)}」并登记 ${links.join("、")}，合入后需求自动完成。`;
  }
  return `已把 ${links.join("、")} 登记到需求 ${issue.ID}「${truncateRunes(issue.Title, 60)}」，合入后需求自动完成。`;
}

/**
 * 从 HTTPS 或 SSH 远程地址中提取 HTTPS 主机名与仓库路径。
 * @param {string} remote - Git 远程地址。
 * @returns {[string, string, boolean]} 返回 [host, path, ok]。
 */
function remoteRepository(remote) {
  remote = withoutURLUserinfo(remote);
  let host = "";
  let repoPath = "";
  const [httpsHost, isHTTPS] = HTTPSRemoteHost(remote);
  if (isHTTPS) {
    try {
      const u = new URL(remote);
      host = httpsHost;
      repoPath = u.pathname;
    } catch (_) {
      return ["", "", false];
    }
  } else {
    try {
      const parsed = ParseSSHRemote(remote);
      host = HTTPSHostScope(parsed.Host);
      repoPath = parsed.Path;
    } catch (_) {
      return ["", "", false];
    }
  }
  repoPath = repoPath.replace(/^\/+|\/+$/g, "");
  if (repoPath.endsWith(".git")) {
    repoPath = repoPath.slice(0, -".git".length);
  }
  if (!repoPath.includes("/") || repoPath.includes("..")) {
    return ["", "", false];
  }
  return [host, repoPath, true];
}

/**
 * 返回对象按字典序排序后的键列表。
 * @param {object} m - 键为字符串的对象。
 * @returns {string[]} 排序后的键数组。
 */
function sortedKeys(m) {
  return Object.keys(m || {}).sort();
}

/**
 * 列出运行工作区内的所有 Git 检出信息（支持远端 Runner 与本地工作区）。
 * @param {object} ctx - 上下文对象。
 * @param {object} run - 运行状态对象（domain.Run）。
 * @returns {Array<object>} Git 检出列表（gitwork.Checkout）。
 */
function workspaceCheckouts(ctx, run) {
  const runnerID = this.engine.RunExecutionRunner(run);
  if (runnerID !== "") {
    if (this.runnerControls == null) {
      throw new Error("remote workspace channel is not configured");
    }
    const response = this.runnerControls.requestWorkspace(ctx, runnerID, new RunnerWorkspaceRequest({
      RunID: runnerWorkspaceRunID(run),
      RunStatus: run.Status,
      WorkspaceLayout: run.ExecutionContext.RunnerWorkspaceLayout,
      Operation: RunnerWorkspaceOperationCheckouts,
    }));
    if (response.Error !== "") {
      throw new Error(response.Error);
    }
    const payload = JSON.parse(String(response.Payload || "{}"));
    return payload.checkouts || [];
  }
  const [root, reason] = this.engine.LocalRunWorkspace(run);
  if (reason !== "") {
    throw new Error(reason);
  }
  return Checkouts(ctx, root);
}

/**
 * 查询 GitHub 仓库中由当前令牌用户在 since 之后创建、且 head 提交在 heads 中的打开或已合入 PR。
 * @param {object} ctx - 上下文对象。
 * @param {object} client - HTTP 客户端。
 * @param {object} cred - Git HTTP 凭证密钥（domain.GitHTTPCredentialSecret）。
 * @param {string[]} repos - 仓库路径列表（owner/repo）。
 * @param {Object<string, boolean>} heads - 工作区本地分支指向的提交 SHA 集合。
 * @param {Date} since - 工作区创建时间。
 * @returns {Array<workspacePull>} 符合条件的 PR 列表。
 */
function workspacePulls(ctx, client, cred, repos, heads, since) {
  const user = gitHostGet(ctx, client, cred, "/user");
  if (!user || !user.login) {
    throw new Error("GitHub did not return the token's user");
  }
  const out = [];
  for (const repo of repos) {
    const apiPath = `/repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=${turnDeliveryPullsMax}`;
    let list;
    try {
      list = gitHostGet(ctx, client, cred, apiPath);
    } catch (err) {
      console.log(`list pull requests of ${cred.Host}/${repo}: ${err}`);
      continue;
    }
    for (const raw of list || []) {
      const p = new workspacePull({
        Number: raw.number,
        URL: raw.html_url,
        Title: raw.title,
        Body: raw.body,
        State: raw.state,
        MergedAt: raw.merged_at ? new Date(raw.merged_at) : null,
        CreatedAt: raw.created_at ? new Date(raw.created_at) : null,
        User: { Login: raw.user?.login || "" },
        Head: { SHA: raw.head?.sha || "" },
        Base: { Ref: raw.base?.ref || "" },
      });
      if (p.CreatedAt && since && p.CreatedAt.getTime() < new Date(since).getTime()) {
        break;
      }
      if (
        p.User.Login.toLowerCase() !== String(user.login).toLowerCase() ||
        !heads[p.Head.SHA] ||
        (p.State === "closed" && p.MergedAt == null) ||
        !sameDeliveryHost(p.URL, cred.Host)
      ) {
        continue;
      }
      out.push(p);
    }
  }
  return out;
}

/**
 * 查询 GitLab 仓库中由当前令牌用户在 since 之后创建、且提交 SHA 在 heads 中的 MR。
 * @param {object} ctx - 上下文对象。
 * @param {object} client - HTTP 客户端。
 * @param {object} cred - Git HTTP 凭证密钥（domain.GitHTTPCredentialSecret）。
 * @param {string[]} repos - 仓库路径列表。
 * @param {Object<string, boolean>} heads - 工作区本地分支指向的提交 SHA 集合。
 * @param {Date} since - 工作区创建时间。
 * @returns {Array<workspacePull>} 符合条件的 MR 列表。
 */
function workspaceMergeRequests(ctx, client, cred, repos, heads, since) {
  let approvedAddresses;
  try {
    approvedAddresses = this.repo.PlatformGitHTTPSAddresses(ctx, cred.Host);
  } catch (err) {
    throw new Error(`load Git HTTPS host authorization: ${err.message || err}`);
  }
  const user = gitHostGet(ctx, client, cred, "/user");
  if (!user || !(user.id > 0)) {
    throw new Error("GitLab did not return the token's user");
  }
  const ipv6Host = cred.Host.startsWith("[");
  const out = [];
  for (const repo of repos) {
    const q = new URLSearchParams({
      author_id: String(user.id),
      created_after: new Date(since).toISOString(),
      state: "all",
      order_by: "created_at",
      sort: "desc",
      per_page: String(turnDeliveryPullsMax),
    });
    let list;
    try {
      list = gitHostGet(ctx, client, cred, `/projects/${encodeURIComponent(repo)}/merge_requests?${q.toString()}`);
    } catch (err) {
      console.log(`list merge requests of ${cred.Host}/${repo}: ${err}`);
      continue;
    }
    for (const mr of list || []) {
      const createdAt = mr.created_at ? new Date(mr.created_at) : null;
      if ((createdAt && since && createdAt.getTime() < new Date(since).getTime()) || !heads[mr.sha] || mr.state === "closed" || mr.state === "locked") {
        continue;
      }
      let link = mr.web_url || "";
      let matchesHost = sameDeliveryHost(link, cred.Host);
      if (ipv6Host || ((approvedAddresses || []).length !== 0 && !matchesHost)) {
        link = GongfengMRURL(MRProjectGitLab + cred.Host + "/" + repo, mr.iid);
        matchesHost = sameDeliveryHost(link, cred.Host);
      }
      if (!matchesHost) {
        console.log(`skip merge request !${mr.iid} from ${cred.Host}/${repo}: web link is invalid or uses a different endpoint`);
        continue;
      }
      const p = new workspacePull({
        Number: mr.iid,
        URL: link,
        Title: mr.title || "",
        Body: mr.description || "",
        State: mr.state || "",
        MergedAt: mr.merged_at ? new Date(mr.merged_at) : null,
        CreatedAt: createdAt,
        Head: { SHA: mr.sha || "" },
        Base: { Ref: mr.target_branch || "" },
        mergeRequest: true,
      });
      out.push(p);
    }
  }
  return out;
}

/**
 * 校验 API 返回的 PR/MR 链接是否为合法交付链接且与被查询主机一致。
 * @param {string} link - PR/MR 链接。
 * @param {string} host - 目标主机作用域。
 * @returns {boolean} 是否匹配。
 */
function sameDeliveryHost(link, host) {
  const [, , , ok] = ParseDeliveryMRURL(link);
  if (!ok) {
    return false;
  }
  try {
    const u = new URL(link);
    const scope = HTTPSHostScope("https://" + u.host);
    return scope === host;
  } catch (_) {
    return false;
  }
}

/**
 * 使用指定 Git 主机凭证发起 GET 请求并解码 JSON 响应（限制最大 8 MiB）。
 * @param {object} ctx - 上下文对象。
 * @param {object} client - HTTP 客户端。
 * @param {object} cred - Git HTTP 凭证密钥。
 * @param {string} apiPath - 相对 API 路径。
 * @returns {*} 解码后的 JSON 对象。
 */
function gitHostGet(ctx, client, cred, apiPath) {
  const base = gitHostAPIBase(cred.GitHTTPCredential || cred);
  if (base === "") {
    throw new Error(`${cred.Host} has no API the platform can call`);
  }
  const headers = {};
  const [authKey, authVal] = cred.APIAuthHeader();
  headers[authKey] = authVal;
  if (cred.Platform === GitPlatformGitHub) {
    headers.Accept = "application/vnd.github+json";
    headers["X-GitHub-Api-Version"] = "2022-11-28";
  }
  let res;
  try {
    res = client.Do({ ctx, method: "GET", url: base + apiPath, headers });
  } catch (err) {
    throw new Error(`${cred.Host} request failed: ${err.message || err}`);
  }
  try {
    if (res.StatusCode < 200 || res.StatusCode >= 300) {
      throw new Error(`${cred.Host} returned HTTP ${res.StatusCode}`);
    }
    const raw = typeof res.Body === "string" ? res.Body : String(res.Body || "");
    const limited = Buffer.from(raw, "utf8").subarray(0, 8 << 20).toString("utf8");
    return JSON.parse(limited);
  } finally {
    if (res && res.Body && typeof res.Body.Close === "function") {
      res.Body.Close();
    }
  }
}

/**
 * 移除 URL 中的用户信息（用户名与密码），保留其余部分。
 * @param {string} raw - 原始 URL 字符串。
 * @returns {string} 去除用户信息后的 URL。
 */
function withoutURLUserinfo(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (!u.username && !u.password) {
      return raw;
    }
    u.username = "";
    u.password = "";
    return u.toString();
  } catch (_) {
    return raw;
  }
}

// 挂载到 assistantHandlers 原型
const { assistantHandlers } = require("./assistant.js");
assistantHandlers.prototype.registerTurnDeliveries = registerTurnDeliveries;
assistantHandlers.prototype.workspaceCheckouts = workspaceCheckouts;
assistantHandlers.prototype.workspaceMergeRequests = workspaceMergeRequests;

module.exports = {
  githubAPIBase,
  gitHostAPIBase,
  gitHostClient,
  turnDeliveryTimeout,
  turnDeliveryRepoMax,
  turnDeliveryPullsMax,
  deliveredMR,
  projectRepositories,
  workspacePull,
  remoteRepository,
  sortedKeys,
  workspacePulls,
  sameDeliveryHost,
  gitHostGet,
  withoutURLUserinfo,
};
