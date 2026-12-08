"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_workspace_sop_notice.go
 * 职责边界：判断 SOP 运行是否已停止以允许接管工作区写入，并生成借用 SOP 工作区时的状态说明文案。
 */

const { TerminalRunStatus } = require("../domain/run_eval.js");

/**
 * 判断指定 SOP 运行是否已进入可写工作区状态（终态，或处于等待且已请求暂停、未请求取消、无运行中节点）。
 * @param {object} run - 运行状态对象（domain.Run）。
 * @returns {boolean} 是否已停止。
 */
function sopStopped(run) {
  if (TerminalRunStatus(run.Status)) {
    return true;
  }
  if (run.Status !== "waiting" || !run.PauseRequested || run.CancelRequested) {
    return false;
  }
  for (const node of Object.values(run.Nodes || {})) {
    if (node != null && node.Status === "running") {
      return false;
    }
  }
  return true;
}

/**
 * 根据 SOP 运行当前状态生成说明文案，告知主助手当前工作区是否可写以及如何暂停、恢复或接管。
 * @param {object} run - 运行状态对象（domain.Run）。
 * @returns {string} 面向主助手的状态说明。
 */
function borrowedSOPNotice(run) {
  if (TerminalRunStatus(run.Status)) {
    return `SOP 运行 ${run.ID} 已结束（${run.Status}）：可以直接改文件、跑命令，已回收的工作区会先恢复快照；改完自己 git push 并开 PR，平台在本轮结束时把它登记到该 SOP 的需求。`;
  }
  if (sopStopped(run)) {
    return `SOP 运行 ${run.ID} 已暂停：可以直接改文件、跑命令。改完调用 runs_resume 让 SOP 带着改动继续并由它交付，或 runs_cancel 取消后自己提交。`;
  }
  if (run.CancelRequested) {
    return `SOP 运行 ${run.ID} 正在取消，当前节点停下后就可以改文件，稍后再试。`;
  }
  if (run.PauseRequested) {
    return `SOP 运行 ${run.ID} 正在暂停，当前节点停下后就可以改文件，稍后再试。`;
  }
  return `SOP 运行 ${run.ID}（${run.Status}）执行中，工作区只能读取。用户要改代码时先 runs_pause 暂停后改、改完 runs_resume；或 runs_cancel 取消后接管自己提交。`;
}

module.exports = {
  sopStopped,
  borrowedSOPNotice,
};
