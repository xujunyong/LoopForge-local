"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_session_cleanup.go
 * 职责边界：定期清理过期的定时任务会话（按任务保留条数或 3 天保留期，保护已归档与固定会话）
 * 以及已删除对话遗留的孤立共享原生目录，并提供删除任务时批量清理关联会话的方法。
 */

const fs = require("fs");
const path = require("path");
const { AssistantSourceScheduled } = require("../domain/assistant.js");
const { assistantSharedSessionRoot } = require("./assistant_native_session.js");

const assistantSessionJanitorDelay = 60 * 1000;
const assistantSessionJanitorEvery = 24 * 60 * 60 * 1000;
const scheduledSessionRetention = 3 * 24 * 60 * 60 * 1000;
const sharedRootOrphanAge = 24 * 60 * 60 * 1000;

/**
 * 启动每日定时清理任务（首次延迟 1 分钟，之后每 24 小时执行一次），可通过环境变量关闭。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {AbortSignal|object|null} ctx 生命周期上下文。
 * @returns {void} 无返回值。
 */
function startSessionJanitor(ctx) {
  if (!this || !this.repo || !ctx) {
    return;
  }
  if (process.env.AGENTFLOW_ASSISTANT_SESSION_JANITOR === "0") {
    return;
  }
  let timer = null;
  const runOnce = () => {
    if (ctx.aborted) {
      return;
    }
    const n1 = this.pruneScheduledAssistantSessions(new Date());
    if (n1 > 0) {
      console.log(`assistant session cleanup: removed ${n1} scheduled conversations`);
    }
    const n2 = this.pruneOrphanSharedRoots(new Date());
    if (n2 > 0) {
      console.log(`assistant session cleanup: removed ${n2} orphaned shared conversation roots`);
    }
    if (!ctx.aborted) {
      timer = setTimeout(runOnce, assistantSessionJanitorEvery);
    }
  };
  timer = setTimeout(runOnce, assistantSessionJanitorDelay);
  if (typeof ctx.addEventListener === "function") {
    ctx.addEventListener("abort", () => {
      if (timer) clearTimeout(timer);
    }, { once: true });
  }
}

/**
 * 扫描全部 source=scheduled 会话，按所属定时任务分组执行数量上限或保留期裁剪。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {Date} now 当前参考时间。
 * @returns {number} 实际移除的会话数量。
 */
function pruneScheduledAssistantSessions(now) {
  if (!this || !this.repo) {
    return 0;
  }
  const items = this.repo.ListAssistantSessionsBySource(AssistantSourceScheduled) || [];
  const groups = {};
  for (const item of items) {
    let key = (item.TaskID || "").trim();
    if (key === "") {
      key = `legacy:${item.UserID}:${item.ProjectID}:${item.Title}`;
    }
    if (!groups[key]) {
      groups[key] = [];
    }
    groups[key].push(item);
  }
  let removed = 0;
  const pinned = {};
  const jobs = {};
  for (const job of this.repo.ScheduleJobs() || []) {
    jobs[job.ID] = job;
    if (job.UsesFixedSession() && job.FixedSessionID !== "") {
      pinned[job.FixedSessionID] = true;
    }
  }
  for (const group of Object.values(groups)) {
    const taskID = (group[0].TaskID || "").trim();
    const job = jobs[taskID];
    const known = Boolean(job);
    const byCount = known && job.SkipDispatch && !job.UsesFixedSession();
    const keep = known ? job.SessionKeepLimit() : 0;
    removed += this.pruneScheduledGroup(group, pinned, taskID !== "", byCount, keep, now);
  }
  return removed;
}

/**
 * 在定时任务单次执行结束后立即按该任务的保留条数上限裁剪旧会话。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} job 定时任务定义（domain.ScheduleJob）。
 * @returns {number} 移除的会话数量。
 */
function pruneScheduledTaskSessions(job) {
  if (!this || !this.repo || job.UsesFixedSession()) {
    return 0;
  }
  const keep = job.SessionKeepLimit();
  if (keep <= 0) {
    return 0;
  }
  const group = this.repo.ListAssistantSessionsByTask(AssistantSourceScheduled, job.ID) || [];
  if (group.length <= keep) {
    return 0;
  }
  return this.pruneScheduledGroup(group, {}, true, true, keep, new Date());
}

/**
 * 对同一分组内的定时会话按更新时间倒序裁剪（跳过已归档和固定会话）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object[]} group 同组会话数组。
 * @param {object} pinned 固定会话 ID 集合。
 * @param {boolean} tracked 是否关联到明确任务 ID。
 * @param {boolean} byCount 是否按保留条数裁剪。
 * @param {number} keep 保留条数上限。
 * @param {Date} now 当前时间。
 * @returns {number} 实际移除数量。
 */
function pruneScheduledGroup(group, pinned, tracked, byCount, keep, now) {
  if (byCount && keep <= 0) {
    return 0;
  }
  group.sort((a, b) => new Date(b.UpdatedAt || 0).getTime() - new Date(a.UpdatedAt || 0).getTime());
  let removed = 0;
  let kept = 0;
  for (let i = 0; i < group.length; i++) {
    const item = group[i];
    if (item.Archived || pinned[item.ID]) {
      continue;
    }
    if (byCount) {
      if (kept < keep) {
        kept++;
        continue;
      }
    } else {
      if (tracked && i === 0) {
        continue;
      }
      if (!item.UpdatedAt || now.getTime() - new Date(item.UpdatedAt).getTime() < scheduledSessionRetention) {
        continue;
      }
    }
    try {
      this.deleteConversation(item.UserID, item.ID);
      removed++;
    } catch (err) {
      console.log(`assistant session cleanup id=${item.ID}: ${err.message}`);
    }
  }
  return removed;
}

/**
 * 清理所属会话已不存在且修改时间超过 24 小时的孤立共享原生目录。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {Date} now 当前时间。
 * @returns {number} 移除的目录数量。
 */
function pruneOrphanSharedRoots(now) {
  if (!this || !this.repo) {
    return 0;
  }
  const base = path.dirname(assistantSharedSessionRoot("-"));
  let entries;
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch (_) {
    return 0;
  }
  let ids;
  try {
    ids = this.repo.AssistantSessionIDs();
  } catch (err) {
    console.log(`assistant shared root cleanup skipped: ${err.message}`);
    return 0;
  }
  const live = {};
  for (const id of ids || []) {
    live[path.basename(assistantSharedSessionRoot(id))] = true;
  }
  let removed = 0;
  for (const entry of entries) {
    const name = entry.name;
    if (!entry.isDirectory() || live[name] || !sharedRootName(name)) {
      continue;
    }
    try {
      const stat = fs.statSync(path.join(base, name));
      if (now.getTime() - stat.mtimeMs < sharedRootOrphanAge) {
        continue;
      }
      fs.rmSync(path.join(base, name), { recursive: true, force: true });
      removed++;
    } catch (err) {
      console.log(`assistant shared root cleanup ${name}: ${err.message}`);
    }
  }
  return removed;
}

/**
 * 判断目录名是否为 64 位小写十六进制 SHA-256 哈希。
 * @param {string} name 目录名。
 * @returns {boolean} 是否符合共享根目录命名格式。
 */
function sharedRootName(name) {
  return /^[0-9a-f]{64}$/.test(name || "");
}

/**
 * 删除指定定时任务遗留的全部会话（可排除正在写入的 keepID）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {string} taskID 定时任务 ID。
 * @param {string} keepID 需要保留的会话 ID。
 * @returns {void} 无返回值。
 */
function deleteScheduledSessions(taskID, keepID) {
  taskID = (taskID || "").trim();
  if (!this || !this.repo || taskID === "") {
    return;
  }
  for (const item of this.repo.ListAssistantSessionsByTask(AssistantSourceScheduled, taskID) || []) {
    if (item.ID === keepID) {
      continue;
    }
    try {
      this.deleteConversation(item.UserID, item.ID);
    } catch (err) {
      console.log(`assistant scheduled session cleanup task=${taskID} id=${item.ID}: ${err.message}`);
    }
  }
}

/**
 * 删除指定定时任务除 keepID 之外的全部会话。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {string} taskID 定时任务 ID。
 * @param {string} keepID 保留的会话 ID。
 * @returns {void} 无返回值。
 */
function deleteScheduledSessionsExcept(taskID, keepID) {
  this.deleteScheduledSessions(taskID, keepID);
}

/**
 * 删除指定定时任务的全部关联会话。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {string} taskID 定时任务 ID。
 * @returns {void} 无返回值。
 */
function deleteScheduledSessionsForTask(taskID) {
  this.deleteScheduledSessions(taskID, "");
}

/**
 * 将定时会话清理相关方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantSessionCleanupMethods(HandlersClass) {
  HandlersClass.prototype.startSessionJanitor = startSessionJanitor;
  HandlersClass.prototype.pruneScheduledAssistantSessions = pruneScheduledAssistantSessions;
  HandlersClass.prototype.pruneScheduledTaskSessions = pruneScheduledTaskSessions;
  HandlersClass.prototype.pruneScheduledGroup = pruneScheduledGroup;
  HandlersClass.prototype.pruneOrphanSharedRoots = pruneOrphanSharedRoots;
  HandlersClass.prototype.deleteScheduledSessions = deleteScheduledSessions;
  HandlersClass.prototype.deleteScheduledSessionsExcept = deleteScheduledSessionsExcept;
  HandlersClass.prototype.deleteScheduledSessionsForTask = deleteScheduledSessionsForTask;
}

module.exports = {
  assistantSessionJanitorDelay,
  assistantSessionJanitorEvery,
  scheduledSessionRetention,
  sharedRootOrphanAge,
  sharedRootName,
  attachAssistantSessionCleanupMethods,
};
