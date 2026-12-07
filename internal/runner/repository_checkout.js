// repository_checkout.js —— 对应 Go 文件：internal/runner/repository_checkout.go
//
// 文件作用与职责边界：
// 负责在工作区准备阶段执行仓库检出、残缺克隆目录的安全清理、
// 干净基线检出的可刷新性校验，以及保留工作区根目录 inode 的原子化内容替换（支持失败回滚）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(bool, error)`（如 `repositoryCanRefresh`）译为成功返回布尔值、失败 `throw Error`；
// - Go 的 `os.OpenRoot(workspace)` 边界安全文件操作在 JS 中基于 `path.join(workspace, ...)` 与 `fs` 同步 API 对应；
// - Go 的 `errors.Join` 译为 `AggregateError` 或组合消息的 `Error`；
// - Go 的 `defer os.RemoveAll(replacement)` 译为 `try ... finally`。

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { C, RevParse } = require("../gitwork/git.js");
const { RestoreLegacyProjectAgentConfig } = require("../runtime/git_isolation.js");

/**
 * 在工作区准备阶段检出或刷新指定仓库：首次克隆、清理被中断的残缺克隆、切换已有/新建工作分支或按需刷新干净基线。
 * 使用场景：Runner 执行工作区准备（workspace preparation）时为每个仓库调用。
 *
 * @param {AbortSignal | Object | null} ctx 上下文对象（含取消信号与 Git 凭据）。
 * @param {string} workspace 仓库检出目录路径。
 * @param {Object} repository 仓库配置对象（`*domain.RunnerRepository`）。
 * @param {boolean} refresh 当工作区已存在且非指定分支模式时，是否尝试在基线干净的情况下刷新为最新检出。
 * @returns {void} 无返回值；参数冲突或 Git/文件系统失败时抛出异常。
 */
function checkoutRepositoryForPreparation(ctx, workspace, repository, refresh) {
  const {
    cloneRepository,
    checkoutExistingRepositoryBranch,
    checkoutCreatedRepositoryBranch,
  } = require("./daemon.js"); // 待翻译
  if (repository.RequireExistingWorkBranch && (repository.WorkBranch ?? "").trim() === "") {
    throw new Error("继续已有分支时必须指定工作分支");
  }
  if (repository.CreateNewWorkBranch && repository.RequireExistingWorkBranch) {
    throw new Error("工作分支不能既继续已有分支又新建");
  }
  let info;
  try {
    info = fs.lstatSync(path.join(workspace, ".git"));
  } catch (err) {
    if (err.code === "ENOENT") {
      return cloneRepository(ctx, workspace, repository);
    }
    throw err;
  }
  if (!info.isDirectory()) {
    throw new Error("repository .git is not a real directory");
  }
  RestoreLegacyProjectAgentConfig(ctx, workspace);
  const [, ok] = RevParse(ctx, workspace, "HEAD");
  if (!ok) {
    // 被中途杀死的克隆会在尚无引用与检出文件前留下空 .git 目录；严禁删除包含索引、引用或源码的受损工作区。
    removeIncompleteClone(ctx, workspace);
    return cloneRepository(ctx, workspace, repository);
  }
  if (repository.RequireExistingWorkBranch) {
    return checkoutExistingRepositoryBranch(ctx, workspace, repository);
  }
  if (repository.CreateNewWorkBranch) {
    // 分支名在创建检出时已校验，复用时只需切回本地分支（远端副本为此前推送结果）。
    return checkoutCreatedRepositoryBranch(ctx, workspace, repository);
  }
  if (refresh) {
    return refreshCleanRepository(ctx, workspace, repository);
  }
}

/**
 * 安全校验并删除被中断克隆遗留的空 `.git` 目录；若目录中存在其他文件、索引、基线标记或任何 Git 引用则拒绝删除。
 * 使用场景：`checkoutRepositoryForPreparation` 发现 `.git` 存在但无有效 `HEAD` 时调用。
 *
 * @param {AbortSignal | Object | null} ctx 上下文对象。
 * @param {string} workspace 仓库检出目录路径。
 * @returns {void} 无返回值；发现不可安全丢弃的状态时抛出异常。
 */
function removeIncompleteClone(ctx, workspace) {
  const entries = fs.readdirSync(workspace, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name !== ".git") {
      throw new Error(`repository checkout is incomplete but contains files; preserving workspace ${workspace}`);
    }
  }
  for (const name of ["index", "agentflow-baseline"]) {
    let exists = true;
    try {
      fs.lstatSync(path.join(workspace, ".git", name));
    } catch (err) {
      if (err.code === "ENOENT") {
        exists = false;
      } else {
        exists = true;
      }
    }
    if (exists) {
      throw new Error(`repository checkout is incomplete but has ${name}; preserving workspace ${workspace}`);
    }
  }
  let refs = "";
  try {
    refs = C(ctx, workspace, "for-each-ref", "--format=%(objectname)");
  } catch {
    throw new Error(`repository checkout is incomplete but refs cannot be safely discarded; preserving workspace ${workspace}`);
  }
  if (refs.trim() !== "") {
    throw new Error(`repository checkout is incomplete but refs cannot be safely discarded; preserving workspace ${workspace}`);
  }
  fs.rmSync(path.join(workspace, ".git"), { recursive: true, force: true });
}

/**
 * 判断现有仓库检出是否仍处于原始基线且无任何未跟踪文件、被忽略文件、stash 或额外本地提交，从而允许安全替换刷新。
 * 使用场景：`refreshCleanRepository` 在克隆替换前后两次确认工作区未发生用户或任务改动。
 *
 * @param {AbortSignal | Object | null} ctx 上下文对象。
 * @param {string} workspace 仓库检出目录路径。
 * @param {Object} repository 仓库配置对象（`*domain.RunnerRepository`）。
 * @returns {boolean} 是否可以安全刷新替换当前检出。
 */
function repositoryCanRefresh(ctx, workspace, repository) {
  const status = C(ctx, workspace, "status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching");
  if (status !== "") {
    return false;
  }
  const [head, ok] = RevParse(ctx, workspace, "HEAD");
  if (!ok) {
    throw new Error("resolve repository HEAD before refreshing");
  }
  let baseline = "";
  const baselinePath = path.join(workspace, ".git", "agentflow-baseline");
  let baselineInfo = null;
  let baselineNotExist = false;
  try {
    baselineInfo = fs.lstatSync(baselinePath);
  } catch (err) {
    if (err.code === "ENOENT") {
      baselineNotExist = true;
    } else {
      throw err;
    }
  }
  if (!baselineNotExist) {
    if (!baselineInfo.isFile()) {
      throw new Error("repository baseline is not a regular file");
    }
    const raw = fs.readFileSync(baselinePath, "utf8");
    baseline = raw.trim();
  } else {
    const ref = (repository.Ref ?? "").trim();
    if (ref !== "") {
      const [resolved] = RevParse(ctx, workspace, "refs/remotes/origin/" + ref);
      baseline = resolved;
    }
  }
  if (baseline === "" || head !== baseline) {
    return false;
  }
  const refs = C(ctx, workspace, "for-each-ref", "--format=%(objectname)", "refs/stash");
  if (refs !== "") {
    return false;
  }
  const commits = C(ctx, workspace, "rev-list", "--max-count=1", "--branches", "--not", baseline);
  return commits === "";
}

/**
 * 在确认现有检出仍干净处于原始基线时，先克隆到同级临时目录，再二次校验后就地替换工作区内容。
 * 使用场景：`checkoutRepositoryForPreparation` 开启 `refresh` 且复用旧工作区时调用。
 *
 * @param {AbortSignal | Object | null} ctx 上下文对象。
 * @param {string} workspace 仓库检出目录路径。
 * @param {Object} repository 仓库配置对象（`*domain.RunnerRepository`）。
 * @returns {void} 无返回值；校验、克隆或替换失败时抛出异常。
 */
function refreshCleanRepository(ctx, workspace, repository) {
  const { cloneRepository } = require("./daemon.js"); // 待翻译
  const clean = repositoryCanRefresh(ctx, workspace, repository);
  if (!clean) {
    return;
  }
  const replacement = fs.mkdtempSync(path.join(path.dirname(workspace), ".agentflow-checkout-"));
  try {
    cloneRepository(ctx, replacement, repository);
    const stillClean = repositoryCanRefresh(ctx, workspace, repository);
    if (!stillClean) {
      return;
    }
    replaceCheckoutContents(workspace, replacement);
  } finally {
    fs.rmSync(replacement, { recursive: true, force: true });
  }
}

/**
 * 保留工作区根目录本身（避免破坏已挂载的 Docker bind mount inode），通过同级备份目录将新克隆内容原子化移入并支持失败回滚。
 * 使用场景：`refreshCleanRepository` 完成新克隆后替换原有工作区内的全部条目。
 *
 * @param {string} workspace 原工作区目录路径。
 * @param {string} replacement 存放新克隆内容的临时目录路径。
 * @returns {void} 无返回值；移动或回滚失败时抛出包含备份路径提示的异常。
 */
function replaceCheckoutContents(workspace, replacement) {
  const backup = fs.mkdtempSync(path.join(path.dirname(workspace), ".agentflow-checkout-backup-"));
  const move = (from, to) => {
    const entries = fs.readdirSync(from, { withFileTypes: true });
    for (const entry of entries) {
      fs.renameSync(path.join(from, entry.name), path.join(to, entry.name));
    }
  };
  try {
    move(workspace, backup);
  } catch (err) {
    try {
      move(backup, workspace);
    } catch (rollback) {
      throw new Error(
        `checkout refresh failed; original files retained at ${backup}: ${err.message}; ${rollback.message}`,
        { cause: new AggregateError([err, rollback]) }
      );
    }
    try {
      fs.rmdirSync(backup);
    } catch {
      // 忽略清理空备份目录错误，与 Go `_ = os.Remove(backup)` 一致。
    }
    throw err;
  }
  try {
    move(replacement, workspace);
  } catch (err) {
    const rollbackErrors = [];
    try {
      move(workspace, replacement);
    } catch (rb1) {
      rollbackErrors.push(rb1);
    }
    try {
      move(backup, workspace);
    } catch (rb2) {
      rollbackErrors.push(rb2);
    }
    if (rollbackErrors.length > 0) {
      const joinedMsg = [err, ...rollbackErrors].map((e) => e.message).join("; ");
      throw new Error(`checkout refresh failed; original files retained at ${backup}: ${joinedMsg}`, {
        cause: new AggregateError([err, ...rollbackErrors]),
      });
    }
    try {
      fs.rmdirSync(backup);
    } catch {
      // 忽略清理空备份目录错误，与 Go `_ = os.Remove(backup)` 一致。
    }
    throw err;
  }
  fs.rmSync(backup, { recursive: true, force: true });
}

module.exports = {
  checkoutRepositoryForPreparation,
  removeIncompleteClone,
  repositoryCanRefresh,
  refreshCleanRepository,
  replaceCheckoutContents,
};
