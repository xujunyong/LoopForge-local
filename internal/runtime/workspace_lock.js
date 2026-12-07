// workspace_lock.js —— 对应 Go 文件：internal/runtime/workspace_lock.go
//
// 文件作用与职责边界：
// 负责基于文件锁（flock）管理工作区沙箱目录的并发互斥，提供锁文件路径构造、
// 可取消的阻塞式独占加锁、解锁关闭以及判断指定工作区是否正在被占用的方法。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(*os.File, error)` 译为成功返回文件描述符（number）、失败 `throw Error`；
// - Go 的 `context.Context` 译为 `AbortSignal`，`select` 轮询等待译为 `async/await` + `Promise`；
// - `Manager` 类型定义于 `sandbox_manager.js`，本文件的接收者方法按约定挂载在 `Manager.prototype` 上；
// - Node.js 标准库无原生 `flock`，直接引用 `require("syscall")` 保持与 Go 原文 1:1 对应。

"use strict";

const fs = require("node:fs"); // 对应 Go 标准库 os
const path = require("node:path"); // 对应 Go 标准库 path/filepath
const syscall = require("syscall"); // 对应 Go 标准库 syscall（用于 Flock 系统调用常量与接口）

const { safeID } = require("./identifier.js"); // 对应 Go 同包函数
const { Manager } = require("./sandbox_manager.js"); // 对应 Go 同包类型，sandbox_manager.js 待翻译

const sandboxLockDir = ".locks";

/**
 * 计算指定沙箱标识对应的锁文件完整路径，位于管理根目录的 `.locks/` 子目录下。
 *
 * @param {string} id 沙箱或工作区标识。
 * @returns {string} 锁文件的绝对或相对路径。
 */
Manager.prototype.lockPath = function lockPath(id) {
  return path.join(this.root, sandboxLockDir, safeID(id) + ".lock");
};

/**
 * 为指定沙箱标识创建或打开锁文件并获取独占文件锁；加锁失败时自动关闭已打开的文件描述符。
 *
 * @param {AbortSignal | null} ctx 用于取消等待加锁的上下文信号。
 * @param {string} id 沙箱或工作区标识。
 * @returns {Promise<number>} 已成功持有独占锁的文件描述符；失败或被取消时抛出 `Error`。
 */
Manager.prototype.acquireLock = async function acquireLock(ctx, id) {
  fs.mkdirSync(path.join(this.root, sandboxLockDir), { recursive: true, mode: 0o700 });
  const f = fs.openSync(this.lockPath(id), fs.constants.O_CREAT | fs.constants.O_RDWR, 0o600);
  try {
    await flockExclusive(ctx, f);
  } catch (err) {
    try {
      fs.closeSync(f);
    } catch (_) {
      // 忽略清理关闭时的二次错误
    }
    throw err;
  }
  return f;
};

/**
 * 以非阻塞轮询方式对文件描述符申请独占锁（`LOCK_EX | LOCK_NB`），遇锁竞争时每 50ms 重试，
 * 直至获取成功或 `ctx` 触发取消。
 *
 * @param {AbortSignal | null} ctx 用于取消等待的上下文信号。
 * @param {number} f 已打开的文件描述符。
 * @returns {Promise<void>} 无返回值；系统调用出错或上下文取消时抛出 `Error`。
 */
async function flockExclusive(ctx, f) {
  for (;;) {
    let err = null;
    try {
      syscall.Flock(f, syscall.LOCK_EX | syscall.LOCK_NB);
    } catch (flockErr) {
      err = flockErr;
    }
    if (err === null) {
      return;
    }
    if (err !== syscall.EWOULDBLOCK && err !== syscall.EAGAIN) {
      throw err;
    }
    // 对应 Go 的 select { case <-ctx.Done(): ... case <-time.After(50 * time.Millisecond): }
    if (ctx && ctx.aborted) {
      throw ctx.reason || new Error("context canceled");
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (ctx) {
          ctx.removeEventListener("abort", onAbort);
        }
        resolve();
      }, 50);
      function onAbort() {
        clearTimeout(timer);
        reject((ctx && ctx.reason) || new Error("context canceled"));
      }
      if (ctx) {
        ctx.addEventListener("abort", onAbort, { once: true });
      }
    });
  }
}

/**
 * 释放文件描述符上的文件锁并关闭文件；传入空句柄时直接返回。
 *
 * @param {number | null | undefined} f 已加锁的文件描述符。
 * @returns {void} 无返回值；关闭文件失败时抛出 `Error`。
 */
function unlockFile(f) {
  if (f === null || f === undefined) {
    return;
  }
  try {
    syscall.Flock(f, syscall.LOCK_UN);
  } catch (_) {
    // 忽略解锁时的错误，继续关闭文件描述符
  }
  fs.closeSync(f);
}

/**
 * 检测指定名称的工作区当前是否正被其他进程持有独占锁。
 *
 * @param {string} name 工作区目录名或标识。
 * @returns {boolean} 若锁文件存在且无法立即获取非阻塞独占锁则返回 `true`，否则返回 `false`。
 */
Manager.prototype.workspaceInUse = function workspaceInUse(name) {
  if (!this || name === "" || name === sandboxLockDir) {
    return false;
  }
  const lockFilePath = this.lockPath(name);
  let f;
  try {
    f = fs.openSync(lockFilePath, fs.constants.O_RDWR, 0o600);
  } catch (_) {
    return false;
  }
  try {
    try {
      syscall.Flock(f, syscall.LOCK_EX | syscall.LOCK_NB);
    } catch (_) {
      return true;
    }
    try {
      syscall.Flock(f, syscall.LOCK_UN);
    } catch (_) {
      // 忽略探活后立即解锁时的错误
    }
    return false;
  } finally {
    fs.closeSync(f);
  }
};

module.exports = { sandboxLockDir, flockExclusive, unlockFile };
