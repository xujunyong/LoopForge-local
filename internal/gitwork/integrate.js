/**
 * @file internal/gitwork/integrate.js
 * @description 对应 Go 源文件：internal/gitwork/integrate.go
 * 作用与职责边界：负责工作区 Git 提交者身份兜底配置、将远端集成分支或指定分支合并至当前工作分支，
 * 以及自动清理不应进入基线的 SOP 交付物冲突与暂存区残留。
 * 语法差异说明：
 * - Go 的 `context.Context` 译为 `AbortSignal`（可为空）。
 * - Go 的 `(值, error)` 与 `error` 统一改为成功直接返回值（或无返回值）、失败 `throw err`；
 *   Go 中显式忽略错误（`_, _ = C(...)`）或以 `err == nil` 判断结果的调用，在 JS 中通过 `try / catch` 对应表达。
 */

"use strict";

const { C } = require("./git.js"); // 对应 Go 同包 git.go 中的 C
const { IsSOPDeliverableOrControlFile, PatchExcludeBasenames } = require("./exclude.js"); // 对应 Go 同包 exclude.go

/**
 * 在工作区尚未配置 Git 提交者姓名或邮箱时，写入默认的 LoopForge 身份信息。
 * 使用场景：自动提交冲突解决、暂存工作或清理 SOP 交付物前调用，避免因缺少提交者配置而失败。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} workspace - Git 工作区目录路径。
 * @returns {void} 无返回值。
 */
function EnsureIdentity(ctx, workspace) {
  let n = "";
  try {
    n = C(ctx, workspace, "config", "user.name");
  } catch {}
  if (n.trim() === "") {
    try {
      C(ctx, workspace, "config", "user.name", "LoopForge");
    } catch {}
  }
  let m = "";
  try {
    m = C(ctx, workspace, "config", "user.email");
  } catch {}
  if (m.trim() === "") {
    try {
      C(ctx, workspace, "config", "user.email", "loopforge@local");
    } catch {}
  }
}

/**
 * 将工作分支上的未提交改动与进行中的合并先提交，再拉取并合并 `origin/<integrate>`，
 * 同时从结果中移除 SOP 交付物文件。若存在无法自动消除的真实冲突，则保留合并现场并返回冲突文件列表，
 * 供修复代理在同一工作区解决后由下一次调用收尾。
 * 使用场景：工作流集成同步或定时 SOP 任务需要基于最新集成分支推进工作分支时调用。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} w - Git 工作区目录路径。
 * @param {string} work - 目标工作分支名。
 * @param {string} integrate - 远端集成分支名。
 * @param {string} label - 附加到自动提交信息末尾的标签（可为空字符串）。
 * @returns {string[]|null} 仍处于冲突状态的文件路径列表；若无冲突且合并完成则返回 `null`。
 */
function MergeLatestIntegration(ctx, w, work, integrate, label) {
  work = work.trim();
  integrate = integrate.trim();
  let branch = "";
  try {
    branch = C(ctx, w, "branch", "--show-current");
  } catch {}
  if (branch.trim() !== work) {
    C(ctx, w, "checkout", work);
  }
  const c = ResolveExcludedMergeConflicts(ctx, w);
  if (c.length > 0) {
    return c;
  }
  let hasMergeHead = false;
  try {
    C(ctx, w, "rev-parse", "--verify", "MERGE_HEAD");
    hasMergeHead = true;
  } catch {}
  if (hasMergeHead) {
    try {
      C(ctx, w, "add", "-A");
    } catch {}
    DropSOPDeliverablesFromIndex(ctx, w);
    CommitStaged(ctx, w, labelled("LoopForge: resolve integration conflicts", label));
  }
  let s = "";
  try {
    s = C(ctx, w, "status", "--porcelain");
  } catch {}
  if (s.trim() !== "") {
    try {
      C(ctx, w, "add", "-A");
    } catch {}
    DropSOPDeliverablesFromIndex(ctx, w);
    CommitStaged(ctx, w, labelled("LoopForge: save scheduled SOP work", label));
  }
  const ref = "+refs/heads/" + integrate + ":refs/remotes/origin/" + integrate;
  C(ctx, w, "fetch", "origin", ref);
  const mergeMsg = labelled("LoopForge: merge latest " + integrate, label);
  let mergeFailed = false;
  try {
    C(ctx, w, "merge", "--no-edit", "-m", mergeMsg, "origin/" + integrate);
  } catch {
    mergeFailed = true;
  }
  if (mergeFailed) {
    const conflicts = FinishMergeAfterExcludedConflicts(ctx, w, mergeMsg);
    if (conflicts && conflicts.length > 0) {
      return conflicts;
    }
    let stillMerging = false;
    try {
      C(ctx, w, "rev-parse", "--verify", "MERGE_HEAD");
      stillMerging = true;
    } catch {}
    if (stillMerging) {
      return UnmergedFiles(ctx, w);
    }
    const leftover = UnmergedFiles(ctx, w);
    if (leftover.length > 0) {
      return leftover;
    }
    // 仅存在 SOP 报告类冲突：合并已由 FinishMergeAfterExcludedConflicts 自动完成。
  }
  DropSOPDeliverablesFromIndex(ctx, w);
  CommitStaged(ctx, w, labelled("LoopForge: drop SOP deliverables", label));
  return null;
}

/**
 * 为提交信息附加可选的括号标签。
 * 使用场景：在 `MergeLatestIntegration` 构造自动提交信息时调用。
 *
 * @param {string} msg - 基础提交信息。
 * @param {string} label - 可选标签文本；为空时原样返回 `msg`。
 * @returns {string} 拼接标签后的提交信息。
 */
function labelled(msg, label) {
  if (label !== "") {
    return msg + " (" + label + ")";
  }
  return msg;
}

/**
 * 拉取 `origin/<branch>` 并合并到当前 `HEAD`，不会修改默认分支本身。
 * 使用场景：调用方需要将默认分支最新提交合入集成基线或工作分支时使用。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} w - Git 工作区目录路径。
 * @param {string} branch - 要合入的远端分支名；为空白字符串时直接返回 `null`。
 * @returns {string[]|null} 仍未解决的冲突文件路径列表；合并成功或分支名为空时返回 `null`。
 */
function MergeLatestRemoteBranch(ctx, w, branch) {
  branch = branch.trim();
  if (branch === "") {
    return null;
  }
  const ref = "+refs/heads/" + branch + ":refs/remotes/origin/" + branch;
  C(ctx, w, "fetch", "origin", ref);
  const mergeMsg = "LoopForge: merge latest " + branch;
  let mergeFailed = false;
  try {
    C(ctx, w, "merge", "--no-edit", "-m", mergeMsg, "origin/" + branch);
  } catch {
    mergeFailed = true;
  }
  if (mergeFailed) {
    const conflicts = FinishMergeAfterExcludedConflicts(ctx, w, mergeMsg);
    if (conflicts && conflicts.length > 0) {
      return conflicts;
    }
    const leftover = UnmergedFiles(ctx, w);
    if (leftover.length > 0) {
      return leftover;
    }
    let stillMerging = false;
    try {
      C(ctx, w, "rev-parse", "--verify", "MERGE_HEAD");
      stillMerging = true;
    } catch {}
    if (stillMerging) {
      return UnmergedFiles(ctx, w);
    }
    // 仅 SOP 报告类冲突且已被自动解决。
  }
  return null;
}

/**
 * 自动删除未合并列表中的 SOP 交付物或控制文件，返回清理后剩余的真实冲突路径。
 * 使用场景：合并发生冲突后，先过滤掉不应进入基线的报告类文件再判断是否需要人工或代理介入。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} w - Git 工作区目录路径。
 * @returns {string[]} 清理后仍处于冲突状态的文件路径列表。
 */
function ResolveExcludedMergeConflicts(ctx, w) {
  for (const filePath of UnmergedFiles(ctx, w)) {
    if (IsSOPDeliverableOrControlFile(filePath)) {
      try {
        C(ctx, w, "rm", "-f", "--", filePath);
      } catch {}
    }
  }
  return UnmergedFiles(ctx, w);
}

/**
 * 尝试在清除 SOP 交付物冲突后完成进行中的合并提交；若仍有真实冲突则返回冲突路径列表。
 * 使用场景：`git merge` 失败后调用，用于区分纯 SOP 报告冲突与需要修复的真实代码冲突。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} w - Git 工作区目录路径。
 * @param {string} msg - 完成合并时使用的提交信息。
 * @returns {string[]|null} 剩余真实冲突文件路径列表；若已完成合并或当前无进行中合并则返回 `null`。
 */
function FinishMergeAfterExcludedConflicts(ctx, w, msg) {
  const remaining = ResolveExcludedMergeConflicts(ctx, w);
  if (remaining.length > 0) {
    return remaining;
  }
  try {
    C(ctx, w, "rev-parse", "--verify", "MERGE_HEAD");
  } catch {
    return null;
  }
  DropSOPDeliverablesFromIndex(ctx, w);
  CommitStaged(ctx, w, msg);
  return null;
}

/**
 * 列出当前工作区中 Git 仍标记为未合并（冲突）的文件路径。
 * 使用场景：合并后检测冲突状态，以及为修复代理或调用方汇总冲突清单。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} w - Git 工作区目录路径。
 * @returns {string[]} 冲突文件路径数组（无冲突时为空数组）。
 */
function UnmergedFiles(ctx, w) {
  let out = "";
  try {
    out = C(ctx, w, "diff", "--name-only", "--diff-filter=U");
  } catch {}
  const files = [];
  for (let x of out.split("\n")) {
    x = x.trim();
    if (x !== "") {
      files.push(x);
    }
  }
  return files;
}

/**
 * 将 `PatchExcludeBasenames` 中的 SOP 报告文件名从 Git 暂存区移除，防止其进入基线提交。
 * 使用场景：在自动提交暂存改动或合并结果前调用。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} w - Git 工作区目录路径。
 * @returns {void} 无返回值。
 */
function DropSOPDeliverablesFromIndex(ctx, w) {
  const names = Object.keys(PatchExcludeBasenames).sort();
  for (const name of names) {
    try {
      C(ctx, w, "rm", "-f", "--cached", "--ignore-unmatch", "--", name);
    } catch {}
  }
}

/**
 * 当暂存区相对 `HEAD` 存在改动时执行提交；若暂存区无改动则直接返回。
 * 使用场景：集成合并、保存工作进度或移除 SOP 交付物后的条件提交。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} w - Git 工作区目录路径。
 * @param {string} msg - 提交信息。
 * @returns {void} 无返回值；提交失败时抛出异常。
 */
function CommitStaged(ctx, w, msg) {
  try {
    C(ctx, w, "diff", "--cached", "--quiet");
    return;
  } catch {}
  C(ctx, w, "commit", "-m", msg, "--quiet");
}

module.exports = {
  EnsureIdentity,
  MergeLatestIntegration,
  MergeLatestRemoteBranch,
  ResolveExcludedMergeConflicts,
  FinishMergeAfterExcludedConflicts,
  UnmergedFiles,
  DropSOPDeliverablesFromIndex,
  CommitStaged,
};
