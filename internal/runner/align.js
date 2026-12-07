// align.js —— 对应 Go 文件：internal/runner/align.go
//
// 文件作用与职责边界：
// 负责在 Runner 侧执行 `align_baseline` 任务：在临时克隆目录中检出集成分支，
// 将默认分支最新提交合入集成分支并推送远端；若发生冲突则中止合并并提取冲突块上报，不视为任务失败。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(d *Daemon) executeAlignBaseline(...)` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `defer os.RemoveAll(dir)` 译为 `try ... finally`；
// - Go 的 `(domain.RunnerAlignResult, error)` 译为成功返回结果对象、失败 `throw Error`。

"use strict";

const fs = require("node:fs");

const { ExtractConflictBlocks } = require("../domain/conflict.js");
const { RunnerTaskFailed, RunnerTaskSuccess, RunnerAlignResult } = require("../domain/runner.js");
const { WithSSHKeys } = require("../gitwork/ssh.js");
const { C, RevParse } = require("../gitwork/git.js");
const { EnsureIdentity, MergeLatestRemoteBranch } = require("../gitwork/integrate.js");
const { Daemon } = require("./daemon.js"); // 待翻译

/**
 * 执行基线对齐任务：启动任务、准备临时工作区、合入默认分支并推送，最后无论成败均清理临时目录。
 * 使用场景：Daemon 分发 `align_baseline` 类型 Runner 任务时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @returns {Object} 执行结果对象（`execResult`）。
 */
Daemon.prototype.executeAlignBaseline = function executeAlignBaseline(ctx, task) {
  const { execResult } = require("./exec.js"); // 待翻译
  try {
    this.client.StartTask(ctx, task.ID);
  } catch (err) {
    return new execResult({ status: RunnerTaskFailed, errMsg: `start: ${err.message}` });
  }
  const dir = this.taskWorkspace(task);
  try {
    let result;
    try {
      result = alignBaseline(ctx, dir, task.Invocation);
    } catch (err) {
      return new execResult({ status: RunnerTaskFailed, exitCode: 1, errMsg: err.message });
    }
    const body = JSON.stringify(result);
    return new execResult({ status: RunnerTaskSuccess, exitCode: 0, result: body });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/**
 * 在指定目录检出仓库集成分支并合入默认分支；无冲突时推送集成分支并返回新 HEAD，有冲突时中止合并并返回冲突块。
 * 使用场景：`Daemon.prototype.executeAlignBaseline` 内部核心执行逻辑。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} dir 临时克隆工作区路径。
 * @param {Object | null} inv 任务调用配置（`*domain.RunnerInvocation`）。
 * @returns {RunnerAlignResult} 对齐结果对象（包含新 `Head` 或冲突文件及冲突块）。
 */
function alignBaseline(ctx, dir, inv) {
  const { invocationGitHTTPContext, repositoryGitContext } = require("./git_http.js"); // 待翻译
  const { checkoutRepository } = require("./repository_checkout.js"); // 待翻译
  if (inv == null || (inv.Repositories ?? []).length !== 1) {
    throw new Error("align_baseline needs exactly one repository");
  }
  const repo = inv.Repositories[0];
  ctx = WithSSHKeys(ctx, inv.GitSSHKeys);
  ctx = invocationGitHTTPContext(ctx, inv);
  const integrate = (repo.IntegrateBranch ?? "").trim();
  const def = (repo.DefaultBranch ?? "").trim();
  if (integrate === "" || def === "") {
    throw new Error("align_baseline needs integrate and default branches");
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const clone = {
    ...repo,
    Ref: integrate,
    WorkBranch: "",
    RequireExistingWorkBranch: false,
  };
  checkoutRepository(ctx, dir, clone);
  const repoCtx = repositoryGitContext(ctx, repo);
  EnsureIdentity(repoCtx, dir);
  let conflicts;
  try {
    conflicts = MergeLatestRemoteBranch(repoCtx, dir, def);
  } catch (err) {
    throw new Error(`merge ${def} into ${integrate}: ${err.message}`, { cause: err });
  }
  if ((conflicts ?? []).length > 0) {
    const blocks = ExtractConflictBlocks(dir, conflicts);
    try {
      C(repoCtx, dir, "merge", "--abort");
    } catch {
      // 忽略 merge --abort 失败，与 Go `_, _ = gitwork.C(...)` 一致。
    }
    return new RunnerAlignResult({ Conflicts: conflicts, Blocks: blocks });
  }
  try {
    C(repoCtx, dir, "push", "origin", "HEAD:refs/heads/" + integrate);
  } catch (err) {
    throw new Error(`push aligned integration branch ${integrate}: ${err.message}`, { cause: err });
  }
  const [head] = RevParse(repoCtx, dir, "HEAD");
  return new RunnerAlignResult({ Head: head });
}

module.exports = {
  alignBaseline,
};
