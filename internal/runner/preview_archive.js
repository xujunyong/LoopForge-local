// preview_archive.js —— 对应 Go 文件：internal/runner/preview_archive.go
//
// 文件作用与职责边界：
// 负责在 Runner 侧执行 `preview_archive` 任务：校验目标工作区处于允许的运行目录下，
// 将预览目录流式打包并通过管道边压缩边上传至控制面，上传完成后通知控制面完成预览并上报系统事件。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(d *Daemon) executePreviewArchive(...)` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `io.Pipe()` + 后台 goroutine 打包 + `errCh` 同步，在 JS 中以 `stream.PassThrough` 与 `Promise` / `async` 表达；
// - 依赖的 `internal/preview/store.js` 与 `internal/preview/archive.js` 尚未转写，按未来文件路径直接引用。

"use strict";

const path = require("node:path");
const { PassThrough } = require("node:stream");

const {
  RunnerTaskFailed,
  RunnerTaskSuccess,
  RunnerTaskEvent,
} = require("../domain/runner.js");
const { Limits } = require("../preview/store.js"); // 待翻译
const { ArchiveDir } = require("../preview/archive.js"); // 待翻译
const { Daemon } = require("./daemon.js"); // 待翻译
const { execResult } = require("./exec.js");

/**
 * 执行预览产物归档与上传任务：校验工作区安全路径、流式打包预览目录并上传至控制面。
 * 使用场景：Daemon 接收到 `preview_archive` 类型 Runner 任务时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @returns {Promise<execResult>} 任务执行结果对象（包含成功或失败状态及错误信息）。
 */
Daemon.prototype.executePreviewArchive = async function executePreviewArchive(ctx, task) {
  try {
    this.client.StartTask(ctx, task.ID);
  } catch (err) {
    return new execResult({ status: RunnerTaskFailed, errMsg: `start preview archive: ${err.message}` });
  }
  const spec = task.PreviewArchive;
  if (spec == null) {
    return new execResult({ status: RunnerTaskFailed, errMsg: "missing preview archive spec" });
  }
  let root;
  try {
    root = path.resolve(this.cfg.DefaultWorkspaceRoot);
  } catch (err) {
    return new execResult({ status: RunnerTaskFailed, errMsg: `resolve workspace root: ${err.message}` });
  }
  let target;
  try {
    target = path.resolve(this.taskWorkspace(task));
  } catch (err) {
    return new execResult({ status: RunnerTaskFailed, errMsg: `resolve preview workspace: ${err.message}` });
  }
  const rel = path.relative(root, target);
  const runRoot = path.join("runs", task.RunID);
  const shared = path.join(runRoot, "workspace");
  const cleanRel = path.normalize(rel);
  if (task.RunID === "" || (cleanRel !== runRoot && cleanRel !== shared) || rel.startsWith("..")) {
    return new execResult({ status: RunnerTaskFailed, errMsg: `refusing unsafe preview workspace ${JSON.stringify(target)}` });
  }
  const limits = new Limits({ MaxFiles: spec.MaxFiles, MaxCompressed: spec.MaxBytes });
  const pipe = new PassThrough();
  const archivePromise = Promise.resolve().then(() => {
    let archiveErr = null;
    try {
      ArchiveDir(target, spec.SourcePath, spec.IndexFile, limits, pipe);
    } catch (err) {
      archiveErr = err;
    }
    if (archiveErr != null) {
      pipe.destroy(archiveErr);
    } else {
      pipe.end();
    }
    return archiveErr;
  });
  let uploadErr = null;
  try {
    this.client.UploadPreview(ctx, spec.PreviewID, spec.UploadToken, pipe);
  } catch (err) {
    uploadErr = err;
  }
  const archiveErr = await archivePromise;
  if (archiveErr != null) {
    return new execResult({ status: RunnerTaskFailed, errMsg: archiveErr.message });
  }
  if (uploadErr != null) {
    return new execResult({ status: RunnerTaskFailed, errMsg: uploadErr.message });
  }
  try {
    this.client.CompletePreview(ctx, spec.PreviewID);
  } catch {
    // 忽略完成预览通知错误，与 Go `_ = d.client.CompletePreview(...)` 一致。
  }
  try {
    this.client.SendEvents(ctx, task.ID, [
      new RunnerTaskEvent({ Seq: 1, Type: "system", Data: "preview archive uploaded", Ts: new Date() }),
    ]);
  } catch {
    // 忽略事件上报错误，与 Go `_ = d.client.SendEvents(...)` 一致。
  }
  return new execResult({ status: RunnerTaskSuccess, exitCode: 0, result: "preview archived" });
};

module.exports = {};
