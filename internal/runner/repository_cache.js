// repository_cache.js —— 对应 Go 文件：internal/runner/repository_cache.go
//
// 文件作用与职责边界：
// 负责尝试使用宿主机上的仓库本地缓存（repository cache）完成仓库检出，
// 在缓存不可用或非取消类失败时记录日志并通知调用方回退到直接克隆。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(bool, error)` 译为成功返回布尔值（是否命中缓存完成克隆）、遇到取消或监视器中止时 `throw Error`；
// - 依赖的 `internal/procwatch/procwatch.js` 尚未转写，按未来文件路径直接引用。

"use strict";

const {
  RepositoryCacheFrom,
  RepositoryCachePath,
  CloneFromRepositoryCache,
} = require("../gitwork/repository_cache.js");
const { Stopped } = require("../procwatch/procwatch.js"); // 待翻译

/**
 * 尝试从宿主机仓库缓存克隆指定仓库到工作区；若返回 `false` 且未抛出异常，表示调用方应回退为直接克隆。
 * 使用场景：Runner 执行仓库克隆前优先复用本地镜像缓存以加速检出。
 *
 * @param {AbortSignal | Object | null} ctx 上下文对象（含取消信号与仓库缓存路径配置）。
 * @param {string} workspace 目标工作区目录路径。
 * @param {Object} repo 仓库配置对象（`*domain.RunnerRepository`）。
 * @param {Object} watch 进程监视选项（`procwatch.Options`）。
 * @returns {boolean} 是否已成功通过仓库缓存完成检出。
 */
function cloneFromRepositoryCache(ctx, workspace, repo, watch) {
  const root = RepositoryCacheFrom(ctx);
  if ((repo.Ref ?? "").trim() === "" || RepositoryCachePath(root, repo.RepositoryID) === "") {
    return false;
  }
  try {
    CloneFromRepositoryCache(
      ctx,
      root,
      repo.RepositoryID,
      (repo.CloneURL ?? "").trim(),
      repo.Ref,
      workspace,
      false,
      watch
    );
  } catch (err) {
    if (Stopped(err) || (ctx && ctx.aborted)) {
      throw err;
    }
    const { cloneOutput } = require("./daemon.js"); // 待翻译
    console.log(
      `runner checkout: repository cache of ${repo.RepositoryID} unavailable, cloning fully: ${cloneOutput(
        Buffer.from(err.message),
        repo.GitToken
      )}`
    );
    return false;
  }
  return true;
}

module.exports = {
  cloneFromRepositoryCache,
};
