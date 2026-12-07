// login_models.js —— 对应 Go 文件：internal/runner/login_models.go
//
// 文件作用与职责边界：
// 负责在 Runner 侧查询指定模型提供商在当前执行机器上通过本地 CLI 登录态可见的模型列表，
// 并将探测结果封装为 `domain.RunnerWorkspaceResponse` 返回给控制面。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(d *Daemon) runnerLoginModels(...)` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `http.StatusBadGateway` / `http.StatusNotFound` 对应 HTTP 状态码数字 `502` / `404`；
// - Go 的 `(models, err)` 译为正常返回模型结果、失败 `throw Error`。

"use strict";

const { RuntimeStatusOnline } = require("../domain/runner.js");
const { RunnerWorkspaceResponse } = require("../domain/runner_workspace.js");
const { DiscoverRunnerLoginModels } = require("../runtime/conversation_login_models.js");
const { Daemon } = require("./daemon.js"); // 待翻译

/**
 * 查找当前在线且匹配指定提供商的本地 CLI，并探测其登录态下可用的模型列表。
 * 使用场景：控制面通过工作区请求查询 Runner 本机登录账号可用模型时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} provider 模型提供商标识（如 `"codex"`、`"claude-code"`）。
 * @returns {RunnerWorkspaceResponse} 包含模型列表载荷或错误状态码的工作区响应对象。
 */
Daemon.prototype.runnerLoginModels = function runnerLoginModels(ctx, provider) {
  const { runnerWorkspacePayload } = require("./workspace.js"); // 待翻译
  for (const cli of this.currentRuntimes()) {
    if (cli.Provider !== provider || cli.BinaryPath === "" || cli.Status !== RuntimeStatusOnline) {
      continue;
    }
    try {
      const models = DiscoverRunnerLoginModels(ctx, provider, cli.BinaryPath);
      return runnerWorkspacePayload(models);
    } catch (err) {
      return new RunnerWorkspaceResponse({ Status: 502, Error: err.message });
    }
  }
  return new RunnerWorkspaceResponse({ Status: 404, Error: "执行机器上的 CLI 当前不可用" });
};

module.exports = {};
