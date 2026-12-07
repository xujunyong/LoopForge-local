/**
 * @file internal/gitwork/repository_cache.js
 * @description 对应 Go 源文件：internal/gitwork/repository_cache.go
 * 作用与职责边界：负责在宿主机上维护裸仓库（bare repository）缓存，提供上下文缓存根目录注入/读取、
 * 缓存路径校验、带文件锁的缓存刷新/重建，以及从本地裸缓存克隆独立工作区的完整流程。
 * 语法差异说明：
 * - Go 的 `context.WithValue` 译为以 `ctx`（`AbortSignal` 或对象）为键的 `WeakMap`，`ctx` 为空时使用 `backgroundCtx` 占位。
 * - Go 的 `lockRepositoryCache` 使用 `select` 等待 `<-ctx.Done()` 或 `time.After(100ms)`，在 JS 中以 `async / await` + `Promise` 表达，
 *   并在 `CloneFromRepositoryCache` 的超时回调中对应 `await`。
 * - Go 的 `syscall.Flock` 无 Node.js 内置等价接口，保留对 `syscall` 包的直接引用以保持 1:1 对照。
 * - Go 的 `defer` 统一译为 `try { ... } finally { ... }`；`(值, error)` 与 `error` 译为成功返回值（或无返回值）、失败 `throw err`。
 */

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const syscall = require("syscall"); // 对应 Go 标准库 syscall（文件锁）
const procwatch = require("../procwatch/procwatch.js"); // 尚未转写，指向未来路径
const { ValidateRemoteURL } = require("./remote.js"); // 对应 Go 同包 remote.go
const { Watch } = require("./git.js"); // 对应 Go 同包 git.go
const { Env, Redact, TokenFrom, WithEnvValue } = require("./auth.js"); // 对应 Go 同包 auth.go
const { redactContextGitSecrets } = require("./http_credentials.js"); // 对应 Go 同包 http_credentials.go

/**
 * Go 的 context 键类型占位；JS 中通过 `repositoryCacheByCtx` 映射存取缓存根目录。
 */
class repositoryCacheKey {}

const repositoryCacheByCtx = new WeakMap();
const backgroundCtx = {};

/**
 * 将裸仓库缓存根目录绑定到上下文中，供后续克隆操作从本地裸缓存加速检出。
 * 使用场景：宿主机准备在沙箱启动前预拉取并复用仓库对象时调用。
 *
 * @param {AbortSignal|object|null} ctx - 取消信号上下文。
 * @param {string} root - 裸仓库缓存根目录路径；为空白时直接返回原 `ctx`。
 * @returns {AbortSignal|object} 绑定了缓存根目录的新上下文（或原 `ctx`）。
 */
function WithRepositoryCache(ctx, root) {
  if (root.trim() === "") {
    return ctx;
  }
  const next = Object.create(ctx ?? backgroundCtx);
  repositoryCacheByCtx.set(next, root);
  return next;
}

/**
 * 从上下文读取由 `WithRepositoryCache` 注入的裸仓库缓存根目录。
 * 使用场景：检出流程判断是否启用本地裸仓库缓存。
 *
 * @param {AbortSignal|object|null} ctx - 取消信号上下文。
 * @returns {string} 缓存根目录路径；未设置时返回空字符串。
 */
function RepositoryCacheFrom(ctx) {
  let cur = ctx;
  while (cur != null) {
    if (repositoryCacheByCtx.has(cur)) {
      return repositoryCacheByCtx.get(cur);
    }
    cur = Object.getPrototypeOf(cur);
  }
  return "";
}

const repositoryCacheName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * 计算单条仓库记录在 `root` 下的裸仓库缓存目录路径（`<root>/<id>.git`）。
 * 当 `root` 为空或 `repositoryID` 不能作为安全目录名时返回空字符串。
 * 使用场景：定位或创建某仓库对应的本地裸缓存目录。
 *
 * @param {string} root - 裸仓库缓存根目录路径。
 * @param {string} repositoryID - 仓库记录 ID。
 * @returns {string} 裸仓库目录路径；参数不合法时返回空字符串。
 */
function RepositoryCachePath(root, repositoryID) {
  const id = repositoryID.trim();
  if (root.trim() === "" || !repositoryCacheName.test(id) || id.includes("..")) {
    return "";
  }
  return path.join(root, id + ".git");
}

/**
 * 鉴权刷新本地裸仓库缓存，并以此作为传输源向空目录 `workspace` 克隆出独立的 `branch` 工作区，
 * 最后将工作区的 `origin` 恢复为真实的远端地址（运行时不再依赖缓存目录）。
 * 使用场景：工作流在宿主机上快速准备独立工作区检出时调用。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} root - 裸仓库缓存根目录路径。
 * @param {string} repositoryID - 仓库记录 ID。
 * @param {string} remote - 远端仓库 URL。
 * @param {string} branch - 要检出的分支名或引用。
 * @param {string} workspace - 必须为空的目标工作区目录路径。
 * @param {boolean} singleBranch - 是否仅克隆单分支（`--single-branch`）。
 * @param {object} watch - `procwatch.Options` 监控与超时配置对象。
 * @returns {Promise<void>} 异步完成克隆，无返回值；任一步骤失败时拒绝并抛出异常。
 */
async function CloneFromRepositoryCache(ctx, root, repositoryID, remote, branch, workspace, singleBranch, watch) {
  const dir = RepositoryCachePath(root, repositoryID);
  if (dir === "") {
    throw new Error(`仓库 ${JSON.stringify(repositoryID)} 不能用作缓存目录名`);
  }
  branch = branch.trim();
  if (branch === "") {
    throw new Error("repository cache checkout requires a ref");
  }
  ValidateRemoteURL(remote, true);
  requireEmptyCloneDirectory(workspace);
  return procwatch.WithinTimeout(ctx, watch, async (innerCtx) => {
    const unlock = await lockRepositoryCache(innerCtx, dir);
    try {
      refreshLockedCache(innerCtx, dir, remote, watch);
      requireEmptyCloneDirectory(workspace);
      let cloneErr = null;
      try {
        // 通过 Git 传输协议克隆，使工作区拥有独立对象库且仅包含已鉴权拉取到的引用。
        const args = ["clone", "--progress", "--no-local", "--branch", branch];
        if (singleBranch) {
          args.push("--single-branch");
        }
        args.push("--", dir, ".");
        const runWatch = {
          ...watch,
          Redact: (line) => redactContextGitSecrets(innerCtx, Redact(line, TokenFrom(innerCtx))),
        };
        let tail = "";
        try {
          tail = procwatch.Run(
            innerCtx,
            (runCtx) => localGitCommand(runCtx, "-C", workspace, ...args),
            runWatch
          );
        } catch (err) {
          throw new Error(`git clone from repository cache: ${err.message} (${err.output ?? tail})`);
        }
        localGit(innerCtx, "-C", workspace, "remote", "set-url", "origin", remote);
      } catch (err) {
        cloneErr = err;
        throw err;
      } finally {
        if (cloneErr !== null) {
          try {
            emptyDirectory(workspace);
          } catch {}
        }
      }
    } finally {
      unlock();
    }
  });
}

/**
 * 在已持有缓存文件锁的前提下刷新裸仓库缓存：若远端地址不匹配或缓存尚不存在则重建；
 * 否则执行增量 `git fetch` 并同步裸仓库的符号引用 `HEAD`（供后续克隆生成 `origin/HEAD`）。
 * 使用场景：由 `CloneFromRepositoryCache` 在加锁后调用。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} dir - 裸仓库缓存目录路径。
 * @param {string} remote - 远端仓库 URL。
 * @param {object} watch - `procwatch.Options` 监控配置对象。
 * @returns {void} 无返回值；刷新或同步 `HEAD` 失败时抛出异常。
 */
function refreshLockedCache(ctx, dir, remote, watch) {
  let configured = "";
  let configErr = null;
  try {
    configured = localGitOutput(ctx, "--git-dir", dir, "config", "--local", "--get", "remote.origin.url");
  } catch (err) {
    configErr = err;
  }
  if (ctx?.aborted) {
    throw ctx.reason ?? new Error("context canceled");
  }
  if (configErr !== null || configured !== remote) {
    return replaceLockedCache(ctx, dir, remote, watch);
  }
  const fetchWatch = { ...watch, Label: (watch.Label ?? "").replace("克隆", "更新") };
  try {
    Watch(
      ctx,
      dir,
      fetchWatch,
      "-C",
      dir,
      "fetch",
      "--progress",
      "--prune",
      "--force",
      "--",
      remote,
      "+refs/heads/*:refs/heads/*",
      "+refs/tags/*:refs/tags/*"
    );
  } catch (err) {
    throw new Error(`git fetch: ${err.message}`);
  }
  // fetch 会更新分支引用，但不会更新裸仓库的符号 HEAD；后续克隆依赖它生成 origin/HEAD。
  let advertised;
  try {
    advertised = Watch(ctx, dir, fetchWatch, "-C", dir, "ls-remote", "--symref", "--", remote, "HEAD");
  } catch (err) {
    throw new Error(`git ls-remote HEAD: ${err.message}`);
  }
  for (const line of advertised.split("\n")) {
    if (!line.endsWith("\tHEAD")) {
      continue;
    }
    const head = line.slice(0, -"\tHEAD".length);
    if (!head.startsWith("ref: refs/heads/")) {
      continue;
    }
    const ref = head.slice("ref: ".length);
    localGit(ctx, "--git-dir", dir, "show-ref", "--verify", "--quiet", ref);
    localGit(ctx, "--git-dir", dir, "symbolic-ref", "HEAD", ref);
    return;
  }
  throw new Error("remote does not advertise a symbolic HEAD");
}

/**
 * 在同级临时目录重新执行 `git clone --bare`，关闭自动 GC/maintenance，再原子替换旧裸缓存目录。
 * 使用场景：缓存首次建立或远端地址变更时由 `refreshLockedCache` 调用。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} dir - 目标裸仓库缓存目录路径。
 * @param {string} remote - 远端仓库 URL。
 * @param {object} watch - `procwatch.Options` 监控配置对象。
 * @returns {void} 无返回值；克隆或替换失败时抛出异常。
 */
function replaceLockedCache(ctx, dir, remote, watch) {
  const staging = fs.mkdtempSync(path.join(path.dirname(dir), path.basename(dir) + ".tmp-"));
  try {
    try {
      Watch(ctx, path.dirname(dir), watch, "clone", "--bare", "--no-local", "--progress", "--", remote, staging);
    } catch (err) {
      throw new Error(`git clone --bare: ${err.message}`);
    }
    // 显式指定 --git-dir，兼容宿主机配置了 safe.bareRepository=explicit 的环境。
    localGit(ctx, "--git-dir", staging, "config", "gc.auto", "0");
    localGit(ctx, "--git-dir", staging, "config", "maintenance.auto", "false");
    if (ctx?.aborted) {
      throw ctx.reason ?? new Error("context canceled");
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(staging, dir);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * 校验目标克隆目录已存在且为空目录。
 * 使用场景：克隆前及获取缓存锁后再次校验工作区未被占用。
 *
 * @param {string} dir - 待校验目录路径。
 * @returns {void} 目录为空时无返回值；读取失败或目录非空时抛出异常。
 */
function requireEmptyCloneDirectory(dir) {
  const entries = fs.readdirSync(dir);
  if (entries.length !== 0) {
    throw new Error("repository checkout directory is not empty");
  }
}

/**
 * 清空目录内全部子项，但保留目录本身（沙箱可能已绑定该目录的 inode）。
 * 使用场景：从裸缓存克隆失败时清理半成品工作区。
 *
 * @param {string} dir - 要清空内容的目录路径。
 * @returns {void} 无返回值；读取或删除子项失败时抛出异常。
 */
function emptyDirectory(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
  }
}

/**
 * 使用隔离的本地 Git 环境执行无输出需求的本地 Git 命令。
 * 使用场景：配置裸仓库选项、校验引用或设置 `remote.origin.url` 时调用。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} dirOption - Git 目录参数名（如 `"-C"` 或 `"--git-dir"`）。
 * @param {string} dir - 对应的目录路径。
 * @param {...string} args - 其余 Git 子命令与参数。
 * @returns {void} 无返回值；命令失败时抛出异常。
 */
function localGit(ctx, dirOption, dir, ...args) {
  localGitOutput(ctx, dirOption, dir, ...args);
}

/**
 * 构造隔离系统/全局 Git 配置的本地 Git 命令描述对象（对应 Go 的 `*exec.Cmd`）。
 * 使用场景：供 `procwatch.Run` 或 `localGitOutput` 启动本地 Git 子进程。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} dirOption - Git 目录参数名（如 `"-C"` 或 `"--git-dir"`）。
 * @param {string} dir - 对应的目录路径。
 * @param {...string} args - 其余 Git 子命令与参数。
 * @returns {{ file: string, args: string[], env: string[], signal: AbortSignal|null }} 子进程命令描述对象。
 */
function localGitCommand(ctx, dirOption, dir, ...args) {
  let env = WithEnvValue(Env(""), "GIT_CONFIG_NOSYSTEM", "1");
  env = WithEnvValue(env, "GIT_CONFIG_GLOBAL", os.devNull);
  env = WithEnvValue(env, "GIT_CONFIG_PARAMETERS", "");
  return {
    file: "git",
    args: [dirOption, dir, ...args],
    env,
    signal: ctx,
  };
}

/**
 * 执行隔离环境的本地 Git 命令并返回去除首尾空白的合并输出文本。
 * 使用场景：读取裸缓存配置或执行本地 Git 命令并获取输出时调用。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} dirOption - Git 目录参数名（如 `"-C"` 或 `"--git-dir"`）。
 * @param {string} dir - 对应的目录路径。
 * @param {...string} args - 其余 Git 子命令与参数。
 * @returns {string} 去除首尾空白后的标准输出文本；命令失败时抛出包含命令名与输出的异常。
 */
function localGitOutput(ctx, dirOption, dir, ...args) {
  const cmd = localGitCommand(ctx, dirOption, dir, ...args);
  const envObj = {};
  for (const kv of cmd.env) {
    const idx = kv.indexOf("=");
    if (idx >= 0) {
      envObj[kv.slice(0, idx)] = kv.slice(idx + 1);
    }
  }
  try {
    const out = execFileSync(cmd.file, cmd.args, {
      env: envObj,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out.trim();
  } catch (err) {
    const text = `${err.stdout || ""}${err.stderr || ""}`.trim();
    throw new Error(`git ${args[0]}: ${err.message} (${text})`);
  }
}

/**
 * 为指定裸仓库缓存目录获取跨进程独占文件锁（`<dir>.lock`），轮询等待直至加锁成功或上下文取消。
 * 使用场景：由 `CloneFromRepositoryCache` 调用，避免多任务并发刷新同一裸缓存目录。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {string} dir - 裸仓库缓存目录路径。
 * @returns {Promise<function(): void>} 异步返回解锁并关闭文件描述符的清理函数。
 */
async function lockRepositoryCache(ctx, dir) {
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(dir + ".lock", fs.constants.O_CREAT | fs.constants.O_RDWR, 0o600);
  for (;;) {
    let lockErr = null;
    try {
      syscall.Flock(fd, syscall.LOCK_EX | syscall.LOCK_NB);
    } catch (err) {
      lockErr = err;
    }
    if (lockErr === null) {
      break;
    }
    if (lockErr !== syscall.EWOULDBLOCK && lockErr !== syscall.EAGAIN) {
      try {
        fs.closeSync(fd);
      } catch {}
      throw lockErr;
    }
    if (ctx?.aborted) {
      try {
        fs.closeSync(fd);
      } catch {}
      throw ctx.reason ?? new Error("context canceled");
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (ctx) {
          ctx.removeEventListener("abort", onAbort);
        }
        resolve();
      }, 100);
      const onAbort = () => {
        clearTimeout(timer);
        try {
          fs.closeSync(fd);
        } catch {}
        reject(ctx.reason ?? new Error("context canceled"));
      };
      if (ctx) {
        ctx.addEventListener("abort", onAbort, { once: true });
      }
    });
  }
  return () => {
    try {
      syscall.Flock(fd, syscall.LOCK_UN);
    } catch {}
    try {
      fs.closeSync(fd);
    } catch {}
  };
}

module.exports = {
  WithRepositoryCache,
  RepositoryCacheFrom,
  RepositoryCachePath,
  CloneFromRepositoryCache,
};
