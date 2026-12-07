// external_mr.js —— 对应 Go 文件：internal/tracker/external_mr.go
//
// 文件作用与职责边界：
// 负责使用登记用户的按主机 Git HTTP 凭据，通过出口安全客户端刷新外部 GitHub Enterprise PR 或
// 自建 GitLab MR 的最新合并状态、目标分支与合入时间。
//
// Go 与 JS 语法差异说明：
// - Go 的 `GitHTTPCredentialStore` 接口以 JSDoc `@typedef` 表达；
// - Go 的 `(ok bool, err error)` 译为成功返回 `boolean`、失败 `throw Error`；
// - Go 的 `(s *Service)` 跨文件方法挂载在 `Service.prototype` 上。

"use strict";

const { GitPlatformGitHub, GitPlatformGitLab, ExternalMRProject } = require("../domain/git_http_credential.js");
const { ParseRepositoryURL } = require("../domain/repository.js");
const { Client: gitEgressClient } = require("../gitegress/gitegress.js");
const { githubPull } = require("./github.js");
const { Service } = require("./service.js"); // 待翻译

/**
 * 按主机提供用户 Git HTTP 凭据的存储契约（对应 Go `GitHTTPCredentialStore` 接口）。
 *
 * @typedef {Object} GitHTTPCredentialStore
 * @property {function(AbortSignal | null, number, string): [Object, boolean]} GitHTTPCredentialForHost 查询用户在指定主机上的 Git HTTP 凭据。
 */

/**
 * 使用登记人的 Git HTTP 凭据刷新外部 GitHub Enterprise PR 或 GitLab MR 的状态并写回仓储；
 * 若登记人无对应凭据则保持原记录不变并返回 `false`。
 * 使用场景：MR 状态同步轮询刷新非工蜂外部平台的 MR/PR 状态。
 *
 * @param {Object} store MR 交付状态仓储（`MRDeliveryStore`）。
 * @param {Object} row 待刷新的 MR 状态行（`domain.MRDeliveryState`）。
 * @returns {boolean} 是否成功刷新并写回状态。
 */
Service.prototype.refreshExternalDelivery = function refreshExternalDelivery(store, row) {
  const { normalizeMRState } = require("./mr_delivery_sync.js"); // 待翻译
  let [platform, host, repoPath, valid] = ExternalMRProject(row.MRProject);
  if ((row.MRProject ?? "").startsWith("github:")) {
    const trimmed = row.MRProject.slice("github:".length);
    const [info, ok] = ParseRepositoryURL("https://github.com/" + trimmed);
    if (ok && info.Project === row.MRProject) {
      platform = GitPlatformGitHub;
      host = "github.com";
      repoPath = trimmed;
      valid = true;
    }
  }
  if (!valid || row.MRIID <= 0) {
    throw new Error(`invalid MR project "${row.MRProject}"`);
  }
  const creds =
    this.projectAuth && typeof this.projectAuth.GitHTTPCredentialForHost === "function" ? this.projectAuth : null;
  if (creds == null || row.RegisteredBy <= 0) {
    return false;
  }
  const [cred, found] = creds.GitHTTPCredentialForHost(null, row.RegisteredBy, host);
  if (!found || (cred.Token ?? "") === "" || cred.Platform !== platform) {
    return false;
  }
  let state = "";
  let target = "";
  let mergedAt = null;
  if (platform === GitPlatformGitLab) {
    const mr = {};
    this.gitHostGet(
      null,
      store.PlatformGitHTTPSAddresses,
      cred,
      "/projects/" + encodeURIComponent(repoPath) + "/merge_requests/" + String(row.MRIID),
      mr
    );
    let rawState = mr.state ?? "";
    if (rawState === "locked") {
      rawState = "opened";
    }
    state = normalizeMRState(rawState);
    target = mr.target_branch ?? "";
    if (mr.merged_at != null && state === "merged") {
      mergedAt = new Date(mr.merged_at);
    }
  } else {
    const rawPull = {};
    this.gitHostGet(
      null,
      store.PlatformGitHTTPSAddresses,
      cred,
      "/repos/" + repoPath + "/pulls/" + String(row.MRIID),
      rawPull
    );
    const p = new githubPull(rawPull);
    const d = p.delivery(row.MRProject);
    state = d.GongfengState;
    target = d.TargetBranch;
    mergedAt = p.mergedAt();
  }
  if (state === "") {
    throw new Error(`${host} returned no state for ${row.MRProject}!${row.MRIID}`);
  }
  store.UpdateMRDeliveryState(row.MRProject, row.MRIID, state, target, mergedAt, new Date());
  return true;
};

/**
 * 通过出口安全 HTTP 客户端向外部 Git 托管平台 API 发起 GET 请求并将 JSON 响应解码到 `out`。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {function(string): string[]} lookup 平台允许的 HTTPS 主机地址解析函数。
 * @param {Object} cred 用户主机 Git HTTP 凭据对象（`domain.GitHTTPCredentialSecret`）。
 * @param {string} reqPath API 相对路径。
 * @param {Object} out JSON 解码输出容器对象。
 * @returns {void} 无返回值。
 */
Service.prototype.gitHostGet = function gitHostGet(ctx, lookup, cred, reqPath, out) {
  let base = cred.APIBase();
  let client = gitEgressClient(lookup);
  if (cred.Host === "github.com" && (this.githubAPIBase ?? "") !== "") {
    base = this.githubAPIBase;
    client = { Do: this.httpDo };
  }
  if ((this.gitHostAPIBase ?? "") !== "") {
    base = this.gitHostAPIBase;
    client = { Do: this.httpDo };
  }
  if (base === "") {
    throw new Error(`${cred.Host} has no API the platform can call`);
  }
  const headers = {};
  const [authKey, authVal] = cred.APIAuthHeader();
  headers[authKey] = authVal;
  if (cred.Platform === GitPlatformGitHub) {
    headers["Accept"] = "application/vnd.github+json";
    headers["X-GitHub-Api-Version"] = "2022-11-28";
  }
  let res;
  try {
    res = client.Do({ ctx, method: "GET", url: base + reqPath, headers });
  } catch (err) {
    throw new Error(`${cred.Host} request failed: ${err.message}`, { cause: err });
  }
  try {
    if (res.StatusCode < 200 || res.StatusCode >= 300) {
      throw new Error(
        `${cred.Host} returned HTTP ${res.StatusCode}; check the registering user's Git access token for this host`
      );
    }
    const payload = res.ReadLimited ? res.ReadLimited(4 << 20) : Buffer.from(res.Body ?? "");
    Object.assign(out, JSON.parse(payload.toString("utf8")));
  } finally {
    if (res.Body && typeof res.Body.Close === "function") {
      res.Body.Close();
    }
  }
};

module.exports = {};
