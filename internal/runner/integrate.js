// integrate.js —— 对应 Go 文件：internal/runner/integrate.go
//
// 文件作用与职责边界：
// 负责在 Runner 侧执行 `integrate` 分支集成任务：在本次运行的共享检出目录中，
// 将各仓库最新集成分支合入工作分支并推送远端（按需同时推送集成分支），
// 若发生合并冲突则将冲突文件写入集成结果上报而不视为任务失败。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(d *Daemon) executeIntegrate(...)` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `integrateTaskRepositories` 返回 `([]domain.RunnerIntegrationResult, error)`，
//   在 JS 中成功返回结果数组、失败抛出 `Error`（并在 `err.results` 上保留已产生的部分结果，便于调用方上报事件）。

"use strict";

const path = require("node:path");

const {
  RunnerTaskFailed,
  RunnerTaskSuccess,
  RunnerTaskEvent,
  RunnerIntegrationResult,
} = require("../domain/runner.js");
const { WithSSHKeys } = require("../gitwork/ssh.js");
const { C, RevParse } = require("../gitwork/git.js");
const { EnsureIdentity, MergeLatestIntegration } = require("../gitwork/integrate.js");
const { PushExistingWorkBranch } = require("../gitwork/workbranch.js");
const { Daemon } = require("./daemon.js"); // 待翻译
const { execResult } = require("./exec.js");
const { invocationGitHTTPContext } = require("./git_http.js");

/**
 * 执行分支集成任务：启动任务、逐仓库合入最新集成分支并推送，随后上报系统事件并返回序列化结果。
 * 使用场景：Daemon 接收到 `integrate` 类型 Runner 任务时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @returns {execResult} 执行结果对象（成功时 `result` 为集成结果数组 JSON 字符串）。
 */
Daemon.prototype.executeIntegrate = function executeIntegrate(ctx, task) {
  try {
    this.client.StartTask(ctx, task.ID);
  } catch (err) {
    return new execResult({ status: RunnerTaskFailed, errMsg: `start: ${err.message}` });
  }
  let results = [];
  let runErr = null;
  try {
    results = integrateTaskRepositories(ctx, this.taskWorkspace(task), task.Invocation, task.IntegrationLabel);
  } catch (err) {
    runErr = err;
    results = err.results ?? [];
  }
  const lines = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    let msg = `integrated ${r.Name}: ${r.WorkBranch} ← ${r.IntegrateBranch} @ ${r.Head}`;
    if ((r.Conflicts ?? []).length > 0) {
      msg = `integration conflict ${r.Name}: ${r.WorkBranch} ← ${r.IntegrateBranch}: ${r.Conflicts.join(", ")}`;
    }
    lines.push(new RunnerTaskEvent({ Seq: i + 1, Type: "system", Data: msg, Ts: new Date() }));
  }
  if (lines.length > 0) {
    try {
      this.client.SendEvents(ctx, task.ID, lines);
    } catch {
      // 忽略事件发送错误，与 Go `_ = d.client.SendEvents(...)` 一致。
    }
  }
  if (runErr != null) {
    return new execResult({ status: RunnerTaskFailed, exitCode: 1, errMsg: runErr.message });
  }
  const body = JSON.stringify(results);
  return new execResult({ status: RunnerTaskSuccess, exitCode: 0, result: body });
};

/**
 * 遍历调用配置中同时声明了工作分支与集成分支的仓库，依次执行合入、推送与 HEAD 读取。
 * 使用场景：`Daemon.prototype.executeIntegrate` 内部核心多仓库集成逻辑。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} workspace 本次运行的共享工作区目录路径。
 * @param {Object | null} inv 任务调用配置（`*domain.RunnerInvocation`）。
 * @param {string} label 集成提交说明标签。
 * @returns {RunnerIntegrationResult[]} 各仓库的集成结果数组（遇冲突时提前返回包含冲突项的结果数组）。
 */
function integrateTaskRepositories(ctx, workspace, inv, label) {
  const { safeRunnerRepoDir, repositoryGitContext } = require("./daemon.js"); // 待翻译
  const results = [];
  if (inv == null) {
    return results;
  }
  for (const repo of inv.Repositories ?? []) {
    const work = (repo.WorkBranch ?? "").trim();
    const integrate = (repo.IntegrateBranch ?? "").trim();
    if (work === "" || integrate === "") {
      continue;
    }
    let dir = workspace;
    const rel = safeRunnerRepoDir(repo.Dir);
    if (rel !== "") {
      dir = path.join(workspace, rel);
    }
    const repoCtx = repositoryGitContext(invocationGitHTTPContext(WithSSHKeys(ctx, inv.GitSSHKeys), inv), repo);
    EnsureIdentity(repoCtx, dir);
    const result = new RunnerIntegrationResult({
      RepositoryID: repo.RepositoryID,
      Name: repo.Name,
      WorkBranch: work,
      IntegrateBranch: integrate,
    });
    let conflicts;
    try {
      conflicts = MergeLatestIntegration(repoCtx, dir, work, integrate, label);
    } catch (err) {
      const wrapped = new Error(`${repo.Name}: merge ${integrate} into ${work}: ${err.message}`, { cause: err });
      wrapped.results = results;
      throw wrapped;
    }
    if ((conflicts ?? []).length > 0) {
      result.Conflicts = conflicts;
      return [...results, result];
    }
    if (repo.RequireExistingWorkBranch) {
      try {
        PushExistingWorkBranch(repoCtx, dir, work, "LoopForge: integration");
      } catch (err) {
        const wrapped = new Error(`${repo.Name}: push existing work branch ${work}: ${err.message}`, { cause: err });
        wrapped.results = results;
        throw wrapped;
      }
    } else {
      try {
        C(repoCtx, dir, "push", "origin", work);
      } catch (err) {
        const wrapped = new Error(`${repo.Name}: push work branch ${work}: ${err.message}`, { cause: err });
        wrapped.results = results;
        throw wrapped;
      }
    }
    if (repo.PushIntegrate) {
      try {
        C(repoCtx, dir, "push", "origin", "HEAD:refs/heads/" + integrate);
      } catch (err) {
        const wrapped = new Error(`${repo.Name}: push integration branch ${integrate}: ${err.message}`, { cause: err });
        wrapped.results = results;
        throw wrapped;
      }
      result.PushedIntegrate = true;
    }
    const [head] = RevParse(repoCtx, dir, "HEAD");
    result.Head = head;
    results.push(result);
  }
  return results;
}

module.exports = {
  integrateTaskRepositories,
};
