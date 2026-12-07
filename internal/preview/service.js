// service.js —— 对应 Go 文件：internal/preview/service.go
//
// 文件作用与职责边界：
// 实现静态预览生命周期编排服务（`Service`）：负责归档入队与工作区清理租约保护、
// 本地与远程 Runner 两种归档模式调度、上传接收校验、非前端工程自动跳过、定时对账与过期清理，
// 以及预览访问会话的创建、查验、续期、吊销与公开 URL 构造。
//
// Go 与 JS 语法差异说明：
// - Go 的 `Host` 接口以 JSDoc `@typedef` 保留；
// - Go 的 `sync.Mutex`（`archiveMu`、`routedMu`）在单线程 JS 中略去，`map[string]struct{}` 译为普通对象 `{}`；
// - Go 的 `go s.finalizeLocal(...)` 以异步微任务（`Promise.resolve().then(...)`）触发。

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { DetectFrontendProject } = require("../domain/frontend_detect.js");
const {
  PreviewID,
  PreviewPending,
  PreviewArchiving,
  PreviewReady,
  PreviewFailed,
  PreviewSkipped,
  PreviewDeleting,
  PreviewExpired,
  PreviewDeleted,
  RunPreview,
  PreviewSession,
  NormalizePreviewBackendURL,
  RunnerPreviewArchiveSpec,
} = require("../domain/preview.js");
const { ExecutionModeRunner } = require("../domain/observability.js");
const {
  RunnerTaskActionArchivePreview,
  RunnerTaskSuccess,
} = require("../domain/runner.js");
const { countWriter, ArchiveDir, InspectTarZst } = require("./archive.js");
const { DefaultRetention, MaxRetention, DefaultFinalizeAfter, Config } = require("./config.js");
const {
  ErrMissingIndex,
  ErrPreviewBusy,
  ErrPreviewGone,
  ErrPreviewNotFound,
  PreviewBasePath,
  SanitizeRelPath,
} = require("./path.js");
const { Limits, utcNow } = require("./store.js");
const { NewDBStore } = require("./store_db.js");

/**
 * 引擎侧提供给预览服务的回调接口契约（对应 Go `Host` 接口）。
 *
 * @typedef {Object} Host
 * @property {function(string): string} RunWorkspace 返回指定运行的工作区目录路径。
 * @property {function(string): [Object, boolean]} RunWorkspaceFacts 返回远程执行机上报的工作区事实摘要。
 * @property {function(Object, Object): void} QueuePreviewArchive 为远程 Runner 派发预览归档任务。
 * @property {function(string): void} CancelPreviewArchive 取消运行对应的预览归档任务。
 * @property {function(string): void} ReleaseWorkspace 通知引擎释放工作区清理保护。
 * @property {function(string, string, string): void} AppendRunEvent 向运行时间线追加事件。
 */

/**
 * 静态预览生命周期管理与网关核心服务（对应 Go `Service` 结构体）。
 */
class Service {
  /**
   * 创建预览服务实例，按 Go 零值初始化字段。
   *
   * @param {Partial<Service>} [init={}] 可选初始字段值。
   * @returns {Service} 新的 `Service` 实例。
   */
  constructor(init = {}) {
    this.repo = init.repo ?? null;
    this.store = init.store ?? null;
    this.cfg = init.cfg ?? new Config();
    this.host = init.host ?? null;
    this.now = init.now ?? null;
    this.archiving = init.archiving ?? {};
    this.routed = init.routed ?? {};
  }

  /**
   * 注入引擎侧回调宿主对象。
   *
   * @param {Host} h 宿主回调实现。
   * @returns {void} 无返回值。
   */
  SetHost(h) {
    this.host = h;
  }

  /**
   * 判断预览服务是否已启用。
   *
   * @returns {boolean} 始终为 `true`（对应 Go `s != nil`）。
   */
  Enabled() {
    return true;
  }

  /**
   * 返回当前预览策略配置副本。
   *
   * @returns {Config} 策略配置对象。
   */
  Config() {
    return this.cfg;
  }

  /**
   * 返回当前 UTC 时间（优先使用可注入时钟 `this.now`）。
   *
   * @returns {Date} 当前时间对象。
   */
  clock() {
    if (typeof this.now === "function") {
      return this.now();
    }
    return utcNow();
  }

  /**
   * 构造当前配置对应的归档配额限制对象。
   *
   * @returns {Limits} 配额限制对象。
   */
  limits() {
    return new Limits({
      MaxFiles: this.cfg.MaxFiles,
      MaxCompressed: this.cfg.MaxCompressed,
      MaxExpanded: this.cfg.MaxExpanded,
    });
  }

  /**
   * 运行结束时登记待归档静态预览并申请工作区清理保护；返回 `true` 表示调用方暂不可删除工作区。
   * 使用场景：工作流运行进入终态准备收尾时调用。
   *
   * @param {Object} run 运行对象（`domain.Run`）。
   * @returns {boolean} 是否需要暂缓工作区清理。
   */
  BeginFinalization(run) {
    return this.beginFinalization(run, false);
  }

  /**
   * 构建节点成功后立即启动静态预览归档（即使后续人工门禁尚未关闭）；新的成功构建会替换旧归档包。
   * 使用场景：前端构建节点成功完成时触发早期预览。
   *
   * @param {Object} run 运行对象（`domain.Run`）。
   * @returns {boolean} 是否持有工作区清理保护。
   */
  ArchiveBuiltPreview(run) {
    return this.beginFinalization(run, true);
  }

  /**
   * 预览归档启动核心流程：校验契约、检查已有状态、判断非前端跳过、登记清理保护并按执行模式派发 Runner 或本地归档。
   *
   * @param {Object} run 运行对象。
   * @param {boolean} fromBuild 是否由构建节点成功直接触发。
   * @returns {boolean} 是否需要保持工作区不被清理。
   */
  beginFinalization(run, fromBuild) {
    if (!this.Enabled()) {
      return false;
    }
    const contract = run.WorkflowSnapshot?.Preview;
    if (!contract || !contract.Static()) {
      return false;
    }
    try {
      SanitizeRelPath(contract.SourcePath);
    } catch (err) {
      this.failNew(run, contract, err);
      return false;
    }
    try {
      SanitizeRelPath(contract.Index());
    } catch (err) {
      this.failNew(run, contract, err);
      return false;
    }
    const now = this.clock();
    let preview = new RunPreview({
      ID: PreviewID(run.ID),
      RunID: run.ID,
      ProjectID: run.WorkflowSnapshot.ProjectID,
      Kind: contract.KindOrStatic(),
      Status: PreviewPending,
      SourcePath: contract.SourcePath,
      EntryFile: contract.Index(),
      SPAFallback: contract.SPAFallback,
      OwnerRunnerID: (run.ExecutionContext?.ExecutionRunnerID ?? "").trim(),
      CreatedAt: now,
      UpdatedAt: now,
    });
    let replacedKey = "";
    const [existing, hasExisting] = this.repo.PreviewByRun(run.ID);
    if (hasExisting) {
      switch (existing.Status) {
        case PreviewPending:
        case PreviewArchiving:
          return existing.ActiveHold();
        case PreviewReady:
        case PreviewSkipped:
        case PreviewDeleted:
        case PreviewDeleting:
        case PreviewExpired:
          if (!fromBuild) {
            return false;
          }
          break;
        default:
          break;
      }
      if (existing.Status === PreviewReady) {
        replacedKey = existing.StorageKey;
      }
      preview = new RunPreview({
        ...existing,
        Status: PreviewPending,
        ErrorText: "",
        StorageKey: "",
        ContentSHA256: "",
        CompressedSize: 0,
        ExpandedSize: 0,
        FileCount: 0,
        UploadTokenHash: "",
        ArchiveLeaseUntil: null,
        CreatedAt: now,
        UpdatedAt: now,
      });
    }
    // 构建节点已确认工作区存在前端工程；Runner 工作区不在控制面本地，不得因本地无检出而误判跳过。
    if (!fromBuild && this.host != null) {
      let skip = false;
      const [facts, hasFacts] = this.host.RunWorkspaceFacts(run.ID);
      if (hasFacts) {
        skip = !facts.Frontend;
      } else {
        skip = this.shouldSkipNonFrontend(run, this.host.RunWorkspace(run.ID));
      }
      if (skip) {
        this.Skip(run, "工作区没有前端工程，已跳过预览");
        return false;
      }
    }
    try {
      this.repo.PutPreview(preview);
    } catch (err) {
      console.log(`preview create ${run.ID}: ${err.message}`);
      return false;
    }
    if (replacedKey !== "" && this.store != null) {
      try {
        const n = this.repo.CountReadyStorageKey(replacedKey);
        if (n === 0) {
          this.store.Delete(null, replacedKey);
        }
      } catch (err) {
        console.log(`preview replace blob ${run.ID}: ${err.message}`);
      }
    }
    const until = new Date(now.getTime() + this.cfg.FinalizationTimeout);
    try {
      this.repo.SetRunWorkspaceCleanupHold(run.ID, until);
    } catch (err) {
      console.log(`preview hold ${run.ID}: ${err.message}`);
      return false;
    }
    this.event(run.ID, "preview.archive.queued", "preview finalizer queued for " + contract.SourcePath);
    if (this.host == null) {
      return true;
    }
    const runnerID = (run.ExecutionContext?.ExecutionRunnerID ?? "").trim();
    if (runnerID !== "" && run.ExecutionContext?.ExecutionMode === ExecutionModeRunner) {
      let token;
      let hash;
      try {
        [token, hash] = newOpaqueToken();
      } catch (err) {
        this.Fail(preview, err);
        return false;
      }
      preview.Status = PreviewArchiving;
      preview.UploadTokenHash = hash;
      preview.UploadMaxBytes = this.cfg.MaxCompressed;
      preview.UploadExpiresAt = until;
      preview.OwnerRunnerID = runnerID;
      try {
        this.repo.PutPreview(preview);
      } catch (err) {
        this.Fail(preview, err);
        return false;
      }
      const spec = new RunnerPreviewArchiveSpec({
        PreviewID: preview.ID,
        RunID: run.ID,
        SourcePath: contract.SourcePath,
        IndexFile: contract.Index(),
        SPAFallback: contract.SPAFallback,
        MaxFiles: this.cfg.MaxFiles,
        MaxBytes: this.cfg.MaxCompressed,
        UploadURL: "/runners/previews/" + preview.ID + "/content",
        UploadToken: token,
      });
      try {
        this.host.QueuePreviewArchive(run, spec);
      } catch (err) {
        this.Fail(preview, err);
        return false;
      }
      this.event(run.ID, "preview.archive.started", "waiting for runner to archive " + contract.SourcePath);
      return true;
    }
    Promise.resolve().then(() => this.finalizeLocal(run, preview));
    return true;
  }

  /**
   * 尝试为本地归档登记进程内去重锁。
   *
   * @param {string} id 预览 ID。
   * @returns {boolean} 是否成功取得归档锁。
   */
  tryLocalArchive(id) {
    if (this.archiving == null) {
      this.archiving = {};
    }
    if (this.archiving[id]) {
      return false;
    }
    this.archiving[id] = true;
    return true;
  }

  /**
   * 释放本地归档进程内去重锁。
   *
   * @param {string} id 预览 ID。
   * @returns {void} 无返回值。
   */
  endLocalArchive(id) {
    if (this.archiving) {
      delete this.archiving[id];
    }
  }

  /**
   * 在后台异步执行本地工作区预览打包，遇非忙碌/非失效错误时标记预览失败。
   *
   * @param {Object} run 运行对象。
   * @param {RunPreview} preview 预览对象。
   * @returns {void} 无返回值。
   */
  finalizeLocal(run, preview) {
    const workspace = this.host != null ? this.host.RunWorkspace(run.ID) : "";
    try {
      this.ArchiveLocal(null, run, preview, workspace);
    } catch (err) {
      if (err !== ErrPreviewBusy && err?.cause !== ErrPreviewBusy && err !== ErrPreviewGone && err?.cause !== ErrPreviewGone) {
        this.Fail(preview, err);
      }
    }
  }

  /**
   * 认领本地归档租约，将本地工作区静态目录打包为临时 `tar.zst`、写入存储并标记预览就绪。
   * 使用场景：本地执行模式或对账循环补做本地归档。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {Object} run 运行对象。
   * @param {RunPreview} preview 预览对象。
   * @param {string} workspace 宿主机工作区路径。
   * @returns {void} 无返回值。
   */
  ArchiveLocal(ctx, run, preview, workspace) {
    if ((workspace ?? "").trim() === "") {
      throw new Error("run workspace is not available for preview archive");
    }
    if (!this.tryLocalArchive(preview.ID)) {
      throw ErrPreviewBusy;
    }
    try {
      const lease = this.cfg.FinalizationTimeout > 0 ? this.cfg.FinalizationTimeout : DefaultFinalizeAfter;
      const now = this.clock();
      const [live, claimed] = this.repo.ClaimPreviewArchive(preview.ID, now, new Date(now.getTime() + lease));
      if (!claimed) {
        throw ErrPreviewBusy;
      }
      preview = live;
      this.event(run.ID, "preview.archive.started", "archiving " + preview.SourcePath);
      const tmpName = path.join(
        os.tmpdir(),
        `preview-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tar.zst`
      );
      const chunks = [];
      const memWriter = {
        Write(p) {
          const buf = Buffer.isBuffer(p) ? p : Buffer.from(p);
          chunks.push(buf);
          return buf.length;
        },
      };
      try {
        let result;
        try {
          result = ArchiveDir(workspace, preview.SourcePath, preview.EntryFile, this.limits(), memWriter);
        } catch (err) {
          if (this.skipIfNonFrontend(run, workspace, err)) {
            return;
          }
          throw err;
        }
        const payload = Buffer.concat(chunks);
        fs.writeFileSync(tmpName, payload);
        this.store.Put(ctx, result.StorageKey, payload, result.CompressedSize, result.SHA256);
        this.markReady(preview, result, run);
      } finally {
        try {
          fs.rmSync(tmpName, { force: true });
        } catch {
          // 忽略临时文件清理异常。
        }
      }
    } finally {
      this.endLocalArchive(preview.ID);
    }
  }

  /**
   * 校验 Runner 身份与一次性上传令牌，限流接收并核验上传的 `tar.zst` 预览包后入库标记就绪。
   * 使用场景：HTTP Runner 预览内容上传端点调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} previewID 预览记录 ID。
   * @param {string} runnerID 上传来源 Runner ID。
   * @param {string} token 上传鉴权令牌。
   * @param {Buffer | Object} body 上传请求体字节或读取流。
   * @returns {void} 无返回值。
   */
  AcceptUpload(ctx, previewID, runnerID, token, body) {
    const [preview, ok] = this.repo.Preview(previewID);
    if (!ok) {
      throw new Error("preview not found");
    }
    if ((preview.OwnerRunnerID ?? "") !== "" && preview.OwnerRunnerID !== runnerID) {
      throw new Error("preview upload runner mismatch");
    }
    if ((preview.UploadTokenHash ?? "") === "" || !tokenHashEqual(token, preview.UploadTokenHash)) {
      throw new Error("preview upload token mismatch");
    }
    const now = this.clock();
    if (preview.UploadExpiresAt != null && now.getTime() > preview.UploadExpiresAt.getTime()) {
      throw new Error("preview upload token expired");
    }
    if (preview.Status !== PreviewPending && preview.Status !== PreviewArchiving) {
      throw new Error("preview is not accepting uploads");
    }
    this.event(preview.RunID, "preview.archive.uploading", "receiving preview bundle");
    const limit = preview.UploadMaxBytes > 0 ? preview.UploadMaxBytes : this.cfg.MaxCompressed;
    const chunks = [];
    const limited = new countWriter({
      w: {
        Write(p) {
          const buf = Buffer.isBuffer(p) ? p : Buffer.from(p);
          chunks.push(buf);
          return buf.length;
        },
      },
      limit,
    });
    const rawBuf = Buffer.isBuffer(body) ? body : body && typeof body.ReadAll === "function" ? body.ReadAll() : Buffer.from(body ?? "");
    limited.Write(rawBuf);
    const payload = Buffer.concat(chunks);
    const result = InspectTarZst(payload, preview.EntryFile, this.limits());
    this.store.Put(ctx, result.StorageKey, payload, result.CompressedSize, result.SHA256);
    const [run] = this.repo.Run(preview.RunID);
    this.markReady(preview, result, run);
  }

  /**
   * 将归档中的预览记录原子更新为就绪态，计算保留期并释放工作区清理保护。
   *
   * @param {RunPreview} preview 预览对象。
   * @param {Object} result 归档结果对象（`Result`）。
   * @param {Object} run 运行对象。
   * @returns {void} 无返回值。
   */
  markReady(preview, result, run) {
    const now = this.clock();
    let retention = this.cfg.DefaultRetention;
    if (run?.WorkflowSnapshot?.Preview != null) {
      const custom = run.WorkflowSnapshot.Preview.Retention();
      if (custom > 0) {
        retention = custom;
      }
    }
    if (retention <= 0 || retention > MaxRetention) {
      retention = DefaultRetention;
    }
    preview.Status = PreviewReady;
    preview.StorageKey = result.StorageKey;
    preview.ContentSHA256 = result.SHA256;
    preview.CompressedSize = result.CompressedSize;
    preview.ExpandedSize = result.ExpandedSize;
    preview.FileCount = result.FileCount;
    preview.EntryFile = result.EntryFile;
    preview.ErrorText = "";
    preview.UploadTokenHash = "";
    preview.ArchiveLeaseUntil = null;
    preview.ExpiresAt = new Date(now.getTime() + retention);
    preview.UpdatedAt = now;
    const ok = this.repo.MarkPreviewReadyIfArchiving(preview);
    if (!ok) {
      throw ErrPreviewGone;
    }
    try {
      this.repo.ClearRunWorkspaceCleanupHold(preview.RunID);
    } catch {
      // 忽略清理保护解除异常。
    }
    this.event(preview.RunID, "preview.archive.ready", "static preview ready");
    if (this.host != null) {
      this.host.ReleaseWorkspace(preview.RunID);
    }
  }

  /**
   * 判断非构建触发的本地工作区是否既不含前端工程也不含预览入口文件。
   *
   * @param {Object} run 运行对象。
   * @param {string} workspace 工作区路径。
   * @returns {boolean} 是否应跳过预览。
   */
  shouldSkipNonFrontend(run, workspace) {
    if ((workspace ?? "").trim() === "") {
      return false;
    }
    const [found] = DetectFrontendProject(workspace);
    if (found) {
      return false;
    }
    return !previewEntryExists(workspace, run.WorkflowSnapshot?.Preview);
  }

  /**
   * 若本地打包因缺少入口文件失败且工作区不含前端工程，则标记跳过预览并释放工作区。
   *
   * @param {Object} run 运行对象。
   * @param {string} workspace 工作区路径。
   * @param {Error | null} err 打包错误。
   * @returns {boolean} 是否已转为跳过状态。
   */
  skipIfNonFrontend(run, workspace, err) {
    if (err == null || (err !== ErrMissingIndex && err.cause !== ErrMissingIndex)) {
      return false;
    }
    const [found] = DetectFrontendProject(workspace);
    if (found) {
      return false;
    }
    this.Skip(run, "工作区没有前端工程，已跳过预览");
    if (this.host != null) {
      this.host.ReleaseWorkspace(run.ID);
    }
    return true;
  }

  /**
   * 将运行预览记录为有意跳过状态，并解除工作区清理保护与取消在途归档任务。
   * 使用场景：检测到非前端项目时调用。
   *
   * @param {Object} run 运行对象。
   * @param {string} reason 跳过原因说明。
   * @returns {void} 无返回值。
   */
  Skip(run, reason) {
    if (!this.Enabled()) {
      return;
    }
    const contract = run.WorkflowSnapshot?.Preview;
    const now = this.clock();
    let msg = clipPreviewError(reason);
    if (msg === "") {
      msg = "工作区没有前端工程，已跳过预览";
    }
    let preview = new RunPreview({
      ID: PreviewID(run.ID),
      RunID: run.ID,
      ProjectID: run.WorkflowSnapshot?.ProjectID ?? "",
      Kind: contract ? contract.KindOrStatic() : "",
      Status: PreviewSkipped,
      SourcePath: contract?.SourcePath ?? "",
      EntryFile: contract ? contract.Index() : "",
      SPAFallback: contract?.SPAFallback ?? false,
      ErrorText: msg,
      CreatedAt: now,
      UpdatedAt: now,
    });
    const [existing, hasExisting] = this.repo.PreviewByRun(run.ID);
    if (hasExisting) {
      switch (existing.Status) {
        case PreviewReady:
        case PreviewSkipped:
        case PreviewDeleted:
        case PreviewDeleting:
        case PreviewExpired:
          return;
        default:
          break;
      }
      preview = new RunPreview({
        ...existing,
        Status: PreviewSkipped,
        ErrorText: msg,
        UploadTokenHash: "",
        ArchiveLeaseUntil: null,
        UpdatedAt: now,
      });
    }
    try {
      this.repo.PutPreview(preview);
    } catch (err) {
      console.log(`preview skip ${run.ID}: ${err.message}`);
      return;
    }
    try {
      this.repo.ClearRunWorkspaceCleanupHold(preview.RunID);
    } catch {
      // 忽略异常。
    }
    if (this.host != null) {
      this.host.CancelPreviewArchive(preview.RunID);
    }
    this.event(preview.RunID, "preview.skipped", msg);
  }

  /**
   * 将仍处于打开状态的预览标记为失败并解除工作区清理保护。
   * 使用场景：打包、上传、超时或 Runner 任务失败时调用。
   *
   * @param {RunPreview} preview 预览对象。
   * @param {Error | null} err 失败原因错误对象。
   * @returns {void} 无返回值。
   */
  Fail(preview, err) {
    if (
      err == null ||
      err === ErrPreviewBusy ||
      err.cause === ErrPreviewBusy ||
      err === ErrPreviewGone ||
      err.cause === ErrPreviewGone
    ) {
      return;
    }
    const msg = clipPreviewError(err.message);
    let ok;
    try {
      ok = this.repo.FailPreviewIfOpen(preview.ID, msg, this.clock());
    } catch (putErr) {
      console.log(`preview fail persist ${preview.ID}: ${putErr.message}`);
      return;
    }
    if (!ok) {
      return;
    }
    try {
      this.repo.ClearRunWorkspaceCleanupHold(preview.RunID);
    } catch {
      // 忽略异常。
    }
    this.event(preview.RunID, "preview.archive.failed", msg);
    if (this.host != null) {
      this.host.ReleaseWorkspace(preview.RunID);
    }
  }

  /**
   * 在契约路径校验不合法时直接写入一条失败态预览记录。
   *
   * @param {Object} run 运行对象。
   * @param {Object} contract 预览契约对象。
   * @param {Error} err 校验错误。
   * @returns {void} 无返回值。
   */
  failNew(run, contract, err) {
    const now = this.clock();
    const preview = new RunPreview({
      ID: PreviewID(run.ID),
      RunID: run.ID,
      ProjectID: run.WorkflowSnapshot.ProjectID,
      Kind: contract.KindOrStatic(),
      Status: PreviewFailed,
      SourcePath: contract.SourcePath,
      EntryFile: contract.Index(),
      ErrorText: clipPreviewError(err.message),
      CreatedAt: now,
      UpdatedAt: now,
    });
    try {
      this.repo.PutPreview(preview);
    } catch {
      // 忽略失败落库异常。
    }
    this.event(run.ID, "preview.archive.failed", preview.ErrorText);
  }

  /**
   * 处理远程 Runner 预览归档任务完成通知：就绪时释放工作区，失败时同步将预览置为失败态。
   * 使用场景：Runner 任务完成回调触发。
   *
   * @param {Object} task 完成的 Runner 任务对象（`domain.RunnerTask`）。
   * @returns {void} 无返回值。
   */
  OnArchiveTaskCompleted(task) {
    if (task.Action !== RunnerTaskActionArchivePreview) {
      return;
    }
    const [preview, ok] = this.repo.PreviewByRun(task.RunID);
    if (!ok) {
      return;
    }
    if (preview.Status === PreviewReady) {
      try {
        this.repo.ClearRunWorkspaceCleanupHold(preview.RunID);
      } catch {
        // 忽略异常。
      }
      if (this.host != null) {
        this.host.ReleaseWorkspace(preview.RunID);
      }
      return;
    }
    if (task.Status === RunnerTaskSuccess) {
      return;
    }
    this.Fail(preview, new Error((task.Error ?? "").trim()));
  }

  /**
   * 周期性对账：补做遗留的 `pending`/`archiving` 本地归档、标记超时归档失败并清理已过期的就绪预览。
   * 使用场景：后台定时 GC 循环调用。
   *
   * @returns {void} 无返回值。
   */
  Reconcile() {
    if (!this.Enabled()) {
      return;
    }
    const now = this.clock();
    for (const preview of this.repo.PreviewsByStatus(PreviewPending) ?? []) {
      this.reconcileOne(preview, now);
    }
    for (const preview of this.repo.PreviewsByStatus(PreviewArchiving) ?? []) {
      this.reconcileOne(preview, now);
    }
    for (const preview of this.repo.ExpiredReadyPreviews(now) ?? []) {
      this.expire(preview);
    }
    this.sweepOrphans(now);
  }

  /**
   * 对账单条未完成预览记录：检查运行是否存在、是否超时，以及本地模式是否可重新拉起归档。
   *
   * @param {RunPreview} preview 预览记录对象。
   * @param {Date} now 当前时间。
   * @returns {void} 无返回值。
   */
  reconcileOne(preview, now) {
    const [run, ok] = this.repo.Run(preview.RunID);
    if (!ok) {
      this.Fail(preview, new Error("run missing during preview reconcile"));
      return;
    }
    let timeoutAt = new Date(preview.CreatedAt.getTime() + this.cfg.FinalizationTimeout);
    if (preview.UploadExpiresAt != null && preview.UploadExpiresAt.getTime() < timeoutAt.getTime()) {
      timeoutAt = preview.UploadExpiresAt;
    }
    if (now.getTime() > timeoutAt.getTime()) {
      this.Fail(preview, new Error("preview finalization timed out"));
      return;
    }
    if ((preview.OwnerRunnerID ?? "") !== "" && run.ExecutionContext?.ExecutionMode === ExecutionModeRunner) {
      return;
    }
    if (this.host == null) {
      return;
    }
    const workspace = this.host.RunWorkspace(run.ID);
    try {
      this.ArchiveLocal(null, run, preview, workspace);
    } catch (err) {
      if (err === ErrPreviewBusy || err?.cause === ErrPreviewBusy || err === ErrPreviewGone || err?.cause === ErrPreviewGone) {
        return;
      }
      this.Fail(preview, err);
    }
  }

  /**
   * 将单条已过期预览置为过期态，并在无其他就绪预览共享同一存储键时删除底层归档块。
   *
   * @param {RunPreview} preview 过期预览记录。
   * @returns {void} 无返回值。
   */
  expire(preview) {
    preview.Status = PreviewDeleting;
    preview.UpdatedAt = this.clock();
    try {
      this.repo.PutPreview(preview);
    } catch {
      // 忽略中间状态写入失败。
    }
    if ((preview.StorageKey ?? "") !== "") {
      try {
        const n = this.repo.CountReadyStorageKey(preview.StorageKey);
        if (n === 0) {
          this.store.Delete(null, preview.StorageKey);
        }
      } catch {
        // 忽略存储删除失败。
      }
    }
    preview.Status = PreviewExpired;
    preview.StorageKey = "";
    try {
      this.repo.PutPreview(preview);
    } catch {
      // 忽略状态落库失败。
    }
    this.event(preview.RunID, "preview.expired", "preview bundle expired");
  }

  /**
   * 孤儿归档清扫钩子（当前为空实现）。
   *
   * @param {Date} now 当前时间。
   * @returns {void} 无返回值。
   */
  sweepOrphans(now) {
    void now;
  }

  /**
   * 为就绪预览签发一次性随机令牌会话并构造可公开访问的预览入口 URL。
   * 使用场景：前端点击「打开预览」时由 HTTP 接口调用。
   *
   * @param {RunPreview} preview 预览记录对象。
   * @param {Object | null} req 当前 HTTP 请求对象（用于推导默认公开协议与主机）。
   * @param {string} backendURL 可选后端代理目标地址。
   * @returns {[PreviewSession, string]} 二元组 `[session, publicURL]`。
   */
  CreateSession(preview, req, backendURL) {
    if (!preview.Serveable()) {
      throw new Error("preview is not ready");
    }
    if ((backendURL ?? "").trim() === "" && (preview.BackendURL ?? "").trim() !== "") {
      backendURL = preview.BackendURL.trim();
    }
    backendURL = NormalizePreviewBackendURL(backendURL);
    const [token, hash] = newOpaqueToken();
    const now = this.clock();
    let session = new PreviewSession({
      PreviewID: preview.ID,
      TokenHash: hash,
      BackendURL: backendURL,
      ExpiresAt: new Date(now.getTime() + this.cfg.SessionTTL),
      CreatedAt: now,
    });
    this.repo.PutPreviewSession(session);
    const [stored, ok] = this.repo.PreviewSessionByTokenHash(hash);
    if (ok) {
      session = stored;
    }
    try {
      this.repo.MarkPreviewAccessed(preview.ID, now);
    } catch {
      // 忽略访问时间更新失败。
    }
    return [session, this.PublicURL(token, req)];
  }

  /**
   * 规范化并更新预览记录的默认后端代理地址。
   * 使用场景：用户在预览面板配置后端地址时调用。
   *
   * @param {string} previewID 预览记录 ID。
   * @param {string} backendURL 新的后端地址字符串。
   * @returns {RunPreview} 更新后的预览记录对象。
   */
  SetPreviewBackend(previewID, backendURL) {
    const [preview, ok] = this.repo.Preview(previewID);
    if (!ok) {
      throw ErrPreviewNotFound;
    }
    const normalized = NormalizePreviewBackendURL(backendURL);
    this.repo.UpdatePreviewBackendURL(preview.ID, normalized);
    preview.BackendURL = normalized;
    return preview;
  }

  /**
   * 根据明文会话令牌查找有效的预览会话、就绪预览及关联运行记录。
   * 使用场景：预览网关鉴权校验。
   *
   * @param {string} token 明文 32 位十六进制会话令牌。
   * @returns {[PreviewSession, RunPreview, boolean]} 三元组 `[session, preview, ok]`。
   */
  LookupSession(token) {
    const hash = hashToken(token);
    const [session, ok] = this.repo.PreviewSessionByTokenHash(hash);
    if (!ok || !session.Live(this.clock())) {
      return [new PreviewSession(), new RunPreview(), false];
    }
    const [preview, previewOK] = this.repo.Preview(session.PreviewID);
    if (!previewOK || !preview.Serveable()) {
      return [new PreviewSession(), new RunPreview(), false];
    }
    const [, runOK] = this.repo.Run(preview.RunID);
    if (!runOK) {
      return [new PreviewSession(), new RunPreview(), false];
    }
    return [session, preview, true];
  }

  /**
   * 滑动续期预览会话并刷新预览最近访问时间。
   *
   * @param {PreviewSession} session 预览会话对象。
   * @returns {void} 无返回值。
   */
  RenewSession(session) {
    const now = this.clock();
    try {
      this.repo.TouchPreviewSession(session.ID, new Date(now.getTime() + this.cfg.SessionTTL), now);
    } catch {
      // 忽略异常。
    }
    try {
      this.repo.MarkPreviewAccessed(session.PreviewID, now);
    } catch {
      // 忽略异常。
    }
  }

  /**
   * 吊销指定 ID 的预览会话。
   *
   * @param {string} id 会话 ID。
   * @returns {void} 无返回值。
   */
  RevokeSession(id) {
    this.repo.RevokePreviewSession(id, this.clock());
  }

  /**
   * 删除预览记录并在无其他就绪预览复用同一存储键时删除底层归档对象。
   *
   * @param {RunPreview} preview 预览记录对象。
   * @returns {void} 无返回值。
   */
  DeletePreview(preview) {
    preview.Status = PreviewDeleting;
    this.repo.PutPreview(preview);
    if ((preview.StorageKey ?? "") !== "") {
      try {
        const n = this.repo.CountReadyStorageKey(preview.StorageKey);
        if (n === 0) {
          this.store.Delete(null, preview.StorageKey);
        }
      } catch {
        // 忽略存储删除失败。
      }
    }
    this.repo.DeletePreview(preview.ID);
    this.event(preview.RunID, "preview.deleted", "preview deleted");
  }

  /**
   * 删除指定运行关联的预览（若存在），并取消在途归档与释放清理保护。
   *
   * @param {string} runID 运行 ID。
   * @returns {void} 无返回值。
   */
  DeleteForRun(runID) {
    if (!this.Enabled()) {
      return;
    }
    const [preview, ok] = this.repo.PreviewByRun(runID);
    if (!ok) {
      return;
    }
    if (this.host != null) {
      this.host.CancelPreviewArchive(runID);
    }
    try {
      this.repo.ClearRunWorkspaceCleanupHold(runID);
    } catch {
      // 忽略异常。
    }
    this.DeletePreview(preview);
  }

  /**
   * 拼装指定会话令牌对应的完整公开预览访问 URL。
   *
   * @param {string} token 会话令牌。
   * @param {Object | null} req 可选 HTTP 请求对象。
   * @returns {string} 完整公开 URL（末尾带 `/`）。
   */
  PublicURL(token, req) {
    const [scheme, host] = this.publicOrigin(req);
    return scheme + "://" + host + PreviewBasePath(token) + "/";
  }

  /**
   * 根据配置与请求头推导公开预览访问的协议与主机名。
   *
   * @param {Object | null} req 可选 HTTP 请求对象。
   * @returns {[string, string]} 二元组 `[scheme, host]`。
   */
  publicOrigin(req) {
    let scheme = this.cfg.PublicScheme || "https";
    if (req != null) {
      const proto = (req.Header?.Get("X-Forwarded-Proto") ?? "").trim();
      if (proto !== "") {
        scheme = proto.split(",")[0].trim();
      } else if (req.TLS == null) {
        scheme = "http";
      }
    }
    let host = (this.cfg.PublicHost ?? "").trim();
    if (host === "" && req != null) {
      host = req.Host ?? "";
    }
    if (host === "") {
      host = "127.0.0.1";
    }
    return [scheme, host];
  }

  /**
   * 向宿主运行时间线追加预览生命周期事件。
   *
   * @param {string} runID 运行 ID。
   * @param {string} typ 事件类型名。
   * @param {string} msg 事件说明消息。
   * @returns {void} 无返回值。
   */
  event(runID, typ, msg) {
    if (this.host != null) {
      this.host.AppendRunEvent(runID, typ, msg);
    }
  }
}

/**
 * 创建新的预览服务实例；未传入 `store` 时默认装配基于数据库的 `DBStore`。
 * 使用场景：控制面启动初始化预览服务。
 *
 * @param {Object} st 预览仓储实例（`Repository`）。
 * @param {Object | null} store 可选归档存储实现（`Store`）。
 * @param {Config} cfg 预览策略配置。
 * @returns {Service} 新的 `Service` 实例。
 */
function NewService(st, store, cfg) {
  if (store == null) {
    store = NewDBStore(st);
  }
  return new Service({ repo: st, store, cfg, now: utcNow });
}

/**
 * 判断本地工作区中预览契约指向的入口文件是否已存在。
 *
 * @param {string} workspace 工作区路径。
 * @param {Object | null} contract 预览契约对象。
 * @returns {boolean} 入口文件是否存在。
 */
function previewEntryExists(workspace, contract) {
  if ((workspace ?? "").trim() === "" || contract == null) {
    return false;
  }
  let source;
  let index;
  try {
    source = SanitizeRelPath(contract.SourceOrDist());
    index = SanitizeRelPath(contract.Index());
  } catch {
    return false;
  }
  return fs.existsSync(path.join(workspace, ...source.split("/"), ...index.split("/")));
}

/**
 * 生成 16 字节随机十六进制不透明令牌及其 SHA-256 哈希。
 *
 * @returns {[string, string]} 二元组 `[plainToken, sha256Hash]`。
 */
function newOpaqueToken() {
  const plain = crypto.randomBytes(16).toString("hex");
  return [plain, hashToken(plain)];
}

/**
 * 计算明文令牌的 SHA-256 小写十六进制摘要。
 *
 * @param {string} plain 明文令牌。
 * @returns {string} SHA-256 十六进制字符串。
 */
function hashToken(plain) {
  return crypto.createHash("sha256").update(plain ?? "", "utf8").digest("hex");
}

/**
 * 比较明文令牌哈希与存储哈希是否一致。
 *
 * @param {string} plain 明文令牌。
 * @param {string} hash 已存储哈希。
 * @returns {boolean} 是否匹配。
 */
function tokenHashEqual(plain, hash) {
  return hashToken(plain) === hash;
}

/**
 * 裁剪预览错误信息至最多 800 字节。
 *
 * @param {string} msg 原始错误信息。
 * @returns {string} 裁剪后的文本。
 */
function clipPreviewError(msg) {
  const trimmed = (msg ?? "").trim();
  const buf = Buffer.from(trimmed, "utf8");
  if (buf.length > 800) {
    return buf.subarray(0, 800).toString("utf8");
  }
  return trimmed;
}

module.exports = {
  Service,
  NewService,
};
