// workbranch.js —— 对应 Go 文件：internal/gitwork/workbranch.go
//
// 文件作用与职责边界：
// 负责工作分支（work branch）的提交与推送（含严格已有分支的 fast-forward 与 force-with-lease 保护）、
// 远端工作分支拉取与自动变基、工作区差异检测、当前分支强校验以及排除敏感/控制路径后的改动暂存。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(string, error)` / `error` 译为成功返回值（或 `undefined`）、失败 `throw Error`；
// - Go 的 `select` 重试退避在 `pushWorkBranch` 中使用 `Atomics.wait` 或同步退避/信号检查保持同步直译；
// - `exec.Command("git", ...)` 译为 `child_process.spawnSync("git", ...)`。

"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { ExcludePathspecs, StageUntracked } = require("./exclude.js");
const { C, RevParse } = require("./git.js");

/**
 * 将工作区改动提交并推送至远端工作分支，使远端成为持久状态。
 * 若无新改动或当前未处于目标工作分支则返回 `""`。调用方须确保目标分支允许接收中间提交。
 * 使用场景：工作流节点完成或阶段同步时持久化工作分支。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} workspace 工作区目录路径。
 * @param {string} branch 目标工作分支名。
 * @param {string} message 自动提交信息。
 * @returns {string} 成功推送的提交 SHA；无可推改动或不在目标分支时返回 `""`。
 */
function PushWorkBranch(ctx, workspace, branch, message) {
  return pushWorkBranch(ctx, workspace, branch, message, false);
}

/**
 * 仅在远端已有分支存在且满足 fast-forward 关系时推进该分支，并通过 `--force-with-lease` 防止远端变动或被删后误重建/覆盖他人历史。
 * 使用场景：用户指定继续已有远端工作分支时的严格推送。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 工作区目录路径。
 * @param {string} branch 已有远端工作分支名。
 * @param {string} message 提交信息。
 * @returns {string} 成功推送的提交 SHA；无可推改动时返回 `""`。
 */
function PushExistingWorkBranch(ctx, workspace, branch, message) {
  return pushWorkBranch(ctx, workspace, branch, message, true);
}

/**
 * 执行工作分支提交与推送的核心逻辑，支持普通模式与严格已有分支模式（`requireExisting`）。
 * 使用场景：`PushWorkBranch` 与 `PushExistingWorkBranch` 的统一内部实现。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 工作区目录路径。
 * @param {string} branch 目标工作分支名。
 * @param {string} message 提交信息。
 * @param {boolean} requireExisting 是否要求远端分支必须已存在且仅允许 fast-forward。
 * @returns {string} 推送后的 HEAD SHA 或 `""`。
 */
function pushWorkBranch(ctx, workspace, branch, message, requireExisting) {
  branch = (branch ?? "").trim();
  if (!onWorkBranch(ctx, workspace, branch)) {
    // 存在进行中的 merge/rebase 时留给修复节点处理；严格模式下仍校验远端状态。
    verifyOffWorkBranch(ctx, workspace, branch, requireExisting);
    return "";
  }
  let expectedRemote = "";
  if (requireExisting) {
    expectedRemote = fetchExistingWorkBranch(ctx, workspace, branch);
  }
  StageChanges(workspace);
  const diffCached = spawnSync("git", ["-C", workspace, "diff", "--cached", "--quiet"]);
  if (diffCached.status !== 0) {
    const args = withFallbackIdentity(ctx, workspace, ["commit", "--no-verify", "-q", "-m", message]);
    try {
      C(ctx, workspace, ...args);
    } catch (err) {
      throw new Error(`commit work branch: ${err.message}`, { cause: err });
    }
  }
  const [head, ok] = RevParse(ctx, workspace, "HEAD");
  if (!ok) {
    throw new Error("resolve HEAD");
  }
  const trackingRef = "refs/remotes/origin/" + branch;
  const [remote, remoteOK] = RevParse(ctx, workspace, trackingRef);
  if (remoteOK && remote === head) {
    return "";
  }
  let pushArgs = ["push", "origin", "HEAD:refs/heads/" + branch];
  if (requireExisting) {
    try {
      C(ctx, workspace, "merge-base", "--is-ancestor", expectedRemote, head);
    } catch {
      throw new Error(`远程工作分支 ${branch} 有本机没有的提交，拒绝覆盖`);
    }
    // 上方祖先校验确保仅 fast-forward；精确 lease 额外拒绝远端已删除或移动的分支头。
    pushArgs = [
      "push",
      "--force-with-lease=refs/heads/" + branch + ":" + expectedRemote,
      "origin",
      "HEAD:refs/heads/" + branch,
    ];
  }
  let pushErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      if (ctx && ctx.aborted) {
        throw ctx.reason ?? new Error("context canceled");
      }
      const waitMs = attempt * 2 * 1000;
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, waitMs);
      if (ctx && ctx.aborted) {
        throw ctx.reason ?? new Error("context canceled");
      }
    }
    try {
      C(ctx, workspace, ...pushArgs);
      pushErr = null;
      break;
    } catch (err) {
      pushErr = err;
    }
    const lowerMsg = String(pushErr.message ?? pushErr).toLowerCase();
    if (
      IsNonFastForward(pushErr) ||
      (requireExisting && (lowerMsg.includes("stale info") || lowerMsg.includes("remote rejected")))
    ) {
      if (requireExisting) {
        throw new Error(`远程工作分支 ${branch} 已变化或被删除，拒绝覆盖: ${pushErr.message}`, { cause: pushErr });
      }
      throw new Error(
        `远程工作分支 ${branch} 有本机没有的提交，拒绝覆盖（请检查是否有人手动推送过该分支）: ${pushErr.message}`,
        { cause: pushErr }
      );
    }
  }
  if (pushErr != null) {
    throw new Error(`push work branch ${branch}: ${pushErr.message}`, { cause: pushErr });
  }
  try {
    C(ctx, workspace, "update-ref", trackingRef, head);
  } catch {
    // 忽略 trackingRef 本地更新失败，与 Go `_, _ = C(...)` 一致。
  }
  return head;
}

/**
 * 判断工作区相对基线分支是否存在有效改动（排除路径外的未提交变更，或基线不包含的新提交）。
 * 基线无法解析时保守返回 `true`，避免调用方误丢无法比对的改动。
 * 使用场景：工作区交付与清理前判断是否存在未交付成果。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 工作区目录路径。
 * @param {string} base 基线分支名。
 * @returns {boolean} 是否存在相对基线的改动。
 */
function HasWork(ctx, workspace, base) {
  const args = ["status", "--porcelain", "--", ".", ...ExcludePathspecs];
  try {
    const out = C(ctx, workspace, ...args);
    if (out.trim() !== "") {
      return true;
    }
  } catch {
    return true;
  }
  base = (base ?? "").trim();
  if (base === "") {
    return true;
  }
  for (const ref of ["refs/remotes/origin/" + base, base]) {
    const [, ok] = RevParse(ctx, workspace, ref);
    if (ok) {
      try {
        const out = C(ctx, workspace, "rev-list", "--count", ref + "..HEAD");
        return out.trim() !== "0";
      } catch {
        return true;
      }
    }
  }
  return true;
}

/**
 * 将复用的工作区同步到远端工作分支最新提交；若本地有未推提交则尝试自动变基到远端。
 * 使用场景：跨运行复用同一工作区（如子 SOP 推送后）同步远端进展。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 工作区目录路径。
 * @param {string} branch 目标工作分支名。
 * @returns {string} 移动后的新 HEAD SHA；无移动时返回 `""`。
 */
function PullWorkBranch(ctx, workspace, branch) {
  return pullWorkBranch(ctx, workspace, branch, false);
}

/**
 * 刷新显式指定的已有远端分支；若远端分支缺失或被删则报错而非静默跳过。
 * 使用场景：继续已有远端工作分支前的严格拉取校验。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 工作区目录路径。
 * @param {string} branch 已有远端工作分支名。
 * @returns {string} 移动后的新 HEAD SHA；无移动时返回 `""`。
 */
function PullExistingWorkBranch(ctx, workspace, branch) {
  return pullWorkBranch(ctx, workspace, branch, true);
}

/**
 * 执行工作分支拉取、fast-forward 合并或自动变基的核心逻辑。
 * 使用场景：`PullWorkBranch` 与 `PullExistingWorkBranch` 的统一内部实现。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 工作区目录路径。
 * @param {string} branch 目标工作分支名。
 * @param {boolean} requireExisting 是否要求远端分支必须已存在。
 * @returns {string} 移动后的新 HEAD SHA 或 `""`。
 */
function pullWorkBranch(ctx, workspace, branch, requireExisting) {
  branch = (branch ?? "").trim();
  if (!onWorkBranch(ctx, workspace, branch)) {
    verifyOffWorkBranch(ctx, workspace, branch, requireExisting);
    return "";
  }
  const trackingRef = "refs/remotes/origin/" + branch;
  try {
    fetchExistingWorkBranch(ctx, workspace, branch);
  } catch (err) {
    if (!requireExisting && String(err.message ?? err).toLowerCase().includes("couldn't find remote ref")) {
      return "";
    }
    throw err;
  }
  let [head, ok] = RevParse(ctx, workspace, "HEAD");
  if (!ok) {
    throw new Error("resolve HEAD");
  }
  const [remote, remoteOK] = RevParse(ctx, workspace, trackingRef);
  if (!remoteOK || remote === head) {
    return "";
  }
  if (spawnSync("git", ["-C", workspace, "merge-base", "--is-ancestor", remote, head]).status === 0) {
    return "";
  }
  if (spawnSync("git", ["-C", workspace, "merge-base", "--is-ancestor", head, remote]).status === 0) {
    try {
      C(ctx, workspace, "merge", "--ff-only", "-q", trackingRef);
    } catch (err) {
      throw new Error(`fast-forward work branch ${branch}: ${err.message}`, { cause: err });
    }
    return remote;
  }
  const args = withFallbackIdentity(ctx, workspace, ["rebase", "-q", "--autostash", trackingRef]);
  try {
    C(ctx, workspace, ...args);
  } catch (err) {
    try {
      C(ctx, workspace, "rebase", "--abort");
    } catch {
      // 忽略 abort 失败。
    }
    throw new Error(
      `远程工作分支 ${branch} 与本机工作区已分叉且无法自动变基，拒绝覆盖（请检查是否有人手动推送过该分支）: ${err.message}`,
      { cause: err }
    );
  }
  [head, ok] = RevParse(ctx, workspace, "HEAD");
  if (!ok) {
    throw new Error("resolve HEAD");
  }
  return head;
}

/**
 * 处理工作区未处于目标工作分支（或处于 merge/rebase 中）时的分支状态核验：
 * 普通模式直接跳过，严格模式仍要求远端分支存在且当前已检出该分支。
 * 使用场景：`pushWorkBranch` 与 `pullWorkBranch` 的偏离分支兜底校验。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 工作区目录路径。
 * @param {string} branch 目标工作分支名。
 * @param {boolean} requireExisting 是否为严格已有分支模式。
 * @returns {void} 无返回值。
 */
function verifyOffWorkBranch(ctx, workspace, branch, requireExisting) {
  if (!requireExisting) {
    return;
  }
  fetchExistingWorkBranch(ctx, workspace, branch);
  let current = "";
  try {
    current = C(ctx, workspace, "branch", "--show-current");
  } catch {
    current = "";
  }
  if (current.trim() !== branch) {
    throw new Error(`工作区未检出已有工作分支 ${branch}`);
  }
}

/**
 * 当工作区未配置 `user.email` 时，在 Git 参数前追加默认的 LoopForge 提交身份，避免自动提交或变基失败。
 * 使用场景：执行工作分支自动 commit 或 rebase 前拼装命令参数。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 工作区目录路径。
 * @param {string[]} args 原始 Git 子命令参数数组。
 * @returns {string[]} 带兜底作者配置（或原样）的参数数组。
 */
function withFallbackIdentity(ctx, workspace, args) {
  let email = "";
  try {
    email = C(ctx, workspace, "config", "user.email");
  } catch {
    email = "";
  }
  if (email.trim() === "") {
    return ["-c", "user.name=LoopForge", "-c", "user.email=loopforge@local", ...args];
  }
  return args;
}

/**
 * 仅拉取远端 `refs/heads/<branch>`（不拉取同名 tag）并解析其最新提交 SHA，校验远端分支确实存在。
 * 使用场景：严格推送/拉取已有工作分支前刷新远端引用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 工作区目录路径。
 * @param {string} branch 目标分支名。
 * @returns {string} 远端分支最新提交 SHA。
 */
function fetchExistingWorkBranch(ctx, workspace, branch) {
  branch = (branch ?? "").trim();
  if (branch === "") {
    throw new Error("继续已有分支时必须指定工作分支");
  }
  const trackingRef = "refs/remotes/origin/" + branch;
  try {
    C(ctx, workspace, "fetch", "--no-tags", "origin", "+refs/heads/" + branch + ":" + trackingRef);
  } catch (err) {
    throw new Error(`无法读取已有远端分支 ${branch}，请确认分支存在且有访问权限: ${err.message}`, { cause: err });
  }
  const [sha, ok] = RevParse(ctx, workspace, trackingRef);
  if (!ok) {
    throw new Error(`找不到已有远端分支 ${branch}`);
  }
  return sha;
}

/**
 * 判断工作区是否干净地检出在目标 `branch` 上且存在 `origin` 远端（无进行中的 merge/rebase/cherry-pick）。
 * 使用场景：`pushWorkBranch` 与 `pullWorkBranch` 判断是否可执行自动同步。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 工作区目录路径。
 * @param {string} branch 目标工作分支名。
 * @returns {boolean} 是否处于干净的目标工作分支状态。
 */
function onWorkBranch(ctx, workspace, branch) {
  branch = (branch ?? "").trim();
  if (branch === "") {
    return false;
  }
  if (!fs.existsSync(path.join(workspace, ".git"))) {
    return false;
  }
  for (const marker of ["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD"]) {
    if (fs.existsSync(path.join(workspace, ".git", marker))) {
      return false;
    }
  }
  let current = "";
  try {
    current = C(ctx, workspace, "branch", "--show-current");
  } catch {
    current = "";
  }
  if (current.trim() !== branch) {
    return false;
  }
  try {
    C(ctx, workspace, "remote", "get-url", "origin");
    return true;
  } catch {
    return false;
  }
}

/**
 * 强校验工作区必须正处于目标 `branch` 且没有未完成的 merge/rebase/cherry-pick；否则抛出明确错误。
 * 使用场景：MR 交付等不得静默跳过提交的场景在推送前先行校验。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 工作区目录路径。
 * @param {string} branch 期望检出的工作分支名。
 * @returns {void} 无返回值。
 */
function RequireOnWorkBranch(ctx, workspace, branch) {
  branch = (branch ?? "").trim();
  const markers = {
    MERGE_HEAD: "merge",
    REBASE_HEAD: "rebase",
    CHERRY_PICK_HEAD: "cherry-pick",
  };
  for (const [marker, operation] of Object.entries(markers)) {
    if (fs.existsSync(path.join(workspace, ".git", marker))) {
      throw new Error(`有未完成的 ${operation}，先解决冲突并完成（或 abort）后再提交`);
    }
  }
  for (const dir of ["rebase-merge", "rebase-apply"]) {
    if (fs.existsSync(path.join(workspace, ".git", dir))) {
      throw new Error("有未完成的 rebase，先完成或 git rebase --abort 后再提交");
    }
  }
  let current;
  try {
    current = C(ctx, workspace, "branch", "--show-current");
  } catch (err) {
    throw new Error(`无法确认当前分支：${err.message}`, { cause: err });
  }
  current = current.trim();
  if (current !== branch) {
    if (current === "") {
      current = "detached HEAD";
    }
    throw new Error(
      `当前检出的是 ${current}，不是工作区记录的工作分支 ${branch}，改动没有提交也没有推送；切回 ${branch}（git checkout ${branch}）后再提交，或新开一个工作区使用别的分支`
    );
  }
}

/**
 * 暂存工作区中的已跟踪改动与未跟踪源码文件，同时排除敏感凭证、控制文件、SOP 交付物及依赖缓存目录。
 * 使用场景：工作分支自动提交前调用。
 *
 * @param {string} workspace 工作区目录路径。
 * @returns {void} 无返回值。
 */
function StageChanges(workspace) {
  StageUntracked(workspace);
  // Git 2.55 在 add -u 的 pathspec 不命中任何索引条目时会报错，因此先列出已跟踪文件判断是否为空。
  const trackedArgs = ["-C", workspace, "ls-files", "--cached", "-z", "--", ".", ...ExcludePathspecs];
  const trackedRes = spawnSync("git", trackedArgs);
  const tracked = Buffer.concat([trackedRes.stdout ?? Buffer.alloc(0), trackedRes.stderr ?? Buffer.alloc(0)]);
  if (trackedRes.error || trackedRes.status !== 0) {
    const err = trackedRes.error ?? new Error(`exit status ${trackedRes.status}`);
    throw new Error(`list work branch tracked files: ${err.message}: ${tracked.toString("utf8").trim()}`, {
      cause: err,
    });
  }
  if (tracked.length === 0) {
    return;
  }
  const args = ["-C", workspace, "add", "-u", "--", ".", ...ExcludePathspecs];
  const addRes = spawnSync("git", args);
  if (addRes.error || addRes.status !== 0) {
    const out = Buffer.concat([addRes.stdout ?? Buffer.alloc(0), addRes.stderr ?? Buffer.alloc(0)]);
    const err = addRes.error ?? new Error(`exit status ${addRes.status}`);
    throw new Error(`stage work branch changes: ${err.message}: ${out.toString("utf8").trim()}`, { cause: err });
  }
}

/**
 * 判断推送失败错误是否属于远端前进导致的 non-fast-forward 拒绝。
 * 使用场景：推送重试循环中识别不可通过重试解决的远端冲突错误。
 *
 * @param {Error} err Git 推送返回的错误对象。
 * @returns {boolean} 是否为 non-fast-forward 拒绝错误。
 */
function IsNonFastForward(err) {
  const msg = String(err?.message ?? err ?? "").toLowerCase();
  return msg.includes("non-fast-forward") || msg.includes("fetch first") || msg.includes("[rejected]");
}

module.exports = {
  PushWorkBranch,
  PushExistingWorkBranch,
  HasWork,
  PullWorkBranch,
  PullExistingWorkBranch,
  RequireOnWorkBranch,
  StageChanges,
  IsNonFastForward,
};
