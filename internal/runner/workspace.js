// workspace.js —— 对应 Go 文件：internal/runner/workspace.go
//
// 文件作用与职责边界：
// 实现 Runner 侧工作区控制请求的统一路由分发与本地文件系统 / Git 只读与受控写入能力，
// 包括侧栏浏览器、目录树浏览、文本文件与 Git 历史 Blob 预览、全文搜索、Git 状态/Diff/日志/提交文件查询、
// 检查点恢复与快照、工件恢复、交互终端、受围栏保护的文件保存以及安全路径越界/敏感文件防护。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(d *Daemon) ...` 跨文件方法挂载在 `Daemon.prototype`（`daemon.js` 待翻译）；
// - Go 的 `defer` 译为 `try ... finally`；
// - Go 的 `(val, error)` / `(val1, val2, error)` 译为成功返回值（或二元组）、失败 `throw err`；
// - Go 的 `(val, bool)` / `(path, label, ok)` / `(changes, warning)` 译为对应定长数组元组；
// - Go 的 `exec.CommandContext(ctx, "git", ...)` 译为 `child_process.spawnSync("git", ..., { timeout })`；
// - Go 的 `map[string]bool` 译为普通对象 `{}`；`time.Time` 译为 `Date`（零值 `null`）。

"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const { RunnerWorkspaceLayoutShared } = require("../domain/observability.js");
const { RunKindWorkspace } = require("../domain/run.js");
const {
  RunnerWorkspaceOperationCheckpointStatus,
  RunnerWorkspaceOperationCheckpointExport,
  RunnerWorkspaceOperationCheckpointCommit,
  RunnerWorkspaceOperationArtifacts,
  RunnerWorkspaceOperationCheckpoint,
  RunnerWorkspaceOperationRestore,
  RunnerWorkspaceOperationPrepare,
  RunnerWorkspaceOperationPreparationStatus,
  RunnerWorkspaceOperationPreparationRecord,
  RunnerWorkspaceOperationTerminal,
  RunnerWorkspaceOperationWrite,
  RunnerWorkspaceOperationInfo,
  RunnerWorkspaceOperationTree,
  RunnerWorkspaceOperationFile,
  RunnerWorkspaceOperationDiff,
  RunnerWorkspaceOperationSearch,
  RunnerWorkspaceOperationLog,
  RunnerWorkspaceOperationCommit,
  RunnerWorkspaceOperationBrowser,
  RunnerWorkspaceOperationCheckouts,
  RunnerWorkspaceOperationLoginModels,
  RunnerWorkspaceOperationSSHHostKeyProbe,
  RunnerWorkspaceOperationConversationCLI,
  IsWorkspaceCheckpointTransferOperation,
  RunnerWorkspaceResponse,
  BrowserState,
} = require("../domain/runner_workspace.js");
const { Checkouts } = require("../gitwork/checkouts.js");
const { ProbeSSHHostPublicKey } = require("../gitwork/ssh_host_probe.js");
const { WithSSHKnownHosts } = require("../gitwork/ssh_known_hosts.js");
const { BrowserEnabled, EnsureSandboxBrowser, BrowserRunning } = require("../runtime/browser.js");
const { HandleBrowser } = require("../runtime/browser_view.js");
const { RestoreMissingWorkspaceArtifacts } = require("../runtime/workspace_artifacts.js");
const {
  WorkspaceDirHasContent,
  RestoreWorkspaceCheckpoint,
  CreateWorkspaceCheckpointContext,
} = require("../runtime/workspace_checkpoint.js");
const { WorkspaceCheckpointStatus } = require("../runtime/workspace_checkpoint_transfer.js");
const { WriteWorkspaceFile, WorkspaceContentSHA } = require("../runtime/workspace_edit.js");
const { Daemon } = require("./daemon.js"); // 待翻译
const {
  isWorkspaceBusyError,
  workspaceBusyResponse,
  workspaceTerminalActiveResponse,
} = require("./workspace_edit_gate.js");

const runnerWorkspaceTreeLimit = 50000;
const runnerWorkspaceFileLimit = 1024 * 1024;

/**
 * 工作区目录树条目（对应 Go `runnerWorkspaceEntry` 结构体）。
 */
class runnerWorkspaceEntry {
  /**
   * 创建工作区目录树条目，按 Go 零值初始化字段。
   *
   * @param {Partial<runnerWorkspaceEntry>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 相对工作区根目录的正斜杠路径。 */
    this.Path = init.Path ?? "";
    /** @type {string} 文件或目录名称。 */
    this.Name = init.Name ?? "";
    /** @type {string} 条目类型（`"file"` 或 `"directory"`）。 */
    this.Type = init.Type ?? "";
    /** @type {number} 文件字节大小。 */
    this.Size = init.Size ?? 0;
    /** @type {Date | null} 最后修改时间。 */
    this.Modified = init.Modified ?? null;
  }
}

/**
 * 工作区 Git 变更条目（对应 Go `runnerWorkspaceChange` 结构体）。
 */
class runnerWorkspaceChange {
  /**
   * 创建 Git 变更条目，按 Go 零值初始化字段。
   *
   * @param {Partial<runnerWorkspaceChange>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 相对工作区根目录的变更文件路径。 */
    this.Path = init.Path ?? "";
    /** @type {string} 所属仓库显示名称。 */
    this.Repository = init.Repository ?? "";
    /** @type {string} Git 暂存区状态字符（porcelain v1 第 1 位）。 */
    this.Index = init.Index ?? "";
    /** @type {string} Git 工作树状态字符（porcelain v1 第 2 位）。 */
    this.Worktree = init.Worktree ?? "";
  }
}

/**
 * 工作区全文搜索命中结果（对应 Go `runnerWorkspaceSearchResult` 结构体）。
 */
class runnerWorkspaceSearchResult {
  /**
   * 创建全文搜索结果项，按 Go 零值初始化字段。
   *
   * @param {Partial<runnerWorkspaceSearchResult>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 命中文件的相对路径。 */
    this.Path = init.Path ?? "";
    /** @type {number} 命中行号（从 1 开始）。 */
    this.Line = init.Line ?? 0;
    /** @type {string} 命中行裁剪后的预览文本。 */
    this.Preview = init.Preview ?? "";
  }
}

/**
 * 工作区 Git 提交摘要（对应 Go `runnerWorkspaceCommit` 结构体）。
 */
class runnerWorkspaceCommit {
  /**
   * 创建提交摘要实例，按 Go 零值初始化字段。
   *
   * @param {Partial<runnerWorkspaceCommit>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 提交完整哈希。 */
    this.ID = init.ID ?? "";
    /** @type {string[]} 父提交哈希列表。 */
    this.ParentIDs = init.ParentIDs ?? [];
    /** @type {string} 提交主题消息。 */
    this.Message = init.Message ?? "";
    /** @type {string} 作者名称。 */
    this.Author = init.Author ?? "";
    /** @type {number} 提交时间戳（毫秒）。 */
    this.Timestamp = init.Timestamp ?? 0;
  }
}

/**
 * 单次 Git 提交中变更的文件项（对应 Go `runnerWorkspaceCommitFile` 结构体）。
 */
class runnerWorkspaceCommitFile {
  /**
   * 创建提交文件项，按 Go 零值初始化字段。
   *
   * @param {Partial<runnerWorkspaceCommitFile>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 相对工作区根目录的文件路径。 */
    this.Path = init.Path ?? "";
    /** @type {string} Git 变更状态首字母（如 `A`/`M`/`D`）。 */
    this.Status = init.Status ?? "";
  }
}

const runnerWorkspaceLogLimit = 80;

const runnerBrowserReads = { "": true, status: true, frame: true };

/**
 * 在 Run 的共享沙箱（即其 Agent 执行所在沙箱）中启动内置浏览器；若无法启动则返回中文原因说明。
 * 使用场景：侧栏浏览器请求带有 `Ensure=true` 且当前尚未运行浏览器时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区浏览器请求。
 * @returns {string} 成功启动返回空字符串 `""`，否则返回失败原因说明。
 */
Daemon.prototype.ensureRunnerBrowser = function ensureRunnerBrowser(ctx, request) {
  if (!BrowserEnabled()) {
    return "平台已关闭 Agent 浏览器";
  }
  let root;
  try {
    root = this.runnerWorkspaceRoot(request);
  } catch (err) {
    return "无法定位任务工作区：" + (err.message || err);
  }
  try {
    const info = fs.statSync(root);
    if (!info.isDirectory()) {
      return "任务工作区不在这台执行机上或已被回收；阶段 Agent 下次执行时会自动准备浏览器";
    }
  } catch (_) {
    return "任务工作区不在这台执行机上或已被回收；阶段 Agent 下次执行时会自动准备浏览器";
  }
  let task;
  try {
    task = this.workspaceSandboxTask(root, request);
  } catch (err) {
    return "执行机无法打开该任务的沙箱：" + (err.message || err);
  }
  let sandbox;
  let release;
  try {
    [sandbox, release] = this.acquireTaskSandbox(ctx, task);
  } catch (err) {
    return "执行机无法打开该任务的沙箱：" + (err.message || err);
  }
  try {
    if (EnsureSandboxBrowser(ctx, sandbox, root, request.RunID, null) === null) {
      return "Agent 浏览器启动失败：当前运行环境不支持，或 Chromium 不可用";
    }
    return "";
  } finally {
    release();
  }
};

/**
 * 处理侧栏浏览器控制请求。该操作不需要定位工作区根目录或获取读写围栏，
 * 因此在 `readRunnerWorkspace` 中优先分发。
 * 使用场景：响应 `RunnerWorkspaceOperationBrowser` 请求。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区浏览器请求。
 * @returns {import("../domain/runner_workspace.js").RunnerWorkspaceResponse} 浏览器状态或错误响应。
 */
Daemon.prototype.handleRunnerWorkspaceBrowser = function handleRunnerWorkspaceBrowser(ctx, request) {
  if (request.Browser === null || request.Browser === undefined) {
    return new RunnerWorkspaceResponse({ Status: 400, Error: "invalid browser request" });
  }
  if (request.Browser.Ensure && !BrowserRunning(ctx, request.RunID)) {
    const reason = this.ensureRunnerBrowser(ctx, request);
    if (reason !== "") {
      return runnerWorkspacePayload(new BrowserState({ Reason: reason }));
    }
  }
  if (!runnerBrowserReads[request.Browser.Operation]) {
    this.touchRunSandboxes(request.RunID);
  }
  try {
    const state = HandleBrowser(ctx, request.RunID, request.Browser);
    return runnerWorkspacePayload(state);
  } catch (err) {
    return new RunnerWorkspaceResponse({ Status: 409, Error: err.message || String(err) });
  }
};

/**
 * 统一分发并处理来自控制面的工作区请求（含会话 CLI、模型列表、SSH 主机公钥探测、
 * 侧栏浏览器、检查点传输与恢复、工作区准备、交互终端、文件保存及各类只读浏览/Git 查询）。
 * 使用场景：控制信道收到工作区 RPC 请求时由 `control.js` 调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区操作请求。
 * @returns {import("../domain/runner_workspace.js").RunnerWorkspaceResponse} 序列化后的工作区响应。
 */
Daemon.prototype.readRunnerWorkspace = function readRunnerWorkspace(ctx, request) {
  this.updateMu.RLock();
  try {
    if (this.updateReady.Load()) {
      return new RunnerWorkspaceResponse({ Status: 409, Error: "Runner 即将重启，请稍后重试" });
    }
    ctx = this.withDockerRunnerHelperWait(ctx);
    ctx = WithSSHKnownHosts(ctx, request.GitSSHKnownHosts);
    if (request.Operation === RunnerWorkspaceOperationConversationCLI) {
      return this.conversationProcess(ctx, request);
    }
    if (request.Operation === RunnerWorkspaceOperationLoginModels) {
      return this.runnerLoginModels(ctx, request.ModelProvider);
    }
    if (request.Operation === RunnerWorkspaceOperationSSHHostKeyProbe) {
      try {
        const key = ProbeSSHHostPublicKey(ctx, request.SSHHostKeyAddress, net.createConnection);
        return runnerWorkspacePayload(key);
      } catch (err) {
        return new RunnerWorkspaceResponse({ Status: 502, Error: err.message || String(err) });
      }
    }
    if (request.Operation === RunnerWorkspaceOperationBrowser) {
      return this.handleRunnerWorkspaceBrowser(ctx, request);
    }
    let root;
    try {
      root = this.runnerWorkspaceRoot(request);
    } catch (err) {
      return runnerWorkspaceError(err);
    }
    if (request.Operation === RunnerWorkspaceOperationCheckpointStatus) {
      const gate = this.requestGate(request);
      if (!gate.TryLock()) {
        return workspaceBusyResponse("workspace is still in use");
      }
      try {
        return WorkspaceCheckpointStatus(root);
      } finally {
        gate.Unlock();
      }
    }
    if (IsWorkspaceCheckpointTransferOperation(request.Operation)) {
      if (
        request.Operation === RunnerWorkspaceOperationCheckpointExport ||
        request.Operation === RunnerWorkspaceOperationCheckpointCommit
      ) {
        if (this.workspaceTerminals.HasRunScope(request.RunID)) {
          return workspaceTerminalActiveResponse("workspace terminal is still active");
        }
        const gate = this.requestGate(request);
        if (!gate.TryLock()) {
          return workspaceBusyResponse("workspace is still in use");
        }
        try {
          if (request.Operation === RunnerWorkspaceOperationCheckpointCommit) {
            try {
              const hasContent = WorkspaceDirHasContent(root);
              if (!hasContent) {
                this.closeRunSandboxes(ctx, request.RunID);
              }
            } catch (_) {
              // 目录内容检查出错时跳过关闭沙箱
            }
          }
          return this.checkpointTransfers.Handle(ctx, root, request);
        } finally {
          gate.Unlock();
        }
      }
      return this.checkpointTransfers.Handle(ctx, root, request);
    }
    if (
      (request.Operation === RunnerWorkspaceOperationRestore ||
        request.Operation === RunnerWorkspaceOperationCheckpoint) &&
      this.workspaceTerminals.HasRunScope(request.RunID)
    ) {
      return workspaceTerminalActiveResponse("workspace terminal is still active");
    }
    if (request.Operation === RunnerWorkspaceOperationRestore) {
      const gate = this.requestGate(request);
      if (!gate.TryLock()) {
        return workspaceBusyResponse("workspace is still in use");
      }
      try {
        try {
          const hasContent = WorkspaceDirHasContent(root);
          if (!hasContent) {
            this.closeRunSandboxes(ctx, request.RunID);
          }
        } catch (_) {
          // 忽略目录内容检查错误
        }
        try {
          RestoreWorkspaceCheckpoint(root, request.Checkpoint);
        } catch (err) {
          return runnerWorkspaceError(err);
        }
        return runnerWorkspacePayload({ restored: true });
      } finally {
        gate.Unlock();
      }
    }
    if (request.Operation === RunnerWorkspaceOperationPrepare) {
      return this.prepareRunnerWorkspace(ctx, root, request);
    }
    try {
      const info = fs.statSync(root);
      if (!info.isDirectory()) {
        return runnerWorkspaceError(new Error("workspace is not a directory"));
      }
    } catch (statErr) {
      return runnerWorkspaceError(statErr);
    }

    if (request.Operation === RunnerWorkspaceOperationPreparationRecord) {
      return this.recordRunnerWorkspacePreparation(ctx, root, request);
    }
    if (request.Operation === RunnerWorkspaceOperationPreparationStatus) {
      return runnerWorkspacePayload(this.runnerWorkspacePreparationStatus(ctx, root, request));
    }

    const liveWorkspace =
      request.RunKind === RunKindWorkspace &&
      (request.RunStatus === "running" || request.RunStatus === "waiting");
    // IDE 中的人工编辑仅与运行中的 Agent 任务共享工作区（读围栏）；
    // 准备、恢复与快照持有独占写围栏，仍会互斥拦截编辑操作。
    const concurrentEdit = Boolean(request.ConcurrentEdit) && !liveWorkspace;
    const workspaceWrite = liveWorkspace || concurrentEdit;

    switch (request.Operation) {
      case RunnerWorkspaceOperationArtifacts: {
        let rLocked = false;
        let wLocked = false;
        const gate = this.requestGate(request);
        if (concurrentEdit) {
          if (!gate.TryRLock()) {
            return workspaceBusyResponse("workspace is still in use");
          }
          rLocked = true;
        }
        try {
          if (!workspaceWrite) {
            if (!gate.TryLock()) {
              return workspaceBusyResponse("workspace is still in use");
            }
            wLocked = true;
          }
          try {
            if (!workspaceWrite && (request.RunStatus === "running" || request.RunStatus === "queued")) {
              return new RunnerWorkspaceResponse({
                Status: 409,
                Error: "run must be stopped before restoring archived outputs",
              });
            }
            let restored;
            try {
              restored = RestoreMissingWorkspaceArtifacts(root, request.ArtifactFiles);
            } catch (err) {
              return runnerWorkspaceError(err);
            }
            return runnerWorkspacePayload({ restoredArtifacts: restored });
          } finally {
            if (wLocked) {
              gate.Unlock();
            }
          }
        } finally {
          if (rLocked) {
            gate.RUnlock();
          }
        }
      }
      case RunnerWorkspaceOperationCheckpoint: {
        const gate = this.requestGate(request);
        if (!gate.TryLock()) {
          return workspaceBusyResponse("workspace is still in use");
        }
        try {
          let archive;
          try {
            archive = CreateWorkspaceCheckpointContext(ctx, root);
          } catch (err) {
            return runnerWorkspaceError(err);
          }
          return runnerWorkspacePayload({ checkpoint: archive });
        } finally {
          gate.Unlock();
        }
      }
      case RunnerWorkspaceOperationTerminal: {
        if (request.Terminal === null || request.Terminal === undefined || request.TerminalOwner <= 0) {
          return new RunnerWorkspaceResponse({ Status: 400, Error: "invalid terminal request" });
        }
        const scope = `${request.RunID}:${request.TerminalOwner}`;
        if (request.Terminal.Operation === "close-all") {
          this.workspaceTerminals.CloseScope(scope);
          return runnerWorkspacePayload({ ok: true });
        }
        if (
          !workspaceWrite &&
          request.RunStatus !== "waiting" &&
          request.RunStatus !== "succeeded" &&
          request.RunStatus !== "failed" &&
          request.RunStatus !== "cancelled"
        ) {
          return new RunnerWorkspaceResponse({ Status: 409, Error: "stop execution before editing" });
        }
        try {
          const result = this.handleRunnerWorkspaceTerminal(ctx, root, scope, request, workspaceWrite);
          return runnerWorkspacePayload(result);
        } catch (err) {
          if (isWorkspaceBusyError(err)) {
            return workspaceBusyResponse(err.message || String(err));
          }
          return new RunnerWorkspaceResponse({ Status: 409, Error: err.message || String(err) });
        }
      }
      case RunnerWorkspaceOperationWrite: {
        // 同一用户在自己的终端持有围栏期间仍可保存文件
        const scope = `${request.RunID}:${request.TerminalOwner}`;
        const ownTerminal = request.TerminalOwner > 0 && this.workspaceTerminals.HasScope(scope);
        const gate = this.requestGate(request);
        let rLocked = false;
        let wLocked = false;
        if (concurrentEdit && !ownTerminal) {
          if (!gate.TryRLock()) {
            return workspaceBusyResponse("workspace is being prepared, restored or saved");
          }
          rLocked = true;
        }
        try {
          if (!workspaceWrite && !ownTerminal) {
            if (!gate.TryLock()) {
              return workspaceBusyResponse("execution is still stopping");
            }
            wLocked = true;
          }
          try {
            if (
              !workspaceWrite &&
              request.RunStatus !== "waiting" &&
              request.RunStatus !== "succeeded" &&
              request.RunStatus !== "failed" &&
              request.RunStatus !== "cancelled"
            ) {
              return new RunnerWorkspaceResponse({ Status: 409, Error: "run must be paused before editing" });
            }
            for (const id of this.activeTaskIDs()) {
              if (!workspaceWrite && id.includes(request.RunID)) {
                return workspaceBusyResponse("execution is still stopping");
              }
            }
            try {
              const sha = WriteWorkspaceFile(root, request.Path, request.Content, request.ExpectedSHA256);
              return runnerWorkspacePayload({ sha256: sha });
            } catch (err) {
              return new RunnerWorkspaceResponse({ Status: 409, Error: err.message || String(err) });
            }
          } finally {
            if (wLocked) {
              gate.Unlock();
            }
          }
        } finally {
          if (rLocked) {
            gate.RUnlock();
          }
        }
      }
      case RunnerWorkspaceOperationInfo: {
        const [changes, warning] = runnerCollectWorkspaceChanges(ctx, root, request.Repositories);
        const payload = {
          available: true,
          readOnly: true,
          runStatus: request.RunStatus,
          changes,
          repositories: runnerCollectWorkspaceGitRepositories(root, request.Repositories),
          warning,
        };
        return runnerWorkspacePayload(payload);
      }
      case RunnerWorkspaceOperationCheckouts: {
        return runnerWorkspacePayload({ checkouts: Checkouts(ctx, root) });
      }
      case RunnerWorkspaceOperationTree: {
        try {
          const [entries, truncated] = runnerReadWorkspaceTree(root, request.Path);
          return runnerWorkspacePayload({ entries, truncated });
        } catch (readErr) {
          return runnerWorkspaceError(readErr);
        }
      }
      case RunnerWorkspaceOperationFile: {
        if (String(request.Path || "").trim() === "") {
          return new RunnerWorkspaceResponse({ Error: "path is required", Status: 400 });
        }
        if (String(request.Ref || "").trim() !== "") {
          try {
            const [content, size] = runnerReadWorkspaceGitBlob(ctx, root, request.Repositories, request.Path, request.Ref);
            return runnerWorkspacePayload({
              path: request.Path.split(path.sep).join("/"),
              content,
              size,
              ref: request.Ref,
            });
          } catch (readErr) {
            return runnerWorkspaceError(readErr);
          }
        }
        try {
          const [content, size] = runnerReadWorkspaceFile(root, request.Path);
          return runnerWorkspacePayload({
            path: request.Path.split(path.sep).join("/"),
            content,
            size,
            sha256: WorkspaceContentSHA(content),
          });
        } catch (readErr) {
          return runnerWorkspaceError(readErr);
        }
      }
      case RunnerWorkspaceOperationLog: {
        try {
          const logData = runnerCollectWorkspaceLog(ctx, root, request.Repositories, request.Path);
          return runnerWorkspacePayload(logData);
        } catch (readErr) {
          return runnerWorkspaceError(readErr);
        }
      }
      case RunnerWorkspaceOperationCommit: {
        try {
          const files = runnerCollectWorkspaceCommitFiles(ctx, root, request.Repositories, request.Path, request.Ref);
          return runnerWorkspacePayload({ id: String(request.Ref || "").trim(), files });
        } catch (readErr) {
          return runnerWorkspaceError(readErr);
        }
      }
      case RunnerWorkspaceOperationDiff: {
        let diff;
        let truncated;
        try {
          [diff, truncated] = runnerReadWorkspaceDiff(ctx, root, request.Repositories, request.Path);
        } catch (readErr) {
          return runnerWorkspaceError(readErr);
        }
        if (String(request.Path || "").trim() === "") {
          return runnerWorkspacePayload({ diff, truncated });
        }
        let original;
        let originalTruncated;
        try {
          [original, originalTruncated] = runnerReadWorkspaceBaseFile(ctx, root, request.Repositories, request.Path);
        } catch (readErr) {
          return runnerWorkspaceError(readErr);
        }
        let modified;
        try {
          [modified] = runnerReadWorkspaceFile(root, request.Path);
        } catch (readErr) {
          return runnerWorkspaceError(readErr);
        }
        return runnerWorkspacePayload({
          diff,
          original,
          modified,
          truncated: truncated || originalTruncated,
        });
      }
      case RunnerWorkspaceOperationSearch: {
        if (Array.from(String(request.Query || "").trim()).length < 2) {
          return new RunnerWorkspaceResponse({ Error: "q must contain at least 2 characters", Status: 400 });
        }
        try {
          const [results, truncated] = runnerSearchWorkspace(ctx, root, request.Query);
          return runnerWorkspacePayload({ results, truncated });
        } catch (readErr) {
          return runnerWorkspaceError(readErr);
        }
      }
      default:
        return new RunnerWorkspaceResponse({ Error: "unsupported workspace operation", Status: 400 });
    }
  } finally {
    this.updateMu.RUnlock();
  }
};

/**
 * 解析并校验工作区请求对应的本机根目录路径，防止 `RunID` / `WorkspaceRunID` 逃逸出 Runner 默认工作区根目录。
 * 使用场景：工作区请求分发、浏览器启动与会话进程定位共享工作区时调用。
 *
 * @param {import("../domain/runner_workspace.js").RunnerWorkspaceRequest} request 工作区操作请求。
 * @returns {string} 校验通过的工作区根目录绝对路径；参数非法或路径越界时抛出 `Error`。
 */
Daemon.prototype.runnerWorkspaceRoot = function runnerWorkspaceRoot(request) {
  const runID = String(request.RunID || "").trim();
  if (runID === "" || runID === "." || runID === ".." || safeWorkspaceComponent(runID) !== runID) {
    throw new Error("invalid run id");
  }
  const root = path.resolve(this.cfg.DefaultWorkspaceRoot);
  let ownerID = runID;
  if (request.WorkspaceLayout === RunnerWorkspaceLayoutShared && request.WorkspaceRunID !== "") {
    ownerID = String(request.WorkspaceRunID || "").trim();
    if (ownerID === "" || ownerID === "." || ownerID === ".." || safeWorkspaceComponent(ownerID) !== ownerID) {
      throw new Error("invalid workspace owner run id");
    }
  }
  let target = path.join(root, "runs", ownerID);
  if (request.WorkspaceLayout === RunnerWorkspaceLayoutShared) {
    target = path.join(target, "workspace");
  }
  const rel = path.relative(root, target);
  if (rel === "" || rel === "." || rel === ".." || rel.startsWith(".." + path.sep)) {
    throw new Error("workspace escapes runner root");
  }
  return target;
};

/**
 * 将路径段字符串中的非法字符替换为 `_`，仅保留字母、数字、`-`、`_` 与 `.`。
 * 使用场景：校验 `RunID` / `WorkspaceRunID` 是否为安全路径段。
 *
 * @param {string} value 原始路径段字符串。
 * @returns {string} 净化后的安全路径段。
 */
function safeWorkspaceComponent(value) {
  let out = "";
  for (const ch of String(value || "").trim()) {
    if (
      (ch >= "a" && ch <= "z") ||
      (ch >= "A" && ch <= "Z") ||
      (ch >= "0" && ch <= "9") ||
      ch === "-" ||
      ch === "_" ||
      ch === "."
    ) {
      out += ch;
    } else {
      out += "_";
    }
  }
  return out;
}

/**
 * 将任意可序列化负载编码为 JSON 并封装为 HTTP 200 的 `RunnerWorkspaceResponse`。
 * 使用场景：各类工作区操作成功返回数据给控制面时调用。
 *
 * @param {unknown} value 待序列化的响应载荷对象。
 * @returns {import("../domain/runner_workspace.js").RunnerWorkspaceResponse} 成功响应（序列化失败时返回 500 响应）。
 */
function runnerWorkspacePayload(value) {
  try {
    const payload = JSON.stringify(value);
    return new RunnerWorkspaceResponse({ Payload: payload, Status: 200 });
  } catch (err) {
    return new RunnerWorkspaceResponse({ Error: err.message || String(err), Status: 500 });
  }
}

/**
 * 将错误对象转换为标准工作区错误响应：文件不存在（`ENOENT`）映射为 404，其余映射为 400。
 * 使用场景：工作区路径校验、文件读取或准备失败时统一构建错误响应。
 *
 * @param {Error & { code?: string }} err 捕获到的错误对象。
 * @returns {import("../domain/runner_workspace.js").RunnerWorkspaceResponse} 400 或 404 错误响应。
 */
function runnerWorkspaceError(err) {
  let status = 400;
  if (err && err.code === "ENOENT") {
    status = 404;
  }
  return new RunnerWorkspaceResponse({ Error: err ? err.message || String(err) : "", Status: status });
}

/**
 * 解析并安全校验工作区内的相对路径：拒绝空字节、绝对路径、上级逃逸、敏感路径与符号链接，
 * 并通过真实路径解析二次确认目标严格位于工作区根目录之内。
 * 使用场景：目录树浏览、文本文件读取、Diff 与基线文件查询前校验路径。
 *
 * @param {string} root 工作区根目录绝对路径。
 * @param {string} raw 用户传入的原始相对路径。
 * @param {boolean} wantDir 为 `true` 时要求目标为目录，为 `false` 时要求目标为普通文件。
 * @returns {[string, string]} 返回 `[target, relSlash]` 二元组（绝对路径与正斜杠相对路径）；不合法或不可访问时抛出 `Error`。
 */
function runnerResolveWorkspacePath(root, raw, wantDir) {
  raw = String(raw || "").trim();
  if (raw.includes("\x00") || path.isAbsolute(raw)) {
    throw new Error("invalid workspace path");
  }
  let rel = path.normalize(raw.split("/").join(path.sep));
  if (rel === ".") {
    rel = "";
  }
  const relSlash = rel.split(path.sep).join("/");
  if (rel === ".." || rel.startsWith(".." + path.sep) || runnerWorkspacePathSensitive(relSlash)) {
    throw new Error("workspace path is not accessible");
  }
  const target = path.join(root, rel);
  const info = fs.lstatSync(target);
  if (info.isSymbolicLink()) {
    throw new Error("symbolic links are not accessible");
  }
  if (wantDir && !info.isDirectory()) {
    throw new Error("workspace path is not a directory");
  }
  if (!wantDir && !info.isFile()) {
    throw new Error("workspace path is not a regular file");
  }
  const resolvedRoot = fs.realpathSync(root);
  const resolvedTarget = fs.realpathSync(target);
  const contained = path.relative(resolvedRoot, resolvedTarget);
  if (contained === ".." || contained.startsWith(".." + path.sep)) {
    throw new Error("workspace path escapes its root");
  }
  return [target, relSlash];
}

/**
 * 判断工作区相对路径是否命中敏感目录或敏感文件（如 `.git`、`.agentflow`、`.ssh`、密钥文件及非 `.example` 的 `.env` 文件）。
 * 使用场景：路径解析、目录树遍历、Git 变更与提交文件过滤时屏蔽敏感内容。
 *
 * @param {string} rel 相对工作区根目录的路径。
 * @returns {boolean} 若路径包含敏感片段则返回 `true`。
 */
function runnerWorkspacePathSensitive(rel) {
  const parts = String(rel || "").split(path.sep).join("/").toLowerCase().split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    switch (part) {
      case ".git":
      case ".agentflow":
      case ".ssh":
      case ".gnupg":
      case ".netrc":
      case ".npmrc":
      case "id_rsa":
      case "id_ed25519":
        return true;
      case "private-home":
      case "runtime":
        if (i > 0 && parts[i - 1] === ".agentflow") {
          return true;
        }
        break;
      default:
        break;
    }
    if (part === ".env" || (part.startsWith(".env.") && !part.endsWith(".example"))) {
      return true;
    }
  }
  return false;
}

/**
 * 判断目录树遍历时是否应跳过指定条目（敏感路径以及常见超大依赖/缓存目录）。
 * 使用场景：`runnerReadWorkspaceTree` 递归扫描工作区目录时过滤条目。
 *
 * @param {string} rel 相对工作区根目录的正斜杠路径。
 * @param {import("node:fs").Dirent} entry 当前目录项。
 * @returns {boolean} 需要跳过则返回 `true`。
 */
function runnerWorkspaceTreeSkipped(rel, entry) {
  if (runnerWorkspacePathSensitive(rel)) {
    return true;
  }
  if (!entry.isDirectory()) {
    return false;
  }
  switch (entry.name.toLowerCase()) {
    case ".agentflow":
    case "node_modules":
    case ".cache":
    case "vendor":
      return true;
    default:
      return false;
  }
}

/**
 * 递归读取工作区目录树，过滤敏感路径、依赖目录、符号链接以及不含任何可见文件的空目录，
 * 并按路径字典序排序，超出 `runnerWorkspaceTreeLimit` 条目上限时截断。
 * 使用场景：响应 `RunnerWorkspaceOperationTree` 与全文搜索枚举文件。
 *
 * @param {string} root 工作区根目录绝对路径。
 * @param {string} raw 起始子目录相对路径（空字符串表示从工作区根开始）。
 * @returns {[runnerWorkspaceEntry[], boolean]} 返回 `[entries, truncated]` 二元组；路径无效时抛出 `Error`。
 */
function runnerReadWorkspaceTree(root, raw) {
  const [start] = runnerResolveWorkspacePath(root, raw, true);
  const entries = [];
  let truncated = false;

  const stack = [start];
  while (stack.length > 0 && !truncated) {
    const currentDir = stack.pop();
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (let i = 0; i < dirEntries.length; i++) {
      const entry = dirEntries[i];
      const fullPath = path.join(currentDir, entry.name);
      const rel = path.relative(root, fullPath).split(path.sep).join("/");
      if (runnerWorkspaceTreeSkipped(rel, entry)) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entries.length >= runnerWorkspaceTreeLimit) {
        truncated = true;
        break;
      }
      let info;
      try {
        info = fs.lstatSync(fullPath);
      } catch (_) {
        continue;
      }
      const kind = entry.isDirectory() ? "directory" : "file";
      entries.push(
        new runnerWorkspaceEntry({
          Path: rel,
          Name: entry.name,
          Type: kind,
          Size: info.size,
          Modified: info.mtime,
        })
      );
      if (entry.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }

  const visibleParents = {};
  for (const entry of entries) {
    if (entry.Type !== "file") {
      continue;
    }
    for (
      let parent = path.posix.dirname(entry.Path);
      parent !== "." && parent !== "";
      parent = path.posix.dirname(parent)
    ) {
      visibleParents[parent] = true;
    }
  }
  const visible = [];
  for (const entry of entries) {
    if (entry.Type !== "directory" || visibleParents[entry.Path]) {
      visible.push(entry);
    }
  }
  visible.sort((a, b) => (a.Path < b.Path ? -1 : a.Path > b.Path ? 1 : 0));
  return [visible, truncated];
}

/**
 * 读取工作区内单个普通文本文件，强制执行 1 MiB 预览大小上限并拒绝包含 NUL 字节的二进制文件。
 * 使用场景：响应 `RunnerWorkspaceOperationFile`、Diff 修改后内容读取以及全文搜索扫描文件内容。
 *
 * @param {string} root 工作区根目录绝对路径。
 * @param {string} raw 相对工作区的文件路径。
 * @returns {[string, number]} 返回 `[content, size]` 二元组；超限、二进制或不可访问时抛出 `Error`。
 */
function runnerReadWorkspaceFile(root, raw) {
  const [, rel] = runnerResolveWorkspacePath(root, raw, false);
  const fullPath = path.join(root, rel.split("/").join(path.sep));
  const fd = fs.openSync(fullPath, "r");
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) {
      throw new Error("workspace path is not a regular file");
    }
    if (info.size > runnerWorkspaceFileLimit) {
      throw new Error("file exceeds the 1 MiB preview limit");
    }
    const buf = Buffer.alloc(runnerWorkspaceFileLimit + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) {
        break;
      }
      total += n;
    }
    const body = buf.subarray(0, total);
    if (body.length > runnerWorkspaceFileLimit) {
      throw new Error("file exceeds the 1 MiB preview limit");
    }
    if (body.indexOf(0) >= 0) {
      throw new Error("binary files cannot be previewed");
    }
    return [body.toString("utf8"), info.size];
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 在工作区可见文本文件中执行不区分大小写的全文关键字搜索。
 * 单个文件跳过超过 256 KiB 者，总扫描字节上限 20 MiB，最多返回 100 条匹配记录。
 * 使用场景：响应 `RunnerWorkspaceOperationSearch` 请求。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录绝对路径。
 * @param {string} query 搜索关键字。
 * @returns {[runnerWorkspaceSearchResult[], boolean]} 返回 `[results, truncated]` 二元组；上下文取消或目录树读取失败时抛出 `Error`。
 */
function runnerSearchWorkspace(ctx, root, query) {
  const [entries, treeTruncated] = runnerReadWorkspaceTree(root, "");
  const needle = String(query || "").trim().toLowerCase();
  const results = [];
  let scanned = 0;
  let truncated = treeTruncated;
  for (const entry of entries) {
    if (ctx && ctx.aborted) {
      throw ctx.reason || new Error("context canceled");
    }
    if (entry.Type !== "file" || entry.Size > 256 * 1024) {
      continue;
    }
    if (scanned + entry.Size > 20 * 1024 * 1024) {
      truncated = true;
      break;
    }
    scanned += entry.Size;
    let content;
    try {
      [content] = runnerReadWorkspaceFile(root, entry.Path);
    } catch (_) {
      continue;
    }
    const lines = content.split("\n");
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const line = lines[lineIndex];
      if (!line.toLowerCase().includes(needle)) {
        continue;
      }
      let preview = line.trim();
      const previewRunes = Array.from(preview);
      if (previewRunes.length > 240) {
        preview = previewRunes.slice(0, 240).join("") + "…";
      }
      results.push(new runnerWorkspaceSearchResult({ Path: entry.Path, Line: lineIndex + 1, Preview: preview }));
      if (results.length >= 100) {
        return [results, true];
      }
    }
  }
  return [results, truncated];
}

/**
 * 工作区内单个 Git 仓库根目录与展示标签（对应 Go `runnerRepositoryRoot` 结构体）。
 */
class runnerRepositoryRoot {
  /**
   * 创建仓库根目录描述，按 Go 零值初始化字段。
   *
   * @param {Partial<runnerRepositoryRoot>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 仓库在宿主机上的绝对路径。 */
    this.path = init.path ?? "";
    /** @type {string} 相对工作区根目录的正斜杠子目录标签（根仓库为空字符串）。 */
    this.label = init.label ?? "";
  }
}

/**
 * 将仓库相对目录标签规范化为前端展示名称（空或 `.` 统一显示为 `"workspace"`）。
 * 使用场景：汇总工作区仓库列表与变更条目所属仓库名时调用。
 *
 * @param {string} label 仓库相对目录标签。
 * @returns {string} 仓库展示名称。
 */
function runnerGitRepositoryName(label) {
  label = String(label || "").trim();
  if (label === "" || label === ".") {
    return "workspace";
  }
  return label;
}

/**
 * 将查询参数中的仓库名规范化为内部匹配标签（空、`.` 或 `"workspace"` 统一视作根仓库 `""`）。
 * 使用场景：根据前端传入的仓库名查找对应仓库根目录。
 *
 * @param {string} name 查询传入的仓库名称。
 * @returns {string} 内部仓库标签。
 */
function runnerGitRepositoryQuery(name) {
  name = String(name || "").trim();
  if (name === "" || name === "." || name === "workspace") {
    return "";
  }
  return name;
}

/**
 * 收集工作区内所有包含 `.git` 目录的去重仓库名称列表。
 * 使用场景：组装 `RunnerWorkspaceOperationInfo` 响应中的 `repositories` 字段。
 *
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/run.js").RepositoryContext[]} repositories Run 关联的仓库上下文列表。
 * @returns {string[]} 存在的 Git 仓库展示名称列表。
 */
function runnerCollectWorkspaceGitRepositories(root, repositories) {
  const names = [];
  const seen = {};
  for (const repository of runnerWorkspaceRepositoryRoots(root, repositories)) {
    if (!fs.existsSync(path.join(repository.path, ".git"))) {
      continue;
    }
    const name = runnerGitRepositoryName(repository.label);
    if (seen[name]) {
      continue;
    }
    seen[name] = true;
    names.push(name);
  }
  return names;
}

/**
 * 根据仓库上下文列表展开所有位于工作区内的仓库根目录与标签；
 * 若未声明多仓库上下文，则默认把工作区根目录本身作为唯一仓库根。
 * 使用场景：Git 状态、Diff、基线文件、日志与提交查询枚举目标仓库时调用。
 *
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/run.js").RepositoryContext[]} repositories 仓库上下文列表。
 * @returns {runnerRepositoryRoot[]} 合法的仓库根目录列表。
 */
function runnerWorkspaceRepositoryRoots(root, repositories) {
  if (!repositories || repositories.length === 0) {
    return [new runnerRepositoryRoot({ path: root })];
  }
  const result = [];
  for (const repository of repositories) {
    let dir = path.normalize(String(repository.WorkspaceDir || "").split("/").join(path.sep));
    if (dir === ".") {
      dir = "";
    }
    if (dir === ".." || dir.startsWith(".." + path.sep)) {
      continue;
    }
    result.push(
      new runnerRepositoryRoot({
        path: path.join(root, dir),
        label: dir.split(path.sep).join("/"),
      })
    );
  }
  return result;
}

/**
 * 收集工作区内所有 Git 仓库的未提交变更列表（使用 `--no-optional-locks` 避免与并发 Git 操作争抢索引锁），
 * 过滤敏感路径并按路径排序。
 * 使用场景：响应 `RunnerWorkspaceOperationInfo` 请求。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/run.js").RepositoryContext[]} repositories 仓库上下文列表。
 * @returns {[runnerWorkspaceChange[], string]} 返回 `[changes, warning]` 二元组（读取失败时返回中文告警文本）。
 */
function runnerCollectWorkspaceChanges(ctx, root, repositories) {
  const changes = [];
  for (const repository of runnerWorkspaceRepositoryRoots(root, repositories)) {
    if (ctx && ctx.aborted) {
      return [changes, "Git 状态读取失败"];
    }
    if (!fs.existsSync(path.join(repository.path, ".git"))) {
      continue;
    }
    const res = spawnSync(
      "git",
      ["--no-optional-locks", "-C", repository.path, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { timeout: 4 * 1000 }
    );
    if (res.error || res.status !== 0) {
      return [changes, "Git 状态读取失败"];
    }
    const out = res.stdout || Buffer.alloc(0);
    const items = [];
    let start = 0;
    for (let idx = 0; idx <= out.length; idx++) {
      if (idx === out.length || out[idx] === 0) {
        items.push(out.subarray(start, idx));
        start = idx + 1;
      }
    }
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.length < 4) {
        continue;
      }
      const itemPath = item.subarray(3).toString("utf8");
      const joined = path.posix.join(repository.label, itemPath);
      if (runnerWorkspacePathSensitive(joined)) {
        continue;
      }
      changes.push(
        new runnerWorkspaceChange({
          Path: joined,
          Repository: runnerGitRepositoryName(repository.label),
          Index: String.fromCharCode(item[0]),
          Worktree: String.fromCharCode(item[1]),
        })
      );
      const c0 = item[0];
      const c1 = item[1];
      if (c0 === 0x52 || c0 === 0x43 || c1 === 0x52 || c1 === 0x43) {
        i++;
      }
    }
  }
  changes.sort((a, b) => (a.Path < b.Path ? -1 : a.Path > b.Path ? 1 : 0));
  return [changes, ""];
}

/**
 * 读取工作区或指定文件相对 `HEAD` 的 Git Diff 文本，使用 `--no-optional-locks` 防止争抢 `.git/index.lock`，
 * 并在超过 1 MiB 预览上限时截断返回。
 * 使用场景：响应 `RunnerWorkspaceOperationDiff` 请求。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/run.js").RepositoryContext[]} repositories 仓库上下文列表。
 * @param {string} raw 可选的相对文件路径；为空时汇总所有仓库的 Diff。
 * @returns {[string, boolean]} 返回 `[diff, truncated]` 二元组；路径非法或 Git 执行失败时抛出 `Error`。
 */
function runnerReadWorkspaceDiff(ctx, root, repositories, raw) {
  raw = String(raw || "").trim();
  if (raw !== "") {
    runnerResolveWorkspacePath(root, raw, false);
  }
  const chunks = [];
  let totalLen = 0;
  for (const repository of runnerWorkspaceRepositoryRoots(root, repositories)) {
    if (ctx && ctx.aborted) {
      throw ctx.reason || new Error("context canceled");
    }
    if (!fs.existsSync(path.join(repository.path, ".git"))) {
      continue;
    }
    let rel = raw;
    if (repository.label !== "") {
      const prefix = repository.label.replace(/\/+$/, "") + "/";
      if (raw !== "" && !raw.startsWith(prefix)) {
        continue;
      }
      rel = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    }
    // 浏览操作绝不能持有 .git/index.lock，否则并发的准备或提交会因 index.lock 已存在而失败
    const args = ["--no-optional-locks", "-C", repository.path, "diff", "--no-ext-diff", "--no-color", "HEAD", "--"];
    if (rel !== "") {
      args.push(rel.split("/").join(path.sep));
    }
    const res = spawnSync("git", args, { timeout: 5 * 1000 });
    if (res.error || res.status !== 0) {
      const msg = (res.error && res.error.message) || (res.stderr ? res.stderr.toString("utf8").trim() : `exit ${res.status}`);
      throw new Error(`read git diff: ${msg}`);
    }
    const out = res.stdout || Buffer.alloc(0);
    chunks.push(out);
    totalLen += out.length;
    if (totalLen > runnerWorkspaceFileLimit) {
      const combined = Buffer.concat(chunks);
      return [combined.subarray(0, runnerWorkspaceFileLimit).toString("utf8"), true];
    }
  }
  return [Buffer.concat(chunks).toString("utf8"), false];
}

/**
 * 读取指定工作区文件在 Git `HEAD` 中的基线内容，用于前端并排 Diff 对比。
 * 若 `HEAD` 中从未存在该路径（如未跟踪文件或仅 `git add -N` 的文件），返回空内容。
 * 使用场景：响应带文件 `Path` 的 `RunnerWorkspaceOperationDiff` 请求。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/run.js").RepositoryContext[]} repositories 仓库上下文列表。
 * @param {string} raw 相对工作区的文件路径。
 * @returns {[string, boolean]} 返回 `[content, truncated]` 二元组；二进制文件或 Git 读取异常时抛出 `Error`。
 */
function runnerReadWorkspaceBaseFile(ctx, root, repositories, raw) {
  const [, workspaceRel] = runnerResolveWorkspacePath(root, raw, false);
  for (const repository of runnerWorkspaceRepositoryRoots(root, repositories)) {
    if (ctx && ctx.aborted) {
      throw ctx.reason || new Error("context canceled");
    }
    let rel = workspaceRel;
    if (repository.label !== "") {
      const prefix = repository.label.replace(/\/+$/, "") + "/";
      const relSlash = workspaceRel.split(path.sep).join("/");
      if (!relSlash.startsWith(prefix)) {
        continue;
      }
      rel = relSlash.slice(prefix.length);
    }
    if (!fs.existsSync(path.join(repository.path, ".git"))) {
      continue;
    }
    const spec = "HEAD:" + rel.split(path.sep).join("/");
    // 基线为 HEAD 中的 Blob；HEAD 从未包含的路径（未跟踪或节点仅执行过 git add -N）视为空基线
    const existsRes = spawnSync("git", ["-C", repository.path, "cat-file", "-e", spec], { timeout: 5 * 1000 });
    if (existsRes.error || existsRes.status !== 0) {
      return ["", false];
    }
    const showRes = spawnSync("git", ["-C", repository.path, "show", spec], { timeout: 5 * 1000 });
    if (showRes.error || showRes.status !== 0) {
      const msg =
        (showRes.error && showRes.error.message) ||
        (showRes.stderr ? showRes.stderr.toString("utf8").trim() : `exit ${showRes.status}`);
      throw new Error(`read base file: ${msg}`);
    }
    const out = showRes.stdout || Buffer.alloc(0);
    if (out.length > runnerWorkspaceFileLimit) {
      return [out.subarray(0, runnerWorkspaceFileLimit).toString("utf8"), true];
    }
    if (out.indexOf(0) >= 0) {
      throw new Error("binary files cannot be previewed");
    }
    return [out.toString("utf8"), false];
  }
  return ["", false];
}

/**
 * 校验字符串是否为合法的 7–64 位十六进制 Git 对象 ID（commit SHA / ref）。
 * 使用场景：查询提交文件列表与历史 Blob 内容前防命令注入校验。
 *
 * @param {string} raw 原始对象 ID 字符串。
 * @returns {[string, boolean]} 返回 `[trimmedID, ok]` 二元组。
 */
function runnerSafeGitObjectID(raw) {
  raw = String(raw || "").trim();
  if (raw.length < 7 || raw.length > 64) {
    return ["", false];
  }
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if ((ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F")) {
      continue;
    }
    return ["", false];
  }
  return [raw, true];
}

/**
 * 校验并规范化工作区逻辑相对路径（不要求文件当前在磁盘上存在），用于历史提交中的路径预览。
 * 使用场景：`runnerReadWorkspaceGitBlob` 校验前端传入的文件路径。
 *
 * @param {string} raw 原始相对路径。
 * @returns {string} 规范化后的正斜杠相对路径；非法、越界或敏感路径时抛出 `Error`。
 */
function runnerWorkspaceLogicalPath(raw) {
  raw = String(raw || "").trim();
  if (raw.includes("\x00") || path.isAbsolute(raw)) {
    throw new Error("invalid workspace path");
  }
  let rel = path.normalize(raw.split("/").join(path.sep));
  if (rel === ".") {
    rel = "";
  }
  const relSlash = rel.split(path.sep).join("/");
  if (rel === ".." || rel.startsWith(".." + path.sep) || runnerWorkspacePathSensitive(relSlash)) {
    throw new Error("workspace path is not accessible");
  }
  return relSlash;
}

/**
 * 按仓库名称在工作区仓库列表中查找匹配的宿主机路径与内部标签。
 * 使用场景：Git 提交历史与单次提交文件查询定位目标仓库。
 *
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/run.js").RepositoryContext[]} repositories 仓库上下文列表。
 * @param {string} name 前端传入的仓库名（为空或 `"workspace"` 时匹配根仓库或唯一仓库）。
 * @returns {[string, string, boolean]} 返回 `[repoPath, label, ok]` 三元组。
 */
function runnerFindWorkspaceRepository(root, repositories, name) {
  name = runnerGitRepositoryQuery(name);
  const roots = runnerWorkspaceRepositoryRoots(root, repositories);
  if (name === "") {
    for (const repository of roots) {
      if (repository.label === "") {
        return [repository.path, repository.label, true];
      }
    }
    if (roots.length === 1) {
      return [roots[0].path, roots[0].label, true];
    }
    return ["", "", false];
  }
  for (const repository of roots) {
    if (repository.label === name) {
      return [repository.path, repository.label, true];
    }
  }
  return ["", "", false];
}

/**
 * 读取指定仓库的当前分支名、`HEAD` 哈希及最近 `runnerWorkspaceLogLimit` 条提交历史。
 * 使用场景：响应 `RunnerWorkspaceOperationLog` 请求。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/run.js").RepositoryContext[]} repositories 仓库上下文列表。
 * @param {string} name 目标仓库名称。
 * @returns {{ repository: string, branch: string, head: string, commits: runnerWorkspaceCommit[] }} 提交日志对象；仓库不存在时抛出 `Error`。
 */
function runnerCollectWorkspaceLog(ctx, root, repositories, name) {
  const [repoPath, label, ok] = runnerFindWorkspaceRepository(root, repositories, name);
  if (!ok) {
    throw new Error("repository not found");
  }
  if (!fs.existsSync(path.join(repoPath, ".git"))) {
    return { repository: label, branch: "", head: "", commits: [] };
  }
  if (ctx && ctx.aborted) {
    return { repository: label, branch: "", head: "", commits: [] };
  }
  const branchRes = spawnSync("git", ["-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"], {
    timeout: 5 * 1000,
    encoding: "utf8",
  });
  const headRes = spawnSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
    timeout: 5 * 1000,
    encoding: "utf8",
  });
  const branch = branchRes.status === 0 ? String(branchRes.stdout || "").trim() : "";
  const head = headRes.status === 0 ? String(headRes.stdout || "").trim() : "";
  const logRes = spawnSync(
    "git",
    ["-C", repoPath, "log", "-n", String(runnerWorkspaceLogLimit), "--format=%H%x1f%P%x1f%s%x1f%an%x1f%at"],
    { timeout: 5 * 1000, encoding: "utf8" }
  );
  if (logRes.error || logRes.status !== 0) {
    return { repository: label, branch, head, commits: [] };
  }
  const commits = [];
  for (const line of String(logRes.stdout || "").split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const parts = line.split("\x1f");
    if (parts.length < 5) {
      continue;
    }
    const parents = [];
    for (const parent of parts[1].trim().split(/\s+/)) {
      if (parent !== "") {
        parents.push(parent);
      }
    }
    const unix = Number.parseInt(parts[4].trim(), 10) || 0;
    commits.push(
      new runnerWorkspaceCommit({
        ID: parts[0].trim(),
        ParentIDs: parents,
        Message: parts[2],
        Author: parts[3],
        Timestamp: unix * 1000,
      })
    );
  }
  return { repository: label, branch, head, commits };
}

/**
 * 查询指定 Git 提交中变更的文件路径及状态，并过滤敏感路径。
 * 使用场景：响应 `RunnerWorkspaceOperationCommit` 请求。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/run.js").RepositoryContext[]} repositories 仓库上下文列表。
 * @param {string} name 目标仓库名称。
 * @param {string} id 目标提交哈希。
 * @returns {runnerWorkspaceCommitFile[]} 该次提交涉及的文件列表；参数非法、仓库不存在或 Git 失败时抛出 `Error`。
 */
function runnerCollectWorkspaceCommitFiles(ctx, root, repositories, name, id) {
  const [commit, ok] = runnerSafeGitObjectID(id);
  if (!ok) {
    throw new Error("invalid commit id");
  }
  const [repoPath, label, found] = runnerFindWorkspaceRepository(root, repositories, name);
  if (!found) {
    throw new Error("repository not found");
  }
  if (!fs.existsSync(path.join(repoPath, ".git"))) {
    return [];
  }
  if (ctx && ctx.aborted) {
    throw ctx.reason || new Error("context canceled");
  }
  const res = spawnSync(
    "git",
    ["-C", repoPath, "diff-tree", "--no-commit-id", "--name-status", "-r", "--root", "--no-renames", "-z", commit],
    { timeout: 5 * 1000 }
  );
  if (res.error || res.status !== 0) {
    const msg = (res.error && res.error.message) || (res.stderr ? res.stderr.toString("utf8").trim() : `exit ${res.status}`);
    throw new Error(`read commit files: ${msg}`);
  }
  const out = res.stdout || Buffer.alloc(0);
  const items = [];
  let start = 0;
  for (let idx = 0; idx <= out.length; idx++) {
    if (idx === out.length || out[idx] === 0) {
      items.push(out.subarray(start, idx));
      start = idx + 1;
    }
  }
  const files = [];
  for (let i = 0; i + 1 < items.length; i += 2) {
    const status = items[i].toString("utf8").trim();
    const rel = items[i + 1].toString("utf8").trim();
    if (status === "" || rel === "") {
      continue;
    }
    const full = path.posix.join(label, rel);
    if (runnerWorkspacePathSensitive(full)) {
      continue;
    }
    files.push(new runnerWorkspaceCommitFile({ Path: full, Status: status[0] }));
  }
  return files;
}

/**
 * 读取指定历史提交对象中某路径对应的 Git Blob 文本内容，超过 1 MiB 截断并拒绝二进制文件。
 * 使用场景：响应带 `Ref` 参数的 `RunnerWorkspaceOperationFile` 请求。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录绝对路径。
 * @param {import("../domain/run.js").RepositoryContext[]} repositories 仓库上下文列表。
 * @param {string} raw 相对工作区的文件路径。
 * @param {string} ref 目标 Git 对象 ID（commit SHA）。
 * @returns {[string, number]} 返回 `[content, size]` 二元组；参数非法或二进制文件时抛出 `Error`。
 */
function runnerReadWorkspaceGitBlob(ctx, root, repositories, raw, ref) {
  const [object, ok] = runnerSafeGitObjectID(ref);
  if (!ok) {
    throw new Error("invalid git ref");
  }
  const rel = runnerWorkspaceLogicalPath(raw);
  for (const repository of runnerWorkspaceRepositoryRoots(root, repositories)) {
    if (ctx && ctx.aborted) {
      throw ctx.reason || new Error("context canceled");
    }
    let fileRel = rel;
    if (repository.label !== "") {
      const prefix = repository.label.replace(/\/+$/, "") + "/";
      if (!rel.startsWith(prefix) && rel !== repository.label) {
        continue;
      }
      fileRel = rel.startsWith(prefix) ? rel.slice(prefix.length) : rel;
    }
    if (!fs.existsSync(path.join(repository.path, ".git"))) {
      continue;
    }
    const res = spawnSync("git", ["-C", repository.path, "show", `${object}:${fileRel}`], { timeout: 5 * 1000 });
    if (res.error || res.status !== 0) {
      return ["", 0];
    }
    const out = res.stdout || Buffer.alloc(0);
    if (out.length > runnerWorkspaceFileLimit) {
      return [out.subarray(0, runnerWorkspaceFileLimit).toString("utf8"), runnerWorkspaceFileLimit];
    }
    if (out.indexOf(0) >= 0) {
      throw new Error("binary files cannot be previewed");
    }
    return [out.toString("utf8"), out.length];
  }
  return ["", 0];
}

module.exports = {
  runnerWorkspaceTreeLimit,
  runnerWorkspaceFileLimit,
  runnerWorkspaceEntry,
  runnerWorkspaceChange,
  runnerWorkspaceSearchResult,
  runnerWorkspaceCommit,
  runnerWorkspaceCommitFile,
  runnerWorkspaceLogLimit,
  runnerBrowserReads,
  safeWorkspaceComponent,
  runnerWorkspacePayload,
  runnerWorkspaceError,
  runnerResolveWorkspacePath,
  runnerWorkspacePathSensitive,
  runnerWorkspaceTreeSkipped,
  runnerReadWorkspaceTree,
  runnerReadWorkspaceFile,
  runnerSearchWorkspace,
  runnerRepositoryRoot,
  runnerGitRepositoryName,
  runnerGitRepositoryQuery,
  runnerCollectWorkspaceGitRepositories,
  runnerWorkspaceRepositoryRoots,
  runnerCollectWorkspaceChanges,
  runnerReadWorkspaceDiff,
  runnerReadWorkspaceBaseFile,
  runnerSafeGitObjectID,
  runnerWorkspaceLogicalPath,
  runnerFindWorkspaceRepository,
  runnerCollectWorkspaceLog,
  runnerCollectWorkspaceCommitFiles,
  runnerReadWorkspaceGitBlob,
};
