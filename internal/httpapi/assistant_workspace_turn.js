"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_workspace_turn.go
 * 职责边界：管理普通对话单轮执行期间的工作区租约获取、后台定时续期、首次准备串行化、
 *           工作区切换前的检查点释放以及后台异步归档保存追踪。
 */

const { WithConversationWorkspaceToken, ConversationWorkspaceToken } = require("../engine/workspace.js");
const { ErrWorkspaceInUse } = require("../repo/workspace_checkpoints.js");
const { inflightTasks } = require("./inflight.js");

const errAssistantTurnClosed = new Error("本轮对话已结束");

/** 续期失败宽限期（5 分钟，毫秒）。 */
const assistantWorkspaceRenewGrace = 5 * 60 * 1000;

/**
 * 持有单轮普通对话的工作区租约并在后台定时续期，直到切换工作区或本轮结束时释放。
 */
class assistantWorkspaceTurn {
  /**
   * 构造对话工作区回合管理器。
   * @param {object} [init={}] - 初始化字段。
   */
  constructor(init = {}) {
    this.engine = init.engine || null;
    this.cancel = init.cancel || null;
    this.runID = init.runID || "";
    this.token = init.token || "";
    this.renewedAt = init.renewedAt || null;
    this.prepared = Boolean(init.prepared);
    this.closed = Boolean(init.closed);
    this.renewError = init.renewError || null;
    this.saveErrors = init.saveErrors || {};
    this.onLease = init.onLease || null;
    this._timer = null;
  }

  /**
   * 注册租约获取回调，用于将本轮获取的前台租约记录到生成记录上。
   * @param {Function} fn - 回调函数 (runID, token) => void。
   * @returns {void} 无返回值。
   */
  recordLeases(fn) {
    this.onLease = fn;
  }

  /**
   * 获取操作级读锁（单线程 JS 下返回空释放函数，保持与 Go 接口一致）。
   * @returns {Function} 释放函数。
   */
  lockOperation() {
    return () => {};
  }

  /**
   * 校验当前回合是否仍可操作工作区；若已关闭或续期失败则抛出错误。
   * @returns {void} 无返回值；不可用时抛出错误。
   */
  usable() {
    this.usableLocked();
  }

  /**
   * 内部可用性校验方法。
   * @returns {void} 无返回值；不可用时抛出错误。
   */
  usableLocked() {
    if (this.closed) {
      throw errAssistantTurnClosed;
    }
    if (this.renewError != null) {
      throw this.renewError;
    }
  }

  /**
   * 获取或复用指定工作区的租约，在首次使用时执行工作区物化与快照恢复，并返回注入令牌后的上下文。
   * @param {object} ctx - 上下文对象。
   * @param {string} runID - 工作区运行 ID。
   * @returns {object} 注入了工作区租约令牌的上下文。
   */
  lease(ctx, runID) {
    this.usableLocked();
    if (ctx && typeof ctx.Err === "function" && ctx.Err() != null) {
      throw ctx.Err();
    }
    if (this.token !== "" && this.runID !== runID) {
      throw new Error("工作区已切换，请重新调用工具");
    }
    if (this.token === "") {
      const token = this.engine.BeginConversationWorkspaceUse(runID);
      this.runID = runID;
      this.token = token;
      this.renewedAt = new Date();
      if (this.onLease != null) {
        this.onLease(runID, token);
      }
    }
    ctx = WithConversationWorkspaceToken(ctx, this.token, runID);
    if (!this.prepared) {
      this.engine.MaterializeConversationWorkspace(ctx, runID);
      this.engine.EnsureConversationWorkspace(ctx, runID, ConversationWorkspaceToken(ctx, runID));
      this.prepared = true;
    }
    return ctx;
  }

  /**
   * 若本轮当前持有指定 runID 的有效租约，则将该租约令牌附加到上下文中。
   * @param {object} ctx - 上下文对象。
   * @param {string} runID - 运行 ID。
   * @returns {object} 可能附加了租约令牌的上下文。
   */
  withLease(ctx, runID) {
    if (this.token !== "" && this.runID === runID && !this.closed) {
      return WithConversationWorkspaceToken(ctx, this.token, runID);
    }
    return ctx;
  }

  /**
   * 续期当前工作区租约；遇到被他人占用或超过宽限期时记录错误并取消本轮上下文。
   * @returns {Error|null} 续期失败且终止时返回错误，否则返回 null。
   */
  renew() {
    if (this.closed || this.token === "") {
      return null;
    }
    try {
      this.engine.RenewConversationWorkspaceUse(this.runID, this.token);
      this.renewedAt = new Date();
      return null;
    } catch (err) {
      const elapsed = this.renewedAt ? Date.now() - this.renewedAt.getTime() : 0;
      if (err !== ErrWorkspaceInUse && elapsed < assistantWorkspaceRenewGrace) {
        console.log(`assistant workspace ${this.runID}: lease renewal failed, retrying: ${err}`);
        return null;
      }
      this.renewError = new Error(`工作区 ${this.runID} 租约续期失败：${err.message || err}`);
      if (this.cancel != null) {
        this.cancel();
      }
      return this.renewError;
    }
  }

  /**
   * 在切换工作区绑定前释放当前工作区租约并触发异步快照保存。
   * @param {object} ctx - 上下文对象。
   * @returns {void} 无返回值；已关闭或释放失败时抛出错误。
   */
  checkpoint(ctx) {
    if (this.closed) {
      throw errAssistantTurnClosed;
    }
    this.finishLocked(ctx);
  }

  /**
   * 释放当前持有的工作区租约，启动后台归档保存并清理本地状态。
   * @param {object} ctx - 上下文对象。
   * @returns {void} 无返回值；释放失败时抛出错误。
   */
  finishLocked(ctx) {
    if (this.token === "") {
      return;
    }
    const runID = this.runID;
    const token = this.token;
    let err = null;
    try {
      const done = this.engine.EndConversationWorkspaceUseAsync(ctx, runID, token);
      delete this.saveErrors[runID];
      trackAssistantWorkspaceSave(runID, done);
    } catch (e) {
      err = new Error(`工作区 ${runID}：${e.message || e}`);
      if (this.saveErrors == null) {
        this.saveErrors = {};
      }
      this.saveErrors[runID] = err;
    }
    this.runID = "";
    this.token = "";
    this.prepared = false;
    if (err != null) {
      throw err;
    }
  }

  /**
   * 关闭回合管理器、停止后台续期定时器并释放未归还的工作区租约，汇总所有错误。
   * @param {object} ctx - 上下文对象。
   * @returns {void} 无返回值；若存在续期或保存错误则抛出聚合错误。
   */
  close(ctx) {
    if (!this.closed) {
      this.closed = true;
      if (this._timer != null) {
        clearInterval(this._timer);
        this._timer = null;
      }
      try {
        this.finishLocked(ctx);
      } catch (_) {
        // 错误已记录在 saveErrors 中
      }
    }
    const errs = [];
    if (this.renewError != null) {
      errs.push(this.renewError);
    }
    for (const saveErr of Object.values(this.saveErrors || {})) {
      if (saveErr != null) {
        errs.push(saveErr);
      }
    }
    if (errs.length === 1) {
      throw errs[0];
    }
    if (errs.length > 1) {
      throw new Error(errs.map((e) => e.message).join("; "));
    }
  }
}

/**
 * 创建对话工作区回合管理器并启动每 30 秒一次的后台续期定时器。
 * @param {object} en - 工作区租约引擎接口实现。
 * @param {Function|null} cancel - 续期失败时取消本轮对话的回调函数。
 * @returns {assistantWorkspaceTurn} 新建的回合管理器实例。
 */
function newAssistantWorkspaceTurn(en, cancel) {
  const t = new assistantWorkspaceTurn({ engine: en, cancel });
  t._timer = setInterval(() => {
    if (t.renew() != null) {
      clearInterval(t._timer);
      t._timer = null;
    }
  }, 30 * 1000);
  if (typeof t._timer.unref === "function") {
    t._timer.unref();
  }
  return t;
}

/**
 * 在后台追踪工作区异步快照保存任务，将失败信息仅记录到日志而不回写已完成流。
 * @param {string} runID - 运行 ID。
 * @param {Promise<Error|null>} result - 异步保存结果 Promise（对照 Go <-chan error）。
 * @returns {void} 无返回值。
 */
function trackAssistantWorkspaceSave(runID, result) {
  const done = inflightTasks.Add();
  Promise.resolve(result)
    .then((err) => {
      if (err != null) {
        console.log(`assistant background workspace save run=${runID}: ${err}`);
      }
    })
    .catch((err) => {
      console.log(`assistant background workspace save run=${runID}: ${err}`);
    })
    .finally(() => {
      done();
    });
}

module.exports = {
  errAssistantTurnClosed,
  assistantWorkspaceRenewGrace,
  assistantWorkspaceTurn,
  newAssistantWorkspaceTurn,
  trackAssistantWorkspaceSave,
};
