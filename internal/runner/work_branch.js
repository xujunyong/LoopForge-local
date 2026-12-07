// work_branch.js —— 对应 Go 文件：internal/runner/work_branch.go
//
// 文件作用与职责边界：
// 负责执行控制面下发的工作分支同步任务（拉取或推送），遍历调用配置中标记了
// `SyncWorkBranch` 的仓库并执行工作分支拉取、推送、必要时直推共享目标分支以及事件上报。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(d *Daemon) executeWorkBranchSync(...)` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `([]domain.RunnerWorkBranchHead, error)` 译为成功返回数组、失败 `throw err`（并将已同步的部分 `heads` 挂在 `err.heads` 上以保留事件上报行为）；
// - `exec.js`、`daemon.js`、`git_http.js` 尚未转写，按相对路径引用并标注待翻译。

"use strict";

const path = require("node:path");

const {
  RunnerTaskFailed,
  RunnerTaskSuccess,
  RunnerTaskActionPushWorkBranch,
  RunnerTaskEvent,
  RunnerWorkBranchHead,
} = require("../domain/runner.js");
const { RevParse } = require("../gitwork/git.js");
const { MergeWorkIntoSharedBranch } = require("../gitwork/shared.js");
const { WithSSHKeys } = require("../gitwork/ssh.js");
const {
  HasWork,
  RequireOnWorkBranch,
  PushExistingWorkBranch,
  PullExistingWorkBranch,
  PushWorkBranch,
  PullWorkBranch,
} = require("../gitwork/workbranch.js");
const { Daemon, safeRunnerRepoDir, repositoryGitContext } = require("./daemon.js"); // 待翻译
const { execResult } = require("./exec.js"); // 待翻译
const { invocationGitHTTPContext } = require("./git_http.js"); // 待翻译

/**
 * 在当前机器上该 Run 的共享检出目录中，拉取或推送控制面标记了 `SyncWorkBranch` 的所有仓库工作分支。
 * 这些显式动作用于向后兼容；普通工作流节点在交付前仍将变更保留在本地。
 * 使用场景：Daemon 分发 `pull_work_branch` / `push_work_branch` 任务时执行。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {import("../domain/runner.js").RunnerTask} task 当前工作分支同步任务。
 * @returns {import("./exec.js").execResult} 任务执行结果（含状态、退出码、结果 JSON 或错误信息）。
 */
Daemon.prototype.executeWorkBranchSync = function executeWorkBranchSync(ctx, task) {
  try {
    this.client.StartTask(ctx, task.ID);
  } catch (err) {
    return new execResult({
      status: RunnerTaskFailed,
      errMsg: `start: ${err.message || err}`,
    });
  }
  const push = task.Action === RunnerTaskActionPushWorkBranch;
  let heads = [];
  let syncErr = null;
  try {
    heads = syncTaskWorkBranches(ctx, this.taskWorkspace(task), task.Invocation, push, task.WorkBranchMessage);
  } catch (err) {
    syncErr = err;
    heads = Array.isArray(err.heads) ? err.heads : [];
  }
  const lines = [];
  for (let i = 0; i < heads.length; i++) {
    const head = heads[i];
    let verb = "pulled";
    if (push) {
      verb = "pushed";
    }
    let data = `work branch ${verb} ${head.Name} @ ${head.WorkBranch} → ${head.Head}`;
    if (head.SharedBranch !== "") {
      let shared = "已是最新";
      if (head.SharedHead !== "") {
        shared = head.SharedHead;
      }
      data += `; 直推 ${head.SharedBranch} @ ${shared}`;
    }
    lines.push(new RunnerTaskEvent({ Seq: i + 1, Type: "system", Data: data, Ts: new Date() }));
  }
  if (lines.length > 0) {
    try {
      this.client.SendEvents(ctx, task.ID, lines);
    } catch (_) {
      // 与 Go `_ = d.client.SendEvents(...)` 一致，忽略事件上报错误
    }
  }
  if (syncErr !== null) {
    return new execResult({
      status: RunnerTaskFailed,
      exitCode: 1,
      errMsg: syncErr.message || String(syncErr),
    });
  }
  let body = "";
  try {
    body = JSON.stringify(heads);
  } catch (_) {
    body = "";
  }
  return new execResult({
    status: RunnerTaskSuccess,
    exitCode: 0,
    result: body,
  });
};

/**
 * 遍历调用配置中的仓库列表，对标记了 `SyncWorkBranch` 的仓库执行工作分支拉取或推送，
 * 并在推送且配置了 `SharedPushTarget` 时将工作分支合并直推到共享目标分支。
 * 使用场景：由 `executeWorkBranchSync` 调用以完成多仓库工作分支同步。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} workspace 任务工作区根目录路径。
 * @param {import("../domain/runner.js").RunnerInvocation | null} inv 任务调用配置对象。
 * @param {boolean} push 为 `true` 时推送工作分支，为 `false` 时拉取工作分支。
 * @param {string} message 推送工作分支时使用的提交说明；为空时自动按节点与 Run ID 构造。
 * @returns {import("../domain/runner.js").RunnerWorkBranchHead[]} 已完成同步的仓库分支头信息列表；失败时抛出 `Error`（附带 `err.heads`）。
 */
function syncTaskWorkBranches(ctx, workspace, inv, push, message) {
  const heads = [];
  if (inv === null || inv === undefined) {
    return heads;
  }
  ctx = WithSSHKeys(ctx, inv.GitSSHKeys);
  ctx = invocationGitHTTPContext(ctx, inv);
  if (String(message || "").trim() === "") {
    message = "agentflow: " + inv.NodeID + " (" + inv.RunID + ")";
  }
  for (const repo of inv.Repositories || []) {
    if (!repo.SyncWorkBranch || String(repo.WorkBranch || "").trim() === "") {
      continue;
    }
    let dir = workspace;
    const rel = safeRunnerRepoDir(repo.Dir);
    if (rel !== "") {
      dir = path.join(workspace, rel);
    }
    const repoCtx = repositoryGitContext(ctx, repo);
    // 续接分支即使没有新改动，也必须确保远端存在对应分支
    if (push && !repo.RequireExistingWorkBranch && !HasWork(repoCtx, dir, repo.Ref)) {
      continue;
    }
    if (push) {
      try {
        RequireOnWorkBranch(repoCtx, dir, repo.WorkBranch);
      } catch (err) {
        const wrapped = new Error(`${repo.Name}: ${err.message || err}`, { cause: err });
        wrapped.heads = heads;
        throw wrapped;
      }
    }
    let head = "";
    try {
      if (repo.RequireExistingWorkBranch) {
        if (push) {
          head = PushExistingWorkBranch(repoCtx, dir, repo.WorkBranch, message);
        } else {
          head = PullExistingWorkBranch(repoCtx, dir, repo.WorkBranch);
        }
      } else if (push) {
        head = PushWorkBranch(repoCtx, dir, repo.WorkBranch, message);
      } else {
        head = PullWorkBranch(repoCtx, dir, repo.WorkBranch);
      }
    } catch (err) {
      const wrapped = new Error(`${repo.Name}: ${err.message || err}`, { cause: err });
      wrapped.heads = heads;
      throw wrapped;
    }
    if (head === "" && push) {
      try {
        head = RevParse(repoCtx, dir, "HEAD");
      } catch (_) {
        head = "";
      }
    }
    if (head === "") {
      continue;
    }
    const entry = new RunnerWorkBranchHead({
      RepositoryID: repo.RepositoryID,
      Name: repo.Name,
      WorkBranch: repo.WorkBranch,
      Head: head,
    });
    if (push && String(repo.SharedPushTarget || "").trim() !== "") {
      let merged = "";
      let conflicts = [];
      try {
        [merged, conflicts] = MergeWorkIntoSharedBranch(repoCtx, dir, repo.WorkBranch, repo.SharedPushTarget);
      } catch (mergeErr) {
        const wrapped = new Error(`${repo.Name}: 直推 ${repo.SharedPushTarget}: ${mergeErr.message || mergeErr}`, {
          cause: mergeErr,
        });
        wrapped.heads = heads;
        throw wrapped;
      }
      if (conflicts && conflicts.length > 0) {
        const wrapped = new Error(
          `${repo.Name}: 合并 ${repo.WorkBranch} 进 ${repo.SharedPushTarget} 有冲突，没有推送：${conflicts.join(", ")}`
        );
        wrapped.heads = heads;
        throw wrapped;
      }
      entry.SharedBranch = repo.SharedPushTarget;
      entry.SharedHead = merged;
    }
    heads.push(entry);
  }
  return heads;
}

module.exports = {
  syncTaskWorkBranches,
};
