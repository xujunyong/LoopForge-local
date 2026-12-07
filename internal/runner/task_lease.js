// task_lease.js —— 对应 Go 文件：internal/runner/task_lease.go
//
// 文件作用与职责边界：
// 负责在 Runner 领取任务后的整个生命周期内（含任务启动前准备与进程退出后产物收集）
// 后台定期续期任务租约，并在控制面下发取消指令、认证失效或租约丢失/过期时主动取消任务上下文。
//
// Go 与 JS 语法差异说明：
// - Go 的空结构体上下文键 `taskLeaseContextKey{}` 译为 `Symbol("taskLeaseContextKey")`，挂载在 `AbortSignal` 上；
// - Go 的 `context.Context` 译为 `AbortSignal`，取消与超时通过 `AbortController` 组合实现；
// - Go 的后台 `goroutine` 与 `select` 多路等待译为异步 `Promise` 循环配合 `Promise.race`；
// - Go 的 `(d *Daemon) keepTaskLease(...)` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `(context.Context, func())` 双返回值译为 `[ctx, stop]` 二元组。

"use strict";

const { RunnerTaskDesiredCancel } = require("../domain/runner.js");
const { ErrUnauthorized, ErrTaskLeaseLost } = require("./client.js");
const { Daemon } = require("./daemon.js"); // 待翻译

const taskLeaseContextKey = Symbol("taskLeaseContextKey");

/**
 * 判断给定上下文是否已经由 `keepTaskLease` 托管任务租约续期。
 * 使用场景：任务执行器检查当前任务上下文是否已有独立的后台租约续期循环，避免重复续期。
 *
 * @param {AbortSignal | null} ctx 任务上下文取消信号（`context.Context`）。
 * @returns {boolean} 若该上下文已受租约管理器托管则返回 `true`，否则返回 `false`。
 */
function taskLeaseManaged(ctx) {
  return Boolean(ctx && ctx[taskLeaseContextKey] === true);
}

/**
 * 覆盖整个已领取任务的生命周期持续续期租约（包含 `StartTask` 前的准备阶段与进程退出后的产物收集阶段）。
 * 独立的后台异步循环不会被输出上传或沙箱初始化阻塞；当控制面要求取消、鉴权失败或租约过期时自动中止派生上下文。
 * 使用场景：Runner 领取任务后立刻调用，并在任务完全收尾后调用返回的停止函数退出续期循环。
 *
 * @param {AbortSignal | null} parent 父级上下文取消信号（`context.Context`）。
 * @param {import("../domain/runner.js").RunnerTask} task 当前领取到的 Runner 任务对象。
 * @param {number} interval 续期轮询间隔（毫秒，对应 Go `time.Duration`）。
 * @returns {[AbortSignal, () => Promise<void>]} 返回 `[ctx, stop]` 二元组：派生取消信号与等待续期循环结束的停止函数。
 */
Daemon.prototype.keepTaskLease = function keepTaskLease(parent, task, interval) {
  const controller = new AbortController();
  const ctx = controller.signal;
  ctx[taskLeaseContextKey] = true;
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
    } else {
      parent.addEventListener("abort", () => controller.abort(parent.reason), { once: true });
    }
  }
  const cancel = () => {
    if (!controller.signal.aborted) {
      controller.abort(new Error("context canceled"));
    }
  };

  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  (async () => {
    try {
      let until = task.LeaseUntil ? new Date(task.LeaseUntil.getTime()) : null;
      for (;;) {
        let deadlineMs = Date.now() + 20 * 1000;
        if (until !== null && until.getTime() < deadlineMs) {
          deadlineMs = until.getTime();
        }
        const renewController = new AbortController();
        const onParentAbort = () => renewController.abort(ctx.reason);
        if (ctx.aborted) {
          renewController.abort(ctx.reason);
        } else {
          ctx.addEventListener("abort", onParentAbort, { once: true });
        }
        const renewTimeoutMs = Math.max(0, deadlineMs - Date.now());
        const renewTimer = setTimeout(() => {
          renewController.abort(new Error("context deadline exceeded"));
        }, renewTimeoutMs);

        let response = null;
        let err = null;
        try {
          response = await this.client.RenewLease(renewController.signal, task.ID);
        } catch (caught) {
          err = caught;
        } finally {
          clearTimeout(renewTimer);
          ctx.removeEventListener("abort", onParentAbort);
        }

        if (err === null && response !== null) {
          if (
            typeof response.DesiredState === "string" &&
            response.DesiredState.toLowerCase() === RunnerTaskDesiredCancel.toLowerCase()
          ) {
            cancel();
            return;
          }
          if (response.LeaseUntil instanceof Date && response.LeaseUntil.getTime() !== 0) {
            until = new Date(response.LeaseUntil.getTime());
          }
        } else if (err !== null && !ctx.aborted) {
          console.log(`task ${task.ID} renew lease: ${err}`);
          const isUnauthorized = err === ErrUnauthorized || err.cause === ErrUnauthorized;
          const isLeaseLost = err === ErrTaskLeaseLost || err.cause === ErrTaskLeaseLost;
          if (isUnauthorized || isLeaseLost || (until !== null && Date.now() >= until.getTime())) {
            cancel();
            return;
          }
        }

        if (ctx.aborted) {
          return;
        }

        // 对应 Go select：同时监听上下文取消、租约到期与下次续期定时间隔
        let expiryTimer = null;
        let tickTimer = null;
        let onCtxAbort = null;
        try {
          const outcome = await new Promise((resolve) => {
            onCtxAbort = () => resolve("done");
            ctx.addEventListener("abort", onCtxAbort, { once: true });
            if (until !== null) {
              expiryTimer = setTimeout(() => resolve("expiry"), Math.max(0, until.getTime() - Date.now()));
            }
            tickTimer = setTimeout(() => resolve("tick"), Math.max(0, interval));
          });
          if (outcome === "done") {
            return;
          }
          if (outcome === "expiry") {
            cancel();
            return;
          }
        } finally {
          if (expiryTimer !== null) {
            clearTimeout(expiryTimer);
          }
          if (tickTimer !== null) {
            clearTimeout(tickTimer);
          }
          if (onCtxAbort !== null) {
            ctx.removeEventListener("abort", onCtxAbort);
          }
        }
      }
    } finally {
      resolveDone();
    }
  })();

  return [
    ctx,
    () => {
      cancel();
      return done;
    },
  ];
};

module.exports = {
  taskLeaseManaged,
};
