// git_http.js —— 对应 Go 文件：internal/runner/git_http.go
//
// 文件作用与职责边界：
// 负责将 Runner 任务调用配置（`domain.RunnerInvocation`）中的 Git HTTP 凭据与提交者身份
// 转换为运行时凭据对象（`runtime.RunCredentials`），并将主机级 HTTP 凭据注入上下文，
// 供 Runner 侧 Git 克隆、拉取与推送操作复用。
//
// Go 与 JS 语法差异说明：
// - Go 的 `map[string]gitwork.HTTPCredential` 译为普通对象 `{}`；
// - Go 的 `context.Context` 译为 `AbortSignal` 或携带上下文数据的对象。

"use strict";

const { HTTPCredential, WithHTTPCredentials } = require("../gitwork/http_credentials.js");
const { RunCredentials } = require("../runtime/runtime.js");

/**
 * 从任务调用配置中提取 Git HTTP 凭据与 Git 提交用户名、邮箱，构造运行时凭据对象。
 * 使用场景：在 Runner 侧准备沙箱或执行环境需要注入 Git 凭据时调用。
 *
 * @param {Object | null} inv 任务调用配置（`*domain.RunnerInvocation`）。
 * @returns {RunCredentials} 运行时 Git 凭据对象；若 `inv` 为空则返回零值实例。
 */
function invocationGitCredentials(inv) {
  if (inv == null) {
    return new RunCredentials();
  }
  return new RunCredentials({
    GitHTTPCredentials: inv.GitHTTPCredentials,
    GitUserName: inv.GitUserName,
    GitUserEmail: inv.GitUserEmail,
  });
}

/**
 * 将任务调用配置中的各主机 Git HTTP 凭据写入上下文，返回携带 HTTP 凭据的新上下文。
 * 使用场景：在 Runner 执行仓库检出、基线对齐或分支集成前包装 Git 操作上下文。
 *
 * @param {AbortSignal | Object | null} ctx 上下文对象（`context.Context`）。
 * @param {Object | null} inv 任务调用配置（`*domain.RunnerInvocation`）。
 * @returns {AbortSignal | Object | null} 注入 HTTP 凭据后的上下文；若 `inv` 为空则原样返回 `ctx`。
 */
function invocationGitHTTPContext(ctx, inv) {
  if (inv == null) {
    return ctx;
  }
  const hosts = {};
  for (const [host, credential] of Object.entries(inv.GitHTTPCredentials ?? {})) {
    hosts[host] = new HTTPCredential({
      Username: credential.GitUsername(),
      Token: credential.Token,
    });
  }
  return WithHTTPCredentials(ctx, hosts);
}

module.exports = {
  invocationGitCredentials,
  invocationGitHTTPContext,
};
