/**
 * @file internal/gitwork/shared.js
 * @description 对应 Go 源文件：internal/gitwork/shared.go
 * 作用与职责边界：负责在临时分离工作树（detached worktree）中将工作分支以显式合并提交的方式
 * 合入远端已存在的共享分支（如 preview 或 test），并通过 `--force-with-lease` 安全推送，
 * 确保不会污染主工作区检出、不会新建不存在的共享分支、也不会覆盖并发推送。
 * 语法差异说明：
 * - Go 的 `(string, []string, error)` 译为成功返回 `[commitSHA, conflicts]` 元组、失败 `throw Error`。
 * - 推送重试逻辑包含 `select { case <-ctx.Done(): ... case <-time.After(...): }`，在 JS 中使用 `async / await` + `Promise` 表达。
 * - Go 的双层 `defer`（清理临时目录与移除临时 worktree）译为嵌套 `try { ... } finally { ... }`。
 */

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { C, RevParse } = require("./git.js"); // 对应 Go 同包 git.go
const { UnmergedFiles } = require("./integrate.js"); // 对应 Go 同包 integrate.go
const { IsNonFastForward } = require("./workbranch.js"); // 对应 Go 同包 workbranch.go

/**
 * 将 `workBranch` 以显式非快进合并提交合入远端已存在的共享分支 `targetBranch` 并推送结果。
 * 合并在临时分离工作树中执行，主工作区始终停留在原工作分支；推送前校验祖先关系并使用
 * `--force-with-lease` 防止并发覆盖，遇到冲突时立即中止合并并返回冲突路径，绝不推送冲突。
 * 使用场景：无需提工蜂 MR、直接把工作分支更新到共享预览或测试分支时调用。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} workspace - 主 Git 工作区目录路径。
 * @param {string} workBranch - 源工作分支名。
 * @param {string} targetBranch - 远端已存在的目标共享分支名。
 * @returns {Promise<[string, string[]|null]>} 返回 `[pushedHead, conflicts]` 元组：
 *   推送成功返回 `[提交SHA, null]`；目标分支已包含工作分支时返回 `["", null]`；
 *   发生合并冲突时返回 `["", 冲突文件路径数组]`；其他异常直接抛出 `Error`。
 */
async function MergeWorkIntoSharedBranch(ctx, workspace, workBranch, targetBranch) {
  workBranch = workBranch.trim();
  targetBranch = targetBranch.trim();
  if (workBranch === "" || targetBranch === "") {
    throw new Error("直推共享分支需要工作分支和目标分支");
  }
  if (workBranch === targetBranch) {
    throw new Error(`工作分支 ${workBranch} 就是共享分支本身，不能直推`);
  }
  try {
    fs.statSync(path.join(workspace, ".git"));
  } catch {
    throw new Error(`${workspace} 不是 git 检出`);
  }
  try {
    C(ctx, workspace, "rev-parse", "--verify", "refs/heads/" + workBranch);
  } catch {
    throw new Error(`本地没有工作分支 ${workBranch}`);
  }
  const ref = "+refs/heads/" + targetBranch + ":refs/remotes/origin/" + targetBranch;
  try {
    C(ctx, workspace, "fetch", "origin", ref);
  } catch (err) {
    throw new Error(`拉取共享分支 ${targetBranch} 失败（目标分支需已存在且当前账号有权限）: ${err.message}`);
  }
  let [expected, ok] = RevParse(ctx, workspace, "refs/remotes/origin/" + targetBranch);
  expected = expected.trim();
  if (!ok || expected === "") {
    throw new Error(`共享分支 ${targetBranch} 在远端不存在，直推不会新建共享分支`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agentflow-shared-"));
  try {
    try {
      C(ctx, workspace, "worktree", "add", "--detach", tmp, expected);
    } catch (err) {
      throw new Error(`建立临时工作树失败: ${err.message}`);
    }
    try {
      const message = `Merge branch '${workBranch}' into ${targetBranch}`;
      try {
        C(ctx, tmp, "merge", "--no-ff", "--no-edit", "-m", message, workBranch);
      } catch (err) {
        const conflicts = UnmergedFiles(ctx, tmp);
        try {
          C(ctx, tmp, "merge", "--abort");
        } catch {}
        if (conflicts.length > 0) {
          return ["", conflicts];
        }
        throw new Error(`合并 ${workBranch} 到 ${targetBranch} 失败: ${err.message}`);
      }
      let [head, headOK] = RevParse(ctx, tmp, "HEAD");
      head = head.trim();
      if (!headOK || head === "") {
        throw new Error(`无法解析 ${targetBranch} 合并后的提交`);
      }
      if (head === expected) {
        return ["", null];
      }
      try {
        C(ctx, tmp, "merge-base", "--is-ancestor", expected, head);
      } catch {
        throw new Error(`合并结果不是 ${targetBranch} 的快进，拒绝覆盖`);
      }
      const pushArgs = [
        "push",
        "--force-with-lease=refs/heads/" + targetBranch + ":" + expected,
        "origin",
        "HEAD:refs/heads/" + targetBranch,
      ];
      let pushErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) {
          if (ctx?.aborted) {
            throw ctx.reason ?? new Error("context canceled");
          }
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              if (ctx) {
                ctx.removeEventListener("abort", onAbort);
              }
              resolve();
            }, attempt * 2 * 1000);
            const onAbort = () => {
              clearTimeout(timer);
              reject(ctx.reason ?? new Error("context canceled"));
            };
            if (ctx) {
              ctx.addEventListener("abort", onAbort, { once: true });
            }
          });
        }
        pushErr = null;
        try {
          C(ctx, tmp, ...pushArgs);
          break;
        } catch (err) {
          pushErr = err;
        }
        const lowered = pushErr.message.toLowerCase();
        if (IsNonFastForward(pushErr) || lowered.includes("stale info") || lowered.includes("remote rejected")) {
          throw new Error(
            `共享分支 ${targetBranch} 已被别人推送，拒绝覆盖（重新提交即可基于最新分支再合一次）: ${pushErr.message}`
          );
        }
      }
      if (pushErr !== null) {
        throw new Error(`推送共享分支 ${targetBranch} 失败: ${pushErr.message}`);
      }
      try {
        C(ctx, workspace, "update-ref", "refs/remotes/origin/" + targetBranch, head);
      } catch {}
      return [head, null];
    } finally {
      try {
        C(null, workspace, "worktree", "remove", "--force", tmp);
      } catch {}
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = {
  MergeWorkIntoSharedBranch,
};
