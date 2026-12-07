// daemon.js —— 对应 Go 文件：internal/runner/daemon.go
//
// 文件作用与职责边界：
// 实现运行在用户本机或 CVM 上的长驻 Runner 守护进程（`Daemon`）：
// 负责状态持久化、引导注册与会话续期、运行时探测与定时重扫、心跳上报、任务长轮询领取、
// 任务分发执行（清理/预览归档/工作分支同步/集成/基线对齐/终端脚本/Agent 调用/Mock）、
// 仓库克隆与分支切换，以及沙箱凭据与产物采集。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Mutex` / `sync.RWMutex` 与 `atomic` 并发原语在单线程 JS 中略去，仅保留逻辑标志与状态字段；
// - Go 的 `sync.Map`（`workspacePreparing`、`workspacePreparation`、`workspaceGates`）译为 `Map`；
// - Go 的多 `goroutine` 主循环（`Run`、`rescanLoop`、`heartbeatLoop`、`claimLoop`、`executeTask`）以 `async/await` + `Promise` 表达；
// - 同包其他文件在 `Daemon.prototype` 上挂载领域方法，此处通过函数内延迟 `require` 避免顶层循环依赖。

"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { SandboxDriverNative } = require("../domain/assets.js");
const { StripURLCredentials } = require("../domain/git_credential.js");
const {
  RunnerTaskFailed,
  RunnerTaskSuccess,
  RunnerTaskActionCleanupRun,
  RunnerTaskActionArchivePreview,
  RunnerTaskActionPullWorkBranch,
  RunnerTaskActionPushWorkBranch,
  RunnerTaskActionIntegrate,
  RunnerTaskActionAlignBaseline,
  RuntimeStatusDisabled,
  RuntimeAuthLocal,
  RuntimeAuthPersonal,
  RunnerTaskEvent,
  RunnerVersionRepositoryCache,
  SupportsRunnerLogin,
} = require("../domain/runner.js");
const { RepositoryContext } = require("../domain/repository.js");
const { Redact } = require("../gitwork/auth.js");
const { C, RevParse, Watch, CloneStallEnv, CloneTimeoutEnv } = require("../gitwork/git.js");
const { WithHTTPRemote } = require("../gitwork/http_credentials.js");
const { RecordBaseline } = require("../gitwork/patch.js");
const { ValidateRemoteURL } = require("../gitwork/remote.js");
const { WithSSHKeys, WithSSHRemote } = require("../gitwork/ssh.js");
const { WithSSHKnownHosts } = require("../gitwork/ssh_known_hosts.js");
const procwatch = require("../procwatch/procwatch.js"); // 待翻译
const { IsAgentCLI } = require("../runtime/agent_cli.js");
const { BrowserWantedForExecutor, EnsureSandboxBrowser } = require("../runtime/browser.js");
const { BindClaudeCodeEndpoint } = require("../runtime/claude_endpoint.js");
const { BindAgentCLICommand, CodexUserProviderArgv } = require("../runtime/command_binding.js");
const { PrepareRunnerAgentCLILogin, PrepareRunnerSandboxLogin } = require("../runtime/conversation_runner_login.js");
const { ConversationProcessPool } = require("../runtime/conversation_process.js");
const { GitPreparationFallbackPrompt, VerifyGitPreparation } = require("../runtime/git_preparation_fallback.js");
const { BindGitSSH } = require("../runtime/git_ssh.js");
const { BindMCPCallArgv, ScriptMCPEnvironment } = require("../runtime/mcp_call.js");
const { ProvisionMCPAssets } = require("../runtime/mcp_provision.js");
const { MCPTarget, PrepareMCPServers } = require("../runtime/platform_mcp.js");
const { CommandEnvironment, WithCommandEnvironment } = require("../runtime/remote_sandbox.js");
const { SetRepositoryCacheRoot, WithRepositoryCacheFor } = require("../runtime/repository_cache.js");
const { RunGitEnvironment } = require("../runtime/run_git_credentials.js");
const { NewExecutorRunner, RemoteInvocation } = require("../runtime/runner.js");
const {
  CommandSpec,
  InvocationOptions,
  ProviderCredential,
  BindCodeBuddy,
  BindCodex,
  BindClaudeCode,
  BindGit,
  BindMCP,
  BindAgentCLI,
} = require("../runtime/runtime.js");
const { NativeSandboxAvailable } = require("../runtime/sandbox_process.js");
const { CheckpointTransfers } = require("../runtime/workspace_checkpoint_transfer.js");
const { TerminalPool } = require("../runtime/workspace_terminal.js");
const {
  NewClient,
  ErrUnauthorized,
  RegisterRequest,
  HeartbeatRequest,
  ClaimRequest,
  CompleteRequest,
} = require("./client.js");

const maxArtifactUploadBytes = 1 << 20;

let runnerVersion = RunnerVersionRepositoryCache;

/**
 * Runner 守护进程配置对象（对应 Go `Config` 结构体）。
 */
class Config {
  /**
   * 创建守护进程配置对象，按 Go 零值初始化字段。
   *
   * @param {Partial<Config>} [init={}] 可选初始字段值。
   * @returns {Config} 新的 `Config` 实例。
   */
  constructor(init = {}) {
    this.ServerURL = init.ServerURL ?? "";
    this.BootstrapToken = init.BootstrapToken ?? "";
    this.StatePath = init.StatePath ?? "";
    this.Name = init.Name ?? "";
    this.Labels = init.Labels ?? [];
    this.MaxConcurrency = init.MaxConcurrency ?? 0;
    this.DefaultWorkspaceRoot = init.DefaultWorkspaceRoot ?? "";
    this.HeartbeatInterval = init.HeartbeatInterval ?? 0;
    this.LongPollTimeout = init.LongPollTimeout ?? 0;
    this.DisableAutoUpdate = init.DisableAutoUpdate ?? false;
    this.DisableRunSandboxReuse = init.DisableRunSandboxReuse ?? false;
    this.ExtraBinaries = init.ExtraBinaries ?? {};
    this.ManagedCLIRoot = init.ManagedCLIRoot ?? "";
  }
}

/**
 * 持久化到 `state.json` 的 Runner 身份与会话状态（对应 Go `daemonState` 结构体）。
 */
class daemonState {
  /**
   * 创建守护进程持久化状态对象，按 Go 零值初始化字段。
   *
   * @param {Partial<daemonState>} [init={}] 可选初始字段值。
   * @returns {daemonState} 新的 `daemonState` 实例。
   */
  constructor(init = {}) {
    this.RunnerID = init.RunnerID ?? "";
    this.SessionToken = init.SessionToken ?? "";
    this.ExpiresAt = init.ExpiresAt ?? null;
  }
}

/**
 * 运行在执行机上的长驻 Runner 守护进程（对应 Go `Daemon` 结构体）。
 * 仅发起出站 HTTPS 与单条 WSS 控制连接，从不监听入站端口。
 */
class Daemon {
  /**
   * 创建 `Daemon` 实例，按 Go 零值初始化全部内部状态与资源池。
   *
   * @param {Partial<Daemon>} [init={}] 可选初始字段值。
   * @returns {Daemon} 新的 `Daemon` 实例。
   */
  constructor(init = {}) {
    this.conversationProcesses = init.conversationProcesses ?? new ConversationProcessPool();
    this.conversationForward = init.conversationForward ?? null;
    this.conversationReplies = init.conversationReplies ?? {};
    this.conversationToolSeq = init.conversationToolSeq ?? 0;
    this.cfg = init.cfg ?? new Config();
    this.client = init.client ?? null;
    this.executor = init.executor ?? null;

    this.state = init.state ?? new daemonState();
    this.runtimes = init.runtimes ?? [];
    this.running = init.running ?? 0;
    this.controls = init.controls ?? {};
    this.pendingControls = init.pendingControls ?? {};
    this.wsOnline = init.wsOnline ?? false;
    this.updateReady = init.updateReady ?? false;
    this.updateLocked = init.updateLocked ?? false;
    this.dockerHelperSyncDone = init.dockerHelperSyncDone ?? null;
    this.cancelClaimLoop = init.cancelClaimLoop ?? null;
    this.heartbeatWakeResolvers = init.heartbeatWakeResolvers ?? [];
    this.maintenance = init.maintenance ?? { jobs: [] };
    this.runSandboxes = init.runSandboxes ?? {};
    this.managedTasks = init.managedTasks ?? {};
    this.workspacePreparing = init.workspacePreparing ?? new Map();
    this.workspacePreparation = init.workspacePreparation ?? new Map();
    this.workspaceTerminals = init.workspaceTerminals ?? new TerminalPool();
    this.checkpointTransfers = init.checkpointTransfers ?? new CheckpointTransfers();
    this.workspaceGates = init.workspaceGates ?? new Map();
  }

  /**
   * 唤醒处于等待状态的心跳循环立即上报一次心跳（对应 Go 非阻塞写入 `d.heartbeatWake`）。
   * 使用场景：CLI 更新或运行时变化后立刻向控制面同步状态。
   *
   * @returns {void} 无返回值。
   */
  wakeHeartbeat() {
    const resolvers = this.heartbeatWakeResolvers.splice(0);
    for (const resolve of resolvers) {
      resolve();
    }
  }

  /**
   * 启动 Runner 主循环：完成注册、刷新运行时、并发启动重扫/心跳/控制信道，并持续长轮询领取任务直至上下文取消或自动更新就绪。
   * 使用场景：`cmd/agentflow-runner` 启动守护进程的主入口。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @returns {Promise<void>} 正常停机时 resolve；若因自动更新就绪退出则抛出 `ErrUpdateReady`。
   */
  async Run(ctx) {
    const { ErrUpdateReady } = require("./update.js");
    const stopController = new AbortController();
    const onParentAbort = () => stopController.abort(ctx.reason);
    if (ctx) {
      if (ctx.aborted) {
        stopController.abort(ctx.reason);
      } else {
        ctx.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    const runCtx = stopController.signal;
    try {
      this.ensureRegistered(runCtx);
      this.refreshRuntimes(runCtx);
      const claimController = new AbortController();
      const onRunAbort = () => claimController.abort(runCtx.reason);
      runCtx.addEventListener("abort", onRunAbort, { once: true });
      this.cancelClaimLoop = () => claimController.abort();

      let resolveDockerHelperSync = null;
      if (process.platform === "darwin" && !this.cfg.DisableAutoUpdate) {
        this.dockerHelperSyncDone = new Promise((resolve) => {
          resolveDockerHelperSync = resolve;
        });
        this._resolveDockerHelperSync = resolveDockerHelperSync;
      }

      const rescanPromise = this.rescanLoop(runCtx, 5 * 60 * 1000);
      const heartbeatPromise = this.heartbeatLoop(runCtx);
      const controlPromise = this.controlLoop(runCtx);

      let err = null;
      try {
        await this.claimLoop(claimController.signal);
      } catch (claimErr) {
        err = claimErr;
      }
      if (this.updateReady) {
        err = ErrUpdateReady;
      }
      // 工作区准备运行在控制连接上；关闭共享沙箱前先取消并等待其结束（含自动更新退出场景）。
      stopController.abort();
      runCtx.removeEventListener("abort", onRunAbort);
      await controlPromise;
      if (Array.isArray(this.maintenance?.jobs) && this.maintenance.jobs.length > 0) {
        await Promise.allSettled(this.maintenance.jobs);
      }
      await heartbeatPromise;
      if (this.dockerHelperSyncDone != null) {
        await this.dockerHelperSyncDone;
      }
      await rescanPromise;
      this.closeAllRunSandboxes(null);
      this.disconnect(null);
      if (err != null) {
        throw err;
      }
    } finally {
      stopController.abort();
      if (ctx) {
        ctx.removeEventListener("abort", onParentAbort);
      }
    }
  }

  /**
   * 优雅停机时立即通知控制面将机器标记为离线，同时保留注册身份与会话以便重启后免重新绑定。
   * 使用场景：`Run` 退出收尾阶段调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @returns {void} 无返回值。
   */
  disconnect(ctx) {
    const hasSession = this.state.SessionToken !== "";
    if (!hasSession) {
      return;
    }
    try {
      this.client.Disconnect(ctx);
    } catch (err) {
      console.log(`disconnect (server will time out the heartbeat instead): ${err.message}`);
    }
  }

  /**
   * 读取内存或磁盘 `state.json` 中的持久化 Runner 状态。
   * 使用场景：启动注册校验前加载本地已保存的 `RunnerID` 与 `SessionToken`。
   *
   * @returns {daemonState} 解析后的状态对象。
   */
  loadState() {
    if (this.state.RunnerID !== "") {
      return this.state;
    }
    const raw = fs.readFileSync(this.cfg.StatePath, "utf8");
    const parsed = JSON.parse(raw);
    const st = new daemonState({
      RunnerID: parsed.runnerId ?? "",
      SessionToken: parsed.sessionToken ?? "",
      ExpiresAt: parsed.expiresAt ? new Date(parsed.expiresAt) : null,
    });
    this.state = st;
    return st;
  }

  /**
   * 通过同目录临时文件写入、刷盘并原子重命名的方式持久化 `state.json`。
   * 使用场景：注册成功或会话过期时间续期后落盘状态。
   *
   * @param {daemonState} st 待持久化的状态对象。
   * @returns {void} 无返回值。
   */
  saveState(st) {
    const dir = path.dirname(this.cfg.StatePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const raw = JSON.stringify({
      runnerId: st.RunnerID,
      sessionToken: st.SessionToken,
      expiresAt: st.ExpiresAt ? st.ExpiresAt.toISOString() : undefined,
    });
    const tmpPath = path.join(dir, `.state-${process.pid}-${Date.now()}`);
    let renamed = false;
    try {
      const fd = fs.openSync(tmpPath, "w", 0o600);
      try {
        fs.writeFileSync(fd, raw, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, this.cfg.StatePath);
      renamed = true;
    } finally {
      if (!renamed) {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          // 忽略临时文件清理异常。
        }
      }
    }
    this.state = st;
  }

  /**
   * 当已保存会话距离过期不足 7 天时，将心跳返回的续期截止时间持久化到 `state.json`（避免每次 30 秒心跳都写盘）。
   * 使用场景：`heartbeatLoop` 收到服务端心跳响应后调用。
   *
   * @param {Date | null} expires 服务端返回的新会话过期时间。
   * @returns {void} 无返回值。
   */
  refreshSessionExpiry(expires) {
    if (expires == null) {
      return;
    }
    const st = new daemonState(this.state);
    const sevenDaysLater = Date.now() + 7 * 24 * 60 * 60 * 1000;
    if (st.SessionToken === "" || (st.ExpiresAt != null && st.ExpiresAt.getTime() >= sevenDaysLater)) {
      return;
    }
    st.ExpiresAt = expires;
    try {
      this.saveState(st);
    } catch (err) {
      console.log(`warning: persist renewed runner session: ${err.message}`);
    }
  }

  /**
   * 确保当前守护进程已拥有有效会话令牌：优先复用内存或磁盘中未过期的会话，否则使用引导令牌注册。
   * 使用场景：`Run` 启动初始化阶段调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @returns {void} 无返回值。
   */
  ensureRegistered(ctx) {
    if (this.clientSession() !== "") {
      return;
    }
    let st = new daemonState();
    try {
      st = this.loadState();
    } catch {
      // 首次启动无本地状态文件时按新 Runner 注册。
    }
    const fiveMinLater = Date.now() + 5 * 60 * 1000;
    if (st.SessionToken !== "" && (st.ExpiresAt == null || st.ExpiresAt.getTime() > fiveMinLater)) {
      this.client.SetSession(st.SessionToken);
      return;
    }
    this.registerLocked(ctx, st.RunnerID);
  }

  /**
   * 向控制面执行注册请求、更新客户端会话并持久化 `state.json`。
   * 使用场景：`ensureRegistered` 与 `reregister` 内部调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} runnerID 既有 Runner ID（首次注册为空串）。
   * @returns {void} 无返回值。
   */
  registerLocked(ctx, runnerID) {
    this.refreshRuntimes(ctx);
    const name = this.cfg.Name || "runner";
    const goos = process.platform === "win32" ? "windows" : process.platform;
    const goarch = process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch;
    let resp;
    try {
      resp = this.client.Register(
        ctx,
        this.cfg.BootstrapToken,
        new RegisterRequest({
          RunnerID: runnerID,
          Name: name,
          OS: goos,
          Arch: goarch,
          Version: runnerVersion,
          Labels: this.cfg.Labels,
          MaxConcurrency: this.cfg.MaxConcurrency,
          Runtimes: this.currentRuntimes(),
          NativeSandboxAvailable: NativeSandboxAvailable(SandboxDriverNative),
        })
      );
    } catch (err) {
      throw new Error(`register: ${err.message}`, { cause: err });
    }
    this.client.SetSession(resp.SessionToken);
    try {
      this.saveState(
        new daemonState({
          RunnerID: resp.RunnerID,
          SessionToken: resp.SessionToken,
          ExpiresAt: resp.ExpiresAt,
        })
      );
    } catch (err) {
      console.log(`warning: persist runner state: ${err.message}`);
    }
    const expiresStr = resp.ExpiresAt ? resp.ExpiresAt.toISOString() : "";
    console.log(`registered as ${resp.RunnerID} (session expires ${expiresStr})`);
  }

  /**
   * 返回当前状态中的会话令牌。
   * 使用场景：注册检查与会话校验。
   *
   * @returns {string} 当前会话令牌。
   */
  clientSession() {
    return this.state.SessionToken;
  }

  /**
   * 返回当前状态中的 Runner ID。
   * 使用场景：日志、控制信道与受管 CLI 标识。
   *
   * @returns {string} 当前 Runner ID。
   */
  runnerID() {
    return this.state.RunnerID;
  }

  /**
   * 在服务端返回 `ErrUnauthorized` 拒绝旧会话时执行重新注册恢复。
   * 使用场景：心跳或任务领取遇 401 时的自动恢复路径。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @returns {void} 无返回值。
   */
  reregister(ctx) {
    this.registerLocked(ctx, this.state.RunnerID);
  }

  /**
   * 刷新当前宿主机可用的 Agent CLI 运行时清单（普通模式扫描 PATH，受管模式读取受管 CLI 清单）。
   * 使用场景：启动、定时重扫及 CLI 自更新后调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @returns {void} 无返回值。
   */
  refreshRuntimes(ctx) {
    const { DetectRuntimes } = require("./detect.js");
    let runtimes;
    if (this.cfg.ManagedCLIRoot === "") {
      runtimes = DetectRuntimes(ctx, this.cfg.ExtraBinaries);
    } else {
      try {
        runtimes = this.detectManagedRuntimes(ctx);
      } catch (err) {
        console.log(`managed CLI discovery: ${err.message}`);
        return;
      }
    }
    this.runtimes = runtimes;
  }

  /**
   * 返回当前运行时列表的浅拷贝快照。
   * 使用场景：心跳、注册与可用执行器计算。
   *
   * @returns {Array<Object>} `domain.RunnerRuntime` 数组副本。
   */
  currentRuntimes() {
    return [...(this.runtimes ?? [])];
  }

  /**
   * 返回当前状态非禁用的执行器 provider 名称列表。
   * 使用场景：任务领取请求填写 `AvailableRuntimes`。
   *
   * @returns {string[]} 可用 provider 名称数组。
   */
  availableProviders() {
    const providers = [];
    for (const rt of this.currentRuntimes()) {
      if (rt.Status !== RuntimeStatusDisabled) {
        providers.push(rt.Provider);
      }
    }
    return providers;
  }

  /**
   * 后台定时重扫循环：首次按需同步 macOS Docker Runner Helper，随后按周期刷新运行时、同步 Helper 并回收空闲沙箱。
   * 使用场景：`Run` 后台并发运行。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {number} interval 重扫周期（毫秒）。
   * @returns {Promise<void>} 上下文取消后 resolve。
   */
  async rescanLoop(ctx, interval) {
    const { runSandboxIdleTTL } = require("./run_sandbox.js");
    let helperSynced = false;
    if (this.dockerHelperSyncDone != null) {
      helperSynced = this.refreshDockerRunnerHelper(ctx, false);
      if (this._resolveDockerHelperSync) {
        this._resolveDockerHelperSync();
      }
    }
    while (!(ctx && ctx.aborted)) {
      const slept = await waitOrAbort(ctx, interval);
      if (!slept) {
        return;
      }
      this.refreshRuntimes(ctx);
      if (this.dockerHelperSyncDone != null) {
        helperSynced = this.refreshDockerRunnerHelper(ctx, helperSynced);
      }
      this.reapIdleRunSandboxes(ctx, runSandboxIdleTTL);
    }
  }

  /**
   * 后台心跳上报循环：启动后立即上报一次在线状态，之后按 `HeartbeatInterval` 或 `wakeHeartbeat` 唤醒周期上报。
   * 使用场景：`Run` 后台并发运行。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @returns {Promise<void>} 上下文取消后 resolve。
   */
  async heartbeatLoop(ctx) {
    while (!(ctx && ctx.aborted)) {
      const runningTasks = this.running;
      const req = new HeartbeatRequest({
        Status: runningTasks > 0 ? "busy" : "idle",
        RunningTasks: runningTasks,
        Version: runnerVersion,
        Runtimes: this.currentRuntimes(),
        NativeSandboxAvailable: NativeSandboxAvailable(SandboxDriverNative),
      });
      try {
        const response = this.client.Heartbeat(ctx, req);
        if (response != null) {
          this.refreshSessionExpiry(response.ExpiresAt);
        }
      } catch (err) {
        if (err === ErrUnauthorized) {
          try {
            this.reregister(ctx);
          } catch (regErr) {
            console.log(`re-register failed: ${regErr.message}`);
          }
        } else {
          console.log(`heartbeat: ${err.message}`);
        }
      }
      const wakePromise = new Promise((resolve) => {
        this.heartbeatWakeResolvers.push(resolve);
      });
      await Promise.race([waitOrAbort(ctx, this.cfg.HeartbeatInterval), wakePromise]);
    }
  }

  /**
   * 任务长轮询领取循环：根据并发余量与可用 provider 持续向控制面领取任务并异步派发 `executeTask`。
   * 使用场景：`Run` 主循环执行体。
   *
   * @param {AbortSignal | null} ctx 领取循环取消信号。
   * @returns {Promise<void>} 上下文取消时正常结束；若检测到 `updateReady` 则抛出 `ErrUpdateReady`。
   */
  async claimLoop(ctx) {
    const { ErrUpdateReady } = require("./update.js");
    while (true) {
      if (this.updateReady) {
        throw ErrUpdateReady;
      }
      if (ctx && ctx.aborted) {
        return;
      }
      const providers = this.availableProviders();
      if (providers.length === 0) {
        if (!(await waitOrAbort(ctx, 10 * 1000))) {
          return;
        }
        continue;
      }
      const capacity = this.cfg.MaxConcurrency - this.running;
      if (capacity <= 0) {
        if (!(await waitOrAbort(ctx, 500))) {
          return;
        }
        continue;
      }
      let task;
      let found;
      try {
        [task, found] = this.claimTask(ctx, providers, capacity);
      } catch (err) {
        if (err === ErrUpdateReady || err?.cause === ErrUpdateReady) {
          throw err;
        }
        if (err === ErrUnauthorized) {
          try {
            this.reregister(ctx);
          } catch (regErr) {
            console.log(`re-register failed: ${regErr.message}`);
            if (!(await waitOrAbort(ctx, 5 * 1000))) {
              return;
            }
          }
          continue;
        }
        if (ctx && ctx.aborted) {
          return;
        }
        console.log(`claim: ${err.message}`);
        if (!(await waitOrAbort(ctx, 3 * 1000))) {
          return;
        }
        continue;
      }
      if (!found || task == null) {
        continue;
      }
      // 异步派发任务执行，对应 Go `go d.executeTask(ctx, *task)`。
      this.executeTask(ctx, task);
    }
  }

  /**
   * 非受管模式下的任务领取流程：开启自动更新时先预检等待任务并检查更新，随后执行非阻塞领取。
   * 使用场景：`claimTask` 在未启用受管 CLI 协调时调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string[]} providers 当前可用执行器列表。
   * @param {number} capacity 当前剩余并发槽位。
   * @returns {[Object | null, boolean]} 二元组 `[task, found]`。
   */
  claimTaskUncoordinated(ctx, providers, capacity) {
    const { ErrUpdateReady } = require("./update.js");
    if (!this.cfg.DisableAutoUpdate) {
      const [ready, legacyTask] = this.client.WaitForTask(
        ctx,
        new ClaimRequest({ AvailableRuntimes: providers, Capacity: capacity })
      );
      if (!ready) {
        return [null, false];
      }
      if (legacyTask != null) {
        this.running += 1;
        return [legacyTask, true];
      }
      this.checkUpdatesBeforeClaim(ctx);
      if (this.updateReady) {
        throw ErrUpdateReady;
      }
    }
    if (this.updateReady) {
      throw ErrUpdateReady;
    }
    const [task, found] = this.client.Claim(
      ctx,
      new ClaimRequest({
        AvailableRuntimes: providers,
        Capacity: capacity,
        NoWait: !this.cfg.DisableAutoUpdate,
      })
    );
    if (found && task != null) {
      this.running += 1;
    }
    return [task, found];
  }

  /**
   * 执行单个已领取任务的完整生命周期：维持租约、加工作区读栅栏、按任务类型路由执行、释放栅栏并上报完成状态。
   * 使用场景：`claimLoop` 领取任务后并发调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {Object} task 任务对象（`domain.RunnerTask`）。
   * @returns {Promise<void>} 执行并上报完成后 resolve。
   */
  async executeTask(ctx, task) {
    const { execResult, leaseRenewInterval } = require("./exec.js");
    const { mockProviderKind, providerArgv } = require("./detect.js");
    const { onceRelease } = require("./workspace_preparation.js");
    this.running += 0;
    try {
      const [leaseCtx, stopLease] = this.keepTaskLease(ctx, task, leaseRenewInterval);
      try {
        let taskCtx = this.withDockerRunnerHelperWait(leaseCtx);
        taskCtx = WithSSHKnownHosts(taskCtx, task.GitSSHKnownHosts);
        let releaseGate = () => {};
        if (task.RunID !== "") {
          const gate = this.workspaceGate(this.taskGateKey(task));
          gate.RLock();
          releaseGate = onceRelease(() => gate.RUnlock());
        }
        try {
          this.registerTaskControl(task.ID);
          try {
            console.log(`task ${task.ID} claimed (provider=${task.Provider} attempt=${task.Attempt})`);
            let result = new execResult();
            let artifacts = null;
            const managed = this.managedTaskState(task.ID);
            if (managed != null && managed.err != null) {
              result = new execResult({
                status: RunnerTaskFailed,
                errMsg: `pin managed CLI inventory: ${managed.err.message}`,
              });
            } else if (task.Action === RunnerTaskActionCleanupRun) {
              result = this.executeRunCleanup(taskCtx, task);
            } else if (task.Action === RunnerTaskActionArchivePreview) {
              result = this.executePreviewArchive(taskCtx, task);
            } else if (
              task.Action === RunnerTaskActionPullWorkBranch ||
              task.Action === RunnerTaskActionPushWorkBranch
            ) {
              result = this.executeWorkBranchSync(taskCtx, task);
            } else if (task.Action === RunnerTaskActionIntegrate) {
              result = this.executeIntegrate(taskCtx, task);
            } else if (task.Action === RunnerTaskActionAlignBaseline) {
              result = this.executeAlignBaseline(taskCtx, task);
            } else if ((task.Action ?? "") !== "") {
              // 未知 action 绝不回退到普通 Shell 或 Agent 执行路径。
              result = new execResult({
                status: RunnerTaskFailed,
                errMsg: `unsupported runner action "${task.Action}"; update the runner`,
              });
            } else if ((task.Command ?? "") !== "") {
              result = await this.executeTerminal(taskCtx, task);
              if (result.status === RunnerTaskSuccess) {
                artifacts = collectRunnerInvocationArtifacts(this.taskWorkspace(task), task.Invocation);
              }
            } else if (task.Invocation != null) {
              [result, artifacts] = await this.executeInvocation(taskCtx, task);
            } else if (task.Provider === mockProviderKind) {
              result = this.executeMock(taskCtx, task);
            } else {
              const [binary, ok] = this.taskProviderBinary(task);
              if (!ok) {
                result = new execResult({
                  status: RunnerTaskFailed,
                  errMsg: `provider ${task.Provider} is no longer available on this runner`,
                });
              } else {
                try {
                  const argv = providerArgv(task.Provider, binary, task.Prompt, task.Args);
                  result = await this.executeProcess(taskCtx, task, argv, this.taskManagedEnvironment(task));
                } catch (err) {
                  result = new execResult({ status: RunnerTaskFailed, errMsg: err.message });
                }
              }
            }

            releaseGate();
            const req = new CompleteRequest({
              Status: result.status,
              Result: result.result,
              Error: result.errMsg,
              Artifacts: artifacts ?? {},
              Outputs: result.outputs,
            });
            if (result.status === RunnerTaskFailed || result.status === RunnerTaskSuccess) {
              req.ExitCode = result.exitCode;
            }
            try {
              this.client.Complete(null, task.ID, req);
            } catch (err) {
              console.log(`task ${task.ID} complete report: ${err.message}`);
            }
            console.log(`task ${task.ID} finished (${result.status})`);
          } finally {
            this.unregisterTaskControl(task.ID);
          }
        } finally {
          releaseGate();
        }
      } finally {
        stopLease();
      }
    } finally {
      this.releaseManagedTask(task.ID);
      this.running -= 1;
    }
  }

  /**
   * 执行运行结束后的工作区与沙箱清理任务，严格校验目标路径必须为 `<DefaultWorkspaceRoot>/runs/<RunID>`。
   * 使用场景：控制面派发 `cleanup_run` 任务时调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {Object} task 任务对象（`domain.RunnerTask`）。
   * @returns {Object} 执行结果对象（`execResult`）。
   */
  executeRunCleanup(ctx, task) {
    const { execResult } = require("./exec.js");
    try {
      this.client.StartTask(ctx, task.ID);
    } catch (err) {
      return new execResult({ status: RunnerTaskFailed, errMsg: `start cleanup: ${err.message}` });
    }
    const root = path.resolve(this.cfg.DefaultWorkspaceRoot);
    const target = path.resolve(this.taskWorkspace(task));
    const rel = path.relative(root, target);
    const expected = path.join("runs", task.RunID);
    if (
      (task.RunID ?? "") === "" ||
      path.normalize(rel) !== path.normalize(expected) ||
      rel === "." ||
      rel.startsWith("..")
    ) {
      return new execResult({
        status: RunnerTaskFailed,
        errMsg: `refusing unsafe runner workspace cleanup "${target}"`,
      });
    }
    this.closeRunSandboxes(ctx, task.RunID);
    if (task.Sandbox != null && (task.Sandbox.Profile?.Driver ?? "").toLowerCase() === "docker") {
      try {
        cleanupDockerWorkspace(ctx, target);
      } catch (err) {
        return new execResult({ status: RunnerTaskFailed, errMsg: `cleanup docker sandbox: ${err.message}` });
      }
    }
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (err) {
      return new execResult({ status: RunnerTaskFailed, errMsg: `remove runner workspace: ${err.message}` });
    }
    try {
      this.client.SendEvents(ctx, task.ID, [
        new RunnerTaskEvent({ Seq: 1, Type: "system", Data: "run sandbox and workspace removed", Ts: new Date() }),
      ]);
    } catch {
      // 忽略清理事件上报失败。
    }
    return new execResult({ status: RunnerTaskSuccess, exitCode: 0, result: "run sandbox and workspace removed" });
  }

  /**
   * 解析任务对应的宿主机工作区绝对路径（相对路径拼接到 `DefaultWorkspaceRoot` 下，空路径回退到按任务 ID 隔离目录）。
   * 使用场景：所有任务执行与清理逻辑解析工作区路径。
   *
   * @param {Object} task 任务对象（`domain.RunnerTask`）。
   * @returns {string} 宿主机工作区绝对路径。
   */
  taskWorkspace(task) {
    const ws = (task.Workspace ?? "").trim();
    if (ws === "") {
      return this.defaultWorkspace(task.ID);
    }
    if (path.isAbsolute(ws)) {
      return ws;
    }
    return path.join(this.cfg.DefaultWorkspaceRoot, ...ws.split("/"));
  }

  /**
   * 执行终端脚本任务（`sh -lc <command>`）：检出仓库、准备人工上下文与工作区、配置 MCP 与 Git 凭据并在沙箱或本机运行。
   * 使用场景：工作流脚本节点与验证门禁命令执行。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {Object} task 任务对象（`domain.RunnerTask`）。
   * @returns {Promise<Object>} 异步返回 `execResult`。
   */
  async executeTerminal(ctx, task) {
    const { execResult } = require("./exec.js");
    const { invocationGitCredentials } = require("./git_http.js");
    const { collectTaskOutputs, prepareInvocationWorkspace } = require("./outputs.js");
    const workspace = this.taskWorkspace(task);
    try {
      fs.mkdirSync(workspace, { recursive: true, mode: 0o755 });
    } catch (err) {
      return new execResult({ status: RunnerTaskFailed, errMsg: `workspace ${workspace}: ${err.message}` });
    }
    if (task.Invocation != null) {
      try {
        checkoutInvocationRepositories(
          WithRepositoryCacheFor(ctx, runnerTaskSandboxDriver(task)),
          workspace,
          task.Invocation
        );
      } catch (err) {
        return new execResult({ status: RunnerTaskFailed, errMsg: `repository checkout: ${err.message}` });
      }
      try {
        writeRunnerHumanContext(workspace, task.Invocation.HumanContext);
      } catch (err) {
        return new execResult({ status: RunnerTaskFailed, errMsg: `write human context: ${err.message}` });
      }
      try {
        prepareInvocationWorkspace(workspace, task.Invocation);
      } catch (err) {
        return new execResult({ status: RunnerTaskFailed, errMsg: err.message });
      }
    }
    let command = new CommandSpec({ Argv: ["sh", "-lc", task.Command], Provider: "script" });
    let sandbox = null;
    let releaseSandbox = () => {};
    if (task.Sandbox != null) {
      try {
        [sandbox, releaseSandbox] = this.acquireTaskSandbox(ctx, task);
      } catch (err) {
        return new execResult({ status: RunnerTaskFailed, errMsg: `create runner sandbox: ${err.message}` });
      }
    }
    try {
      const cleanups = [];
      try {
        if (task.Invocation != null) {
          let servers = task.Invocation.MCPCallServers;
          if (!servers || servers.length === 0) {
            servers = task.Invocation.Assets?.MCPServers ?? [];
          }
          const [bound] = PrepareMCPServers(
            { MCPServers: servers, MCPFiles: task.Invocation.Assets?.MCPFiles ?? [] },
            this.mcpTarget(false, task.Invocation.GitHTTPCredentials)
          );
          try {
            ProvisionMCPAssets(ctx, sandbox, workspace, bound, null);
          } catch (err) {
            return new execResult({ status: RunnerTaskFailed, errMsg: `provision MCP: ${err.message}` });
          }
          let env;
          try {
            env = ScriptMCPEnvironment(ctx, sandbox, workspace, bound.MCPServers);
          } catch (err) {
            return new execResult({ status: RunnerTaskFailed, errMsg: `prepare mcp call: ${err.message}` });
          }
          command = WithCommandEnvironment(command, env);
          command.Argv = BindMCPCallArgv(sandbox, command.Argv);
          let gitEnv;
          let closeGit;
          try {
            [gitEnv, closeGit] = RunGitEnvironment(
              ctx,
              sandbox,
              workspace,
              invocationGitCredentials(task.Invocation)
            );
          } catch (err) {
            return new execResult({ status: RunnerTaskFailed, errMsg: `prepare git credentials: ${err.message}` });
          }
          cleanups.push(closeGit);
          let cleanupSSH;
          try {
            cleanupSSH = BindGitSSH(ctx, sandbox, workspace, gitEnv, task.Invocation.GitSSHKeys);
          } catch (err) {
            return new execResult({ status: RunnerTaskFailed, errMsg: `prepare git credentials: ${err.message}` });
          }
          cleanups.push(cleanupSSH);
          command = WithCommandEnvironment(command, gitEnv);
        }
        let result;
        if (sandbox != null) {
          result = await this.executeSandboxProcess(ctx, task, sandbox, command);
        } else {
          result = await this.executeProcess(ctx, task, command.Argv, CommandEnvironment(command));
        }
        result.outputs = collectTaskOutputs(workspace, task.Invocation);
        return result;
      } finally {
        for (let i = cleanups.length - 1; i >= 0; i--) {
          if (typeof cleanups[i] === "function") {
            cleanups[i]();
          }
        }
      }
    } finally {
      releaseSandbox();
    }
  }

  /**
   * 构造指向本 Runner 所连控制面 `ServerURL` 的 `runtime.MCPTarget`。
   * 使用场景：装配平台托管 MCP 服务地址与 Git HTTPS 凭据映射。
   *
   * @param {boolean} requireCredentials 是否强制要求所需凭据齐备。
   * @param {...Object.<string, Object>} hostCredentials 可选主机 HTTPS 凭据映射表。
   * @returns {MCPTarget} 构造完成的 `MCPTarget` 实例。
   */
  mcpTarget(requireCredentials, ...hostCredentials) {
    const credentials = hostCredentials.length > 0 ? hostCredentials[0] : null;
    return new MCPTarget({
      ServerURL: this.cfg.ServerURL,
      GitHTTPCredentials: credentials,
      RequireCredentials: requireCredentials,
    });
  }

  /**
   * 在 Runner 本地执行工作流 Agent 调用节点：物化规则/技能/MCP 资产、检出仓库（支持失败回退由 Agent 接管准备）、
   * 绑定个人/本地登录凭据与 Git/MCP 辅助脚本、运行 CLI 并采集声明的产物与输出。
   * 使用场景：工作流派发给远程 Runner 的 Agent 节点任务。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {Object} task 任务对象（`domain.RunnerTask`）。
   * @returns {Promise<[Object, Object.<string, string> | null]>} 二元组 `[execResult, artifacts]`。
   */
  async executeInvocation(ctx, task) {
    const { execResult } = require("./exec.js");
    const { invocationGitCredentials, invocationGitHTTPContext } = require("./git_http.js");
    const { collectTaskOutputs, prepareInvocationWorkspace } = require("./outputs.js");
    const inv = task.Invocation;
    const workspace = this.taskWorkspace(task);
    try {
      fs.mkdirSync(workspace, { recursive: true, mode: 0o755 });
    } catch (err) {
      return [new execResult({ status: RunnerTaskFailed, errMsg: `workspace ${workspace}: ${err.message}` }), null];
    }
    let checkoutErr = null;
    try {
      checkoutInvocationRepositories(WithRepositoryCacheFor(ctx, runnerTaskSandboxDriver(task)), workspace, inv);
    } catch (err) {
      checkoutErr = err;
    }
    const repositoryFallback = checkoutErr != null && inv.RepositoryPreparationFallback && !(ctx && ctx.aborted);
    if (checkoutErr != null) {
      if (!repositoryFallback) {
        return [
          new execResult({ status: RunnerTaskFailed, errMsg: `repository checkout: ${checkoutErr.message}` }),
          null,
        ];
      }
      task.Prompt = GitPreparationFallbackPrompt(invocationRepositoryContexts(inv), checkoutErr.message) + task.Prompt;
    }
    try {
      writeRunnerHumanContext(workspace, inv.HumanContext);
    } catch (err) {
      return [new execResult({ status: RunnerTaskFailed, errMsg: `write human context: ${err.message}` }), null];
    }
    try {
      prepareInvocationWorkspace(workspace, inv);
    } catch (err) {
      return [new execResult({ status: RunnerTaskFailed, errMsg: err.message }), null];
    }
    let driver = "runner";
    let sandbox = null;
    let releaseSandbox = () => {};
    if (task.Sandbox != null) {
      driver = task.Sandbox.Profile.Driver;
      try {
        [sandbox, releaseSandbox] = this.acquireTaskSandbox(ctx, task);
      } catch (err) {
        return [
          new execResult({ status: RunnerTaskFailed, errMsg: `create runner sandbox: ${err.message}` }),
          null,
        ];
      }
    }
    try {
      const cleanups = [];
      try {
        const target = this.mcpTarget(true, inv.GitHTTPCredentials);
        const sshRepoCount = (typeof inv.GitSSHRemotes === "function" ? inv.GitSSHRemotes() : []).length;
        target.SSHRepositoriesOnly = sshRepoCount > 0 && sshRepoCount === Math.max((inv.Repositories ?? []).length, 1);
        let boundAssets;
        try {
          [boundAssets] = PrepareMCPServers(inv.Assets, target);
        } catch (err) {
          return [
            new execResult({ status: RunnerTaskFailed, errMsg: `bind MCP credentials: ${err.message}` }),
            null,
          ];
        }
        try {
          ProvisionMCPAssets(ctx, sandbox, workspace, boundAssets, null);
        } catch (err) {
          return [new execResult({ status: RunnerTaskFailed, errMsg: `provision MCP: ${err.message}` }), null];
        }
        const executor = this.invocationExecutor(task);
        let browserMCP = null;
        if (BrowserWantedForExecutor(executor.Kind)) {
          browserMCP = EnsureSandboxBrowser(ctx, sandbox, workspace, inv.RunID, null);
        }
        let prepared;
        try {
          prepared = this.executor.PrepareRemote(
            workspace,
            new RemoteInvocation({
              InvocationID: inv.InvocationID,
              Executor: executor,
              Agent: inv.Agent,
              Assets: boundAssets,
              Prompt: task.Prompt,
              Options: new InvocationOptions({
                RunID: inv.RunID,
                NodeID: inv.NodeID,
                ResumeSessionID: inv.ResumeSessionID,
                GateResultPath: inv.GateResultPath,
                Repositories: invocationRepositoryContexts(inv),
                BrowserMCP: browserMCP,
                RunnerLogin: inv.CredentialSource === RuntimeAuthLocal,
              }),
              Driver: driver,
            })
          );
        } catch (err) {
          return [
            new execResult({ status: RunnerTaskFailed, errMsg: `prepare invocation: ${err.message}` }),
            null,
          ];
        }
        if (prepared.Builtin) {
          if (repositoryFallback) {
            return [
              new execResult({
                status: RunnerTaskFailed,
                errMsg: "builtin executor cannot recover a failed repository checkout",
              }),
              null,
            ];
          }
          try {
            this.client.StartTask(ctx, task.ID);
          } catch (err) {
            return [new execResult({ status: RunnerTaskFailed, errMsg: `start: ${err.message}` }), null];
          }
          try {
            this.client.SendEvents(ctx, task.ID, [
              new RunnerTaskEvent({
                Seq: 1,
                Type: "system",
                Data: "builtin executor completed in-process",
                Ts: new Date(),
              }),
            ]);
          } catch {
            // 忽略事件上报失败。
          }
          return [
            new execResult({
              status: RunnerTaskSuccess,
              exitCode: 0,
              result: prepared.BuiltinResult,
              outputs: collectTaskOutputs(workspace, inv),
            }),
            collectRunnerInvocationArtifacts(workspace, inv),
          ];
        }
        let argv = prepared.Command.Argv;
        if (sandbox == null || (task.Sandbox.Profile.Driver ?? "").toLowerCase() !== "docker") {
          argv = resolveCommandPath(argv);
        }
        let credentialEnv;
        try {
          [argv, credentialEnv] = bindInvocationCredentials(inv, prepared.Command.CredentialBindings, argv);
        } catch (err) {
          return [new execResult({ status: RunnerTaskFailed, errMsg: err.message }), null];
        }
        if (IsAgentCLI(prepared.Command.Provider)) {
          let agentEnv;
          try {
            if (inv.CredentialSource === RuntimeAuthLocal && SupportsRunnerLogin(prepared.Command.Provider)) {
              let cleanupLogin;
              [agentEnv, cleanupLogin] = PrepareRunnerAgentCLILogin(sandbox, prepared.Command);
              if (cleanupLogin != null) {
                cleanups.push(() => {
                  try {
                    cleanupLogin();
                  } catch (err) {
                    console.log(`task ${task.ID}: clean sandbox CLI login: ${err.message}`);
                  }
                });
              }
            } else {
              const cred = new ProviderCredential({
                APIKey: inv.AgentCLIAPIKey,
                BaseURL: inv.AgentCLIBaseURL,
                Protocol: inv.AgentCLIProtocol,
                Models: inv.AgentCLIModels,
              });
              [argv, agentEnv] = BindAgentCLICommand(sandbox, workspace, prepared.Command, cred, argv);
            }
          } catch (err) {
            return [new execResult({ status: RunnerTaskFailed, errMsg: err.message }), null];
          }
          Object.assign(credentialEnv, agentEnv ?? {});
        } else if (sandbox != null && inv.CredentialSource === RuntimeAuthPersonal && prepared.Command.PrivateHome) {
          try {
            credentialEnv = bindSandboxPrivateHome(workspace, task.Sandbox.Profile.Driver, task.Provider, credentialEnv);
          } catch (err) {
            return [new execResult({ status: RunnerTaskFailed, errMsg: err.message }), null];
          }
        } else if (sandbox != null && inv.CredentialSource === RuntimeAuthLocal && prepared.Command.PrivateHome) {
          let loginEnv;
          let cleanupLogin;
          try {
            [loginEnv, cleanupLogin] = PrepareRunnerSandboxLogin(
              sandbox,
              prepared.Command.Provider,
              inv.RunID,
              inv.NodeID
            );
          } catch (err) {
            return [new execResult({ status: RunnerTaskFailed, errMsg: err.message }), null];
          }
          if (cleanupLogin != null) {
            cleanups.push(() => {
              try {
                cleanupLogin();
              } catch (err) {
                console.log(`task ${task.ID}: clean sandbox CLI login: ${err.message}`);
              }
            });
          }
          Object.assign(credentialEnv, loginEnv ?? {});
        }
        const commandEnv = CommandEnvironment(prepared.Command);
        Object.assign(commandEnv, this.taskManagedEnvironment(task) ?? {});
        if ((prepared.Command.HookOutput ?? "") !== "") {
          commandEnv["AGENTFLOW_HOOK_OUTPUT"] = prepared.Command.HookOutput;
        }
        Object.assign(commandEnv, credentialEnv ?? {});
        if ((prepared.Command.CredentialBindings ?? []).includes(BindGit)) {
          let gitEnv;
          let closeGit;
          try {
            [gitEnv, closeGit] = RunGitEnvironment(ctx, sandbox, workspace, invocationGitCredentials(inv));
          } catch (err) {
            return [new execResult({ status: RunnerTaskFailed, errMsg: `prepare git credentials: ${err.message}` }), null];
          }
          cleanups.push(closeGit);
          let cleanupSSH;
          try {
            cleanupSSH = BindGitSSH(ctx, sandbox, workspace, gitEnv, inv.GitSSHKeys);
          } catch (err) {
            return [new execResult({ status: RunnerTaskFailed, errMsg: `prepare git credentials: ${err.message}` }), null];
          }
          cleanups.push(cleanupSSH);
          Object.assign(commandEnv, gitEnv ?? {});
        }
        if ((prepared.Command.CredentialBindings ?? []).includes(BindMCP)) {
          let servers = inv.MCPCallServers;
          if (!servers || servers.length === 0) {
            servers = boundAssets.MCPServers;
          } else {
            const [gateAssets] = PrepareMCPServers(
              { MCPServers: servers },
              this.mcpTarget(false, inv.GitHTTPCredentials)
            );
            servers = gateAssets.MCPServers;
          }
          let mcpEnv;
          try {
            mcpEnv = ScriptMCPEnvironment(ctx, sandbox, workspace, servers);
          } catch (err) {
            return [new execResult({ status: RunnerTaskFailed, errMsg: `prepare mcp call: ${err.message}` }), null];
          }
          Object.assign(commandEnv, mcpEnv ?? {});
          argv = BindMCPCallArgv(sandbox, argv);
        }
        let result;
        if (sandbox != null) {
          let command = new CommandSpec({ ...prepared.Command, Argv: argv });
          command = WithCommandEnvironment(command, commandEnv);
          result = await this.executeSandboxProcess(ctx, task, sandbox, command);
        } else {
          result = await this.executeProcess(ctx, task, argv, commandEnv);
        }
        result.outputs = collectTaskOutputs(workspace, inv);
        if (result.status !== RunnerTaskSuccess) {
          return [result, null];
        }
        if (repositoryFallback) {
          try {
            VerifyGitPreparation(invocationGitHTTPContext(ctx, inv), workspace, invocationRepositoryContexts(inv));
          } catch (err) {
            return [
              new execResult({
                status: RunnerTaskFailed,
                errMsg: `Agent repository preparation failed validation: ${err.message}`,
              }),
              null,
            ];
          }
        }
        const artifacts = collectRunnerInvocationArtifacts(workspace, inv);
        return [result, artifacts];
      } finally {
        for (let i = cleanups.length - 1; i >= 0; i--) {
          if (typeof cleanups[i] === "function") {
            cleanups[i]();
          }
        }
      }
    } finally {
      releaseSandbox();
    }
  }

  /**
   * 执行内置 mock 执行器任务：回显提示词，使完整注册/领取/执行/完成链路无需真实 CLI 即可验证。
   * 使用场景：集成测试或连通性自检。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {Object} task 任务对象（`domain.RunnerTask`）。
   * @returns {Object} 执行结果对象（`execResult`）。
   */
  executeMock(ctx, task) {
    const { execResult, newEventBatcher } = require("./exec.js");
    const batcher = newEventBatcher(task, this.client);
    try {
      this.client.StartTask(ctx, task.ID);
    } catch (err) {
      return new execResult({ status: RunnerTaskFailed, errMsg: `start: ${err.message}` });
    }
    batcher.addLine("stdout", "MOCK " + task.Prompt);
    batcher.flush(ctx);
    return new execResult({ status: RunnerTaskSuccess, exitCode: 0, result: "MOCK " + task.Prompt });
  }

  /**
   * 返回未指定相对路径时的默认任务工作区路径（`<DefaultWorkspaceRoot>/<taskID>`）。
   * 使用场景：`taskWorkspace` 在 `task.Workspace` 为空时的回退路径。
   *
   * @param {string} taskID 任务 ID。
   * @returns {string} 默认任务目录绝对路径。
   */
  defaultWorkspace(taskID) {
    return path.join(this.cfg.DefaultWorkspaceRoot, taskID);
  }
}

/**
 * 等待指定毫秒数或直到 `AbortSignal` 中止。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {number} ms 等待毫秒数。
 * @returns {Promise<boolean>} 正常到期返回 `true`，被取消返回 `false`。
 */
function waitOrAbort(ctx, ms) {
  if (ctx && ctx.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      if (ctx) {
        ctx.removeEventListener("abort", onAbort);
      }
      resolve(true);
    }, ms);
    if (ctx) {
      ctx.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * 返回默认的 Runner 状态文件路径（`~/.agentflow-runner/state.json`）。
 * 使用场景：`New` 在未显式指定 `Config.StatePath` 时调用。
 *
 * @returns {string} 状态文件绝对路径。
 */
function DefaultStatePath() {
  const home = os.homedir();
  if (!home) {
    throw new Error("cannot determine user home directory");
  }
  return path.join(home, ".agentflow-runner", "state.json");
}

/**
 * 根据配置校验并初始化新的 `Daemon` 实例，填充默认并发、周期与工作区根目录并设置仓库缓存根目录。
 * 使用场景：Runner 进程启动入口构造守护进程实例。
 *
 * @param {Config} cfg 守护进程配置对象。
 * @returns {Daemon} 初始化完成的 `Daemon` 实例。
 */
function New(cfg) {
  const c = new Config(cfg);
  c.ManagedCLIRoot = c.ManagedCLIRoot.trim();
  c.ServerURL = trimTrailingSlash(c.ServerURL);
  if (c.ServerURL === "") {
    throw new Error("server URL is required");
  }
  if (c.BootstrapToken === "") {
    throw new Error("bootstrap token is required");
  }
  if (c.StatePath === "") {
    c.StatePath = DefaultStatePath();
  }
  if (c.MaxConcurrency < 1) {
    c.MaxConcurrency = 1;
  }
  if (c.MaxConcurrency > 32) {
    c.MaxConcurrency = 32;
  }
  if (c.HeartbeatInterval <= 0) {
    c.HeartbeatInterval = 30 * 1000;
  }
  if (c.LongPollTimeout <= 0) {
    c.LongPollTimeout = 35 * 1000;
  }
  if (c.DefaultWorkspaceRoot === "") {
    c.DefaultWorkspaceRoot = path.join(os.homedir(), ".agentflow-runner", "workspace");
  }
  if (c.Name === "") {
    c.Name = os.hostname();
  }
  try {
    SetRepositoryCacheRoot(c.DefaultWorkspaceRoot);
  } catch (err) {
    console.log(`repository cache disabled: ${err.message}`);
  }
  return new Daemon({
    cfg: c,
    client: NewClient(c.ServerURL),
    executor: NewExecutorRunner(),
    controls: {},
    pendingControls: {},
  });
}

/**
 * 去除字符串末尾全部 `/` 字符。
 * 使用场景：`New` 规范化 `ServerURL`。
 *
 * @param {string} s 原始字符串。
 * @returns {string} 去除末尾斜杠后的字符串。
 */
function trimTrailingSlash(s) {
  let out = s ?? "";
  while (out.length > 0 && out[out.length - 1] === "/") {
    out = out.slice(0, -1);
  }
  return out;
}

/**
 * 枚举所有 `agentflow-rt-` 前缀的 Docker 容器，删除挂载源落在目标 `workspace` 下的容器及其临时镜像。
 * 使用场景：`executeRunCleanup` 清理 Docker 沙箱遗留容器。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 待清理的运行工作区绝对路径。
 * @returns {void} 无返回值。
 */
function cleanupDockerWorkspace(ctx, workspace) {
  const whichCmd = process.platform === "win32" ? "where" : "which";
  if (spawnSync(whichCmd, ["docker"]).status !== 0) {
    return;
  }
  const psRes = spawnSync("docker", ["ps", "-aq", "--filter", "name=^/agentflow-rt-"], { encoding: "utf8" });
  const psOut = (psRes.stdout ?? "") + (psRes.stderr ?? "");
  if (psRes.error || psRes.status !== 0) {
    const err = psRes.error ?? new Error(`exit status ${psRes.status}`);
    throw new Error(`list containers: ${err.message}: ${psOut.trim()}`, { cause: err });
  }
  for (const id of psOut.trim().split(/\s+/).filter(Boolean)) {
    const mountRes = spawnSync("docker", ["inspect", "-f", "{{range .Mounts}}{{println .Source}}{{end}}", id], {
      encoding: "utf8",
    });
    const mountOut = (mountRes.stdout ?? "") + (mountRes.stderr ?? "");
    if (mountRes.error || mountRes.status !== 0) {
      const mountErr = mountRes.error ?? new Error(`exit status ${mountRes.status}`);
      if (dockerObjectGone(mountOut, mountErr)) {
        continue;
      }
      throw new Error(`inspect container ${id} mounts: ${mountErr.message}: ${mountOut.trim()}`, { cause: mountErr });
    }
    let belongsToRun = false;
    for (const source of mountOut.trim().split(/\s+/).filter(Boolean)) {
      if (workspaceContainsPath(workspace, source)) {
        belongsToRun = true;
        break;
      }
    }
    if (!belongsToRun) {
      continue;
    }
    const imageRes = spawnSync("docker", ["inspect", "-f", "{{.Config.Image}}", id], { encoding: "utf8" });
    const image = (imageRes.stdout ?? "").trim();
    const rmRes = spawnSync("docker", ["rm", "-f", id], { encoding: "utf8" });
    const rmOut = (rmRes.stdout ?? "") + (rmRes.stderr ?? "");
    if (rmRes.error || rmRes.status !== 0) {
      const rmErr = rmRes.error ?? new Error(`exit status ${rmRes.status}`);
      if (dockerObjectGone(rmOut, rmErr)) {
        continue;
      }
      throw new Error(`remove container ${id}: ${rmErr.message}: ${rmOut.trim()}`, { cause: rmErr });
    }
    if (image.startsWith("agentflow-tmp-rt-")) {
      spawnSync("docker", ["rmi", "-f", image]);
    }
  }
}

/**
 * 判断 Docker 命令失败是否因为目标容器在列出后已被移除。
 * 使用场景：`cleanupDockerWorkspace` 容忍并发退出并自动移除的容器。
 *
 * @param {string} output 命令输出文本。
 * @param {Error | null} err 错误对象。
 * @returns {boolean} 是否为容器已不存在错误。
 */
function dockerObjectGone(output, err) {
  if (err == null) {
    return false;
  }
  const msg = ((output ?? "") + "\n" + String(err.message ?? err)).toLowerCase();
  return msg.includes("no such object") || msg.includes("no such container") || msg.includes("container not found");
}

/**
 * 判断候选宿主机路径是否位于目标 `workspace` 目录树内部（含自身）。
 * 使用场景：`cleanupDockerWorkspace` 判断容器挂载源是否归属当前运行。
 *
 * @param {string} workspace 运行工作区路径。
 * @param {string} candidate 候选宿主机挂载源路径。
 * @returns {boolean} 是否位于工作区目录树内。
 */
function workspaceContainsPath(workspace, candidate) {
  const root = path.resolve(workspace);
  const target = path.resolve(candidate);
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/**
 * 将人工补充上下文写入工作区根目录下的 `human-context.md`；内容为空则跳过。
 * 使用场景：`executeTerminal` 与 `executeInvocation` 执行前落盘人工提示。
 *
 * @param {string} workspace 工作区目录路径。
 * @param {string} humanContext 人工补充上下文文本。
 * @returns {void} 无返回值。
 */
function writeRunnerHumanContext(workspace, humanContext) {
  const filePath = path.join(workspace, "human-context.md");
  const trimmed = (humanContext ?? "").trim();
  if (trimmed === "") {
    return;
  }
  fs.writeFileSync(filePath, "# 人工补充上下文\n\n" + trimmed + "\n", { mode: 0o644 });
}

/**
 * 按任务声明的产物契约读取工作区中不超过 `maxArtifactUploadBytes` 的产物文件内容。
 * 使用场景：终端脚本或 Agent 调用成功后随完成接口上报产物内容。
 *
 * @param {string} workspace 工作区目录路径。
 * @param {Object | null} inv 任务调用配置（`*domain.RunnerInvocation`）。
 * @returns {Object.<string, string> | null} 产物名到文本内容的映射表；无产物时返回 `null`。
 */
function collectRunnerInvocationArtifacts(workspace, inv) {
  if (inv == null) {
    return null;
  }
  let base = workspace;
  const dir = safeRunnerRepoDir(inv.ArtifactDirectory);
  if (dir !== "") {
    base = path.join(workspace, dir);
  }
  const artifacts = {};
  for (const contract of inv.Artifacts ?? []) {
    if ((contract.Path ?? "").trim() === "") {
      continue;
    }
    try {
      const data = fs.readFileSync(path.join(base, ...contract.Path.split("/")));
      if (data.length > maxArtifactUploadBytes) {
        continue;
      }
      artifacts[contract.Name] = data.toString("utf8");
    } catch {
      continue;
    }
  }
  if (Object.keys(artifacts).length === 0) {
    return null;
  }
  return artifacts;
}

/**
 * 获取调用配置携带的仓库列表：优先 `Repositories`，兼容历史单仓库 `Repository` 字段。
 * 使用场景：检出仓库、构造仓库上下文及输出采集。
 *
 * @param {Object | null} inv 任务调用配置。
 * @returns {Array<Object> | null} `domain.RunnerRepository` 列表。
 */
function invocationRepositories(inv) {
  if (inv == null) {
    return null;
  }
  if ((inv.Repositories ?? []).length === 0 && inv.Repository != null) {
    return [inv.Repository];
  }
  return inv.Repositories ?? [];
}

/**
 * 将 `RunnerInvocation` 中的仓库配置转换为 `domain.RepositoryContext` 列表。
 * 使用场景：组装 `runtime.InvocationOptions` 与 Git 准备回退提示。
 *
 * @param {Object | null} inv 任务调用配置。
 * @returns {Array<RepositoryContext> | null} 仓库上下文数组。
 */
function invocationRepositoryContexts(inv) {
  if (inv == null) {
    return null;
  }
  const repositories = invocationRepositories(inv) ?? [];
  return repositories.map(
    (repository) =>
      new RepositoryContext({
        RepositoryID: repository.RepositoryID,
        Name: repository.Name,
        WorkspaceDir: repository.Dir,
        CloneURL: repository.CloneURL,
        BaseBranch: repository.Ref,
        WorkBranch: repository.WorkBranch,
        RequireExistingWorkBranch: repository.RequireExistingWorkBranch,
      })
  );
}

/**
 * 为个人 API Key 模式的沙箱执行创建隔离的 `HOME` / `TMPDIR`（及 `CODEX_HOME` / `CLAUDE_CONFIG_DIR`）。
 * 使用场景：`executeInvocation` 隔离宿主机登录态，仅使用个人保存的 API Key。
 *
 * @param {string} workspace 工作区目录路径。
 * @param {string} driver 沙箱驱动名。
 * @param {string} provider 执行器 provider 名称。
 * @param {Object.<string, string> | null} env 已有环境变量映射。
 * @returns {Object.<string, string>} 注入隔离路径后的环境变量映射。
 */
function bindSandboxPrivateHome(workspace, driver, provider, env) {
  const home = path.join(workspace, ".agentflow", "private-home", provider);
  const tmp = path.join(workspace, ".agentflow", "tmp", provider);
  try {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new Error(`create sandbox private home: ${err.message}`, { cause: err });
  }
  try {
    fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new Error(`create sandbox private temp: ${err.message}`, { cause: err });
  }
  const out = env ?? {};
  if ((driver ?? "").toLowerCase() === "docker") {
    out["HOME"] = path.posix.join("/workspace", ".agentflow", "private-home", provider);
    out["TMPDIR"] = path.posix.join("/workspace", ".agentflow", "tmp", provider);
  } else {
    out["HOME"] = home;
    out["TMPDIR"] = tmp;
  }
  switch (provider) {
    case "codex":
      fs.mkdirSync(path.join(home, ".codex"), { recursive: true, mode: 0o700 });
      out["CODEX_HOME"] = path.posix.join(out["HOME"].replace(/\\/g, "/"), ".codex");
      break;
    case "claude-code":
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true, mode: 0o700 });
      out["CLAUDE_CONFIG_DIR"] = path.posix.join(out["HOME"].replace(/\\/g, "/"), ".claude");
      break;
    default:
      break;
  }
  return out;
}

/**
 * 将执行器声明的封闭凭据绑定列表映射到进程参数与环境变量：
 * 本地模式不覆盖 CLI 登录态，个人模式仅注入所选执行器的个人 API Key 与端点。
 * 使用场景：`executeInvocation` 启动 CLI 前绑定认证信息。
 *
 * @param {Object} inv 任务调用配置（`domain.RunnerInvocation`）。
 * @param {string[]} bindings 凭据绑定列表（`[]runtime.CredentialBinding`）。
 * @param {string[]} argv 原始命令行参数数组。
 * @returns {[string[], Object.<string, string>]} 二元组 `[updatedArgv, env]`。
 */
function bindInvocationCredentials(inv, bindings, argv) {
  const env = {};
  const personal = inv.CredentialSource === RuntimeAuthPersonal;
  let nextArgv = argv;
  for (const binding of bindings ?? []) {
    switch (binding) {
      case BindCodeBuddy: {
        const key = (inv.CodeBuddyAPIKey ?? "").trim();
        if (key === "") {
          throw new Error("CodeBuddy 个人 API Key 未配置");
        }
        env["CODEBUDDY_API_KEY"] = key;
        env["CODEBUDDY_BASE_URL"] = (inv.CodeBuddyBaseURL ?? "").trim();
        const netEnv = (inv.CodeBuddyInternetEnvironment ?? "").trim();
        if (netEnv !== "") {
          env["CODEBUDDY_INTERNET_ENVIRONMENT"] = netEnv;
        }
        break;
      }
      case BindCodex: {
        if (!personal) {
          continue;
        }
        const key = (inv.CodexAPIKey ?? "").trim();
        if (key === "") {
          throw new Error("Codex 个人 API Key 未配置");
        }
        env["CODEX_API_KEY"] = key;
        nextArgv = CodexUserProviderArgv(nextArgv, inv.CodexBaseURL);
        break;
      }
      case BindClaudeCode: {
        if (!personal) {
          continue;
        }
        const key = (inv.ClaudeCodeAPIKey ?? "").trim();
        if (key === "") {
          throw new Error("Claude Code 个人 API Key 未配置");
        }
        env["ANTHROPIC_API_KEY"] = key;
        BindClaudeCodeEndpoint(env, inv.ClaudeCodeBaseURL);
        break;
      }
      case BindGit:
      case BindMCP:
      case BindAgentCLI:
        continue;
      default:
        break;
    }
  }
  return [nextArgv, env];
}

/**
 * 检出调用配置携带的全部仓库到各自相对子目录，记录基线并按需写入本地 Git 提交身份。
 * 使用场景：`executeTerminal`、`executeInvocation` 及工作区预检准备代码仓库。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 工作区根目录路径。
 * @param {Object | null} inv 任务调用配置。
 * @param {...boolean} refreshClean 可选标志，为 `true` 时复用目录执行干净刷新。
 * @returns {void} 无返回值。
 */
function checkoutInvocationRepositories(ctx, workspace, inv, ...refreshClean) {
  const { invocationGitHTTPContext } = require("./git_http.js");
  const { checkoutRepositoryForPreparation } = require("./repository_checkout.js");
  if (inv == null) {
    return;
  }
  ctx = WithSSHKeys(ctx, inv.GitSSHKeys);
  ctx = invocationGitHTTPContext(ctx, inv);
  const repos = invocationRepositories(inv) ?? [];
  for (const repo of repos) {
    if ((repo.CloneURL ?? "").trim() === "") {
      continue;
    }
    let target = workspace;
    const dir = safeRunnerRepoDir(repo.Dir);
    if (dir !== "") {
      target = path.join(workspace, dir);
      try {
        fs.mkdirSync(target, { recursive: true, mode: 0o755 });
      } catch (err) {
        throw new Error(`create repository directory ${dir}: ${err.message}`, { cause: err });
      }
    }
    const refresh = refreshClean.length > 0 && Boolean(refreshClean[0]);
    checkoutRepositoryForPreparation(ctx, target, repo, refresh);
    RecordBaseline(target, repo.Ref);
    configureRepositoryGitIdentity(ctx, target, inv.GitUserName, inv.GitUserEmail);
  }
}

/**
 * 为检出仓库写入本地 `user.name` 与 `user.email`（任一为空时跳过）。
 * 使用场景：`checkoutInvocationRepositories` 完成检出后配置提交者信息。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 仓库目录路径。
 * @param {string} name Git 用户名。
 * @param {string} email Git 邮箱。
 * @returns {void} 无返回值。
 */
function configureRepositoryGitIdentity(ctx, workspace, name, email) {
  name = (name ?? "").trim();
  email = (email ?? "").trim();
  if (name === "" || email === "") {
    return;
  }
  for (const item of [
    { key: "user.name", value: name },
    { key: "user.email", value: email },
  ]) {
    const res = spawnSync("git", ["-C", workspace, "config", "--local", item.key, item.value], { encoding: "utf8" });
    if (res.error || res.status !== 0) {
      const err = res.error ?? new Error(`exit status ${res.status}`);
      const output = ((res.stdout ?? "") + (res.stderr ?? "")).trim();
      throw new Error(`configure git ${item.key}: ${err.message} (${output})`, { cause: err });
    }
  }
}

/**
 * 提取任务的沙箱驱动名称，未指定时默认返回 `"local"`。
 * 使用场景：选择仓库缓存策略与沙箱路径规则。
 *
 * @param {Object} task 任务对象（`domain.RunnerTask`）。
 * @returns {string} 沙箱驱动名称。
 */
function runnerTaskSandboxDriver(task) {
  if (task.Sandbox == null || (task.Sandbox.Profile?.Driver ?? "").trim() === "") {
    return "local";
  }
  return task.Sandbox.Profile.Driver.trim();
}

/**
 * 规范化仓库相对工作目录并拒绝路径穿越、绝对路径或工作区根目录本身。
 * 使用场景：多仓库检出与产物/输出路径安全校验。
 *
 * @param {string} dir 原始相对目录字符串。
 * @returns {string} 安全相对路径；不合法时返回 `""`。
 */
function safeRunnerRepoDir(dir) {
  const trimmed = (dir ?? "").trim();
  if (trimmed === "") {
    return "";
  }
  const clean = path.normalize(trimmed.replace(/\//g, path.sep));
  if (clean === "." || clean === ".." || path.isAbsolute(clean) || clean.startsWith(".." + path.sep)) {
    return "";
  }
  return clean;
}

/**
 * 检出单个仓库到目标工作区（默认非干净刷新模式）。
 * 使用场景：`alignBaseline` 等需要单仓库检出的入口调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 目标目录路径。
 * @param {Object} repo 仓库配置（`domain.RunnerRepository`）。
 * @returns {void} 无返回值。
 */
function checkoutRepository(ctx, workspace, repo) {
  const { checkoutRepositoryForPreparation } = require("./repository_checkout.js");
  checkoutRepositoryForPreparation(ctx, workspace, repo, false);
}

/**
 * 执行全新仓库克隆（优先本地镜像缓存加速，否则走 `gitwork.Watch`），并根据分支模式检出或创建工作分支。
 * 使用场景：`checkoutRepositoryForPreparation` 在目录尚未初始化 `.git` 时调用。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 目标工作区目录路径。
 * @param {Object} repo 仓库配置（`domain.RunnerRepository`）。
 * @returns {void} 无返回值。
 */
function cloneRepository(ctx, workspace, repo) {
  const { cloneFromRepositoryCache } = require("./repository_cache.js");
  if (repo.RequireExistingWorkBranch && (repo.WorkBranch ?? "").trim() === "") {
    throw new Error("继续已有分支时必须指定工作分支");
  }
  let info;
  try {
    info = fs.statSync(workspace);
  } catch {
    throw new Error(`clone workspace is not a directory: ${workspace}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`clone workspace is not a directory: ${workspace}`);
  }
  const url = (repo.CloneURL ?? "").trim();
  try {
    ValidateRemoteURL(url, true);
  } catch (err) {
    throw new Error(`git clone: ${err.message}`, { cause: err });
  }
  const args = ["clone", "--progress"];
  const ref = (repo.Ref ?? "").trim();
  if (ref !== "") {
    args.push("--branch", ref);
  }
  args.push("--", url, ".");
  const watch = runnerCloneWatch(repo);
  ctx = procwatch.WithObserver(ctx, (event) => {
    console.log(`runner checkout: ${event.Message}`);
  });
  const gitCtx = repositoryGitContext(ctx, repo);
  const cached = cloneFromRepositoryCache(gitCtx, workspace, repo, watch);
  if (!cached) {
    try {
      Watch(gitCtx, workspace, watch, ...args);
    } catch (err) {
      const tail = err?.output ?? "";
      throw new Error(
        `git clone ${StripURLCredentials(repo.CloneURL)}: ${err.message} (${cloneOutput(Buffer.from(tail, "utf8"), repo.GitToken)})`,
        { cause: err }
      );
    }
  }
  if (repo.RequireExistingWorkBranch) {
    checkoutExistingRepositoryBranch(ctx, workspace, repo);
    return;
  }
  if (repo.CreateNewWorkBranch) {
    createNewRepositoryBranch(ctx, workspace, repo);
    return;
  }
  const workBranch = (repo.WorkBranch ?? "").trim();
  if (workBranch !== "" && workBranch !== ref) {
    const remoteRef = "refs/remotes/origin/" + workBranch;
    const showRes = spawnSync("git", ["-C", workspace, "show-ref", "--verify", "--quiet", remoteRef]);
    if (showRes.status === 0) {
      const coRes = spawnSync("git", ["-C", workspace, "checkout", "--quiet", "-b", workBranch, "--track", "origin/" + workBranch]);
      if (coRes.error || coRes.status !== 0) {
        const out = Buffer.concat([coRes.stdout ?? Buffer.alloc(0), coRes.stderr ?? Buffer.alloc(0)]);
        const err = coRes.error ?? new Error(`exit status ${coRes.status}`);
        throw new Error(`git checkout work branch ${workBranch}: ${err.message} (${cloneOutput(out, repo.GitToken)})`, {
          cause: err,
        });
      }
    } else {
      const coRes = spawnSync("git", ["-C", workspace, "checkout", "--quiet", "-b", workBranch]);
      if (coRes.error || coRes.status !== 0) {
        const out = Buffer.concat([coRes.stdout ?? Buffer.alloc(0), coRes.stderr ?? Buffer.alloc(0)]);
        const err = coRes.error ?? new Error(`exit status ${coRes.status}`);
        throw new Error(`git create work branch ${workBranch}: ${err.message} (${cloneOutput(out, repo.GitToken)})`, {
          cause: err,
        });
      }
    }
  }
}

/**
 * 按仓库是否启用 SSH 为上下文绑定对应的远端标识（`WithSSHRemote` 或 `WithHTTPRemote`）。
 * 使用场景：执行仓库级 Git 命令前装配认证作用域。
 *
 * @param {Object} ctx 上下文对象。
 * @param {Object} repo 仓库配置（`domain.RunnerRepository`）。
 * @returns {Object} 绑定远端后的上下文对象。
 */
function repositoryGitContext(ctx, repo) {
  if (repo.UseSSH) {
    return WithSSHRemote(ctx, repo.CloneURL);
  }
  return WithHTTPRemote(ctx, repo.CloneURL);
}

/**
 * 拉取并检出用户指定的已有远端工作分支（若远端不存在则报错，绝不凭空创建）。
 * 使用场景：`branchMode=continue` 的克隆与复用检出。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 仓库目录路径。
 * @param {Object} repo 仓库配置。
 * @returns {void} 无返回值。
 */
function checkoutExistingRepositoryBranch(ctx, workspace, repo) {
  const branch = (repo.WorkBranch ?? "").trim();
  if (branch === "") {
    throw new Error("继续已有分支时必须指定工作分支");
  }
  const repoCtx = repositoryGitContext(ctx, repo);
  const trackingRef = "refs/remotes/origin/" + branch;
  try {
    C(repoCtx, workspace, "fetch", "--no-tags", "origin", "+refs/heads/" + branch + ":" + trackingRef);
  } catch (err) {
    throw new Error(`无法读取已有远端分支 ${branch}，请确认分支存在且有访问权限: ${err.message}`, { cause: err });
  }
  const [, ok] = RevParse(repoCtx, workspace, trackingRef);
  if (!ok) {
    throw new Error(`找不到已有远端分支 ${branch}`);
  }
  let current = "";
  try {
    current = C(repoCtx, workspace, "branch", "--show-current");
  } catch {
    current = "";
  }
  if (current.trim() === branch) {
    return;
  }
  const [, hasLocal] = RevParse(repoCtx, workspace, "refs/heads/" + branch);
  const args = hasLocal
    ? ["checkout", "--quiet", branch]
    : ["checkout", "--quiet", "-b", branch, "--track", "origin/" + branch];
  try {
    C(repoCtx, workspace, ...args);
  } catch (err) {
    throw new Error(`检出已有工作分支 ${branch}: ${err.message}`, { cause: err });
  }
}

/**
 * 在全新克隆中创建调用方命名的新工作分支；若远端已存在同名分支则拒绝覆盖。
 * 使用场景：`branchMode=new` 的全新检出。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 仓库目录路径。
 * @param {Object} repo 仓库配置。
 * @returns {void} 无返回值。
 */
function createNewRepositoryBranch(ctx, workspace, repo) {
  const branch = (repo.WorkBranch ?? "").trim();
  if (branch === "") {
    throw new Error("新建分支时必须指定工作分支");
  }
  const repoCtx = repositoryGitContext(ctx, repo);
  let out;
  try {
    out = C(repoCtx, workspace, "ls-remote", "--heads", "origin", "refs/heads/" + branch);
  } catch (err) {
    throw new Error(`无法确认远端分支 ${branch} 是否存在: ${err.message}`, { cause: err });
  }
  for (const line of out.split("\n")) {
    const trimmed = line.trim();
    const tabIdx = trimmed.indexOf("\t");
    if (tabIdx >= 0 && trimmed.slice(tabIdx + 1) === "refs/heads/" + branch) {
      throw new Error(`远端已存在分支 ${branch}，不能按新建分支处理；继续该分支请用 branchMode=continue`);
    }
  }
  const coRes = spawnSync("git", ["-C", workspace, "checkout", "--quiet", "-b", branch]);
  if (coRes.error || coRes.status !== 0) {
    const coOut = Buffer.concat([coRes.stdout ?? Buffer.alloc(0), coRes.stderr ?? Buffer.alloc(0)]);
    const err = coRes.error ?? new Error(`exit status ${coRes.status}`);
    throw new Error(`git create work branch ${branch}: ${err.message} (${cloneOutput(coOut, repo.GitToken)})`, {
      cause: err,
    });
  }
}

/**
 * 在已创建的复用检出中切换或从基线创建指定工作分支（仅检查本地引用）。
 * 使用场景：同一运行后续节点复用已有检出目录时恢复分支状态。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} workspace 仓库目录路径。
 * @param {Object} repo 仓库配置。
 * @returns {void} 无返回值。
 */
function checkoutCreatedRepositoryBranch(ctx, workspace, repo) {
  const branch = (repo.WorkBranch ?? "").trim();
  if (branch === "") {
    throw new Error("新建分支时必须指定工作分支");
  }
  const repoCtx = repositoryGitContext(ctx, repo);
  let current = "";
  try {
    current = C(repoCtx, workspace, "branch", "--show-current");
  } catch {
    current = "";
  }
  if (current.trim() === branch) {
    return;
  }
  const [, hasLocal] = RevParse(repoCtx, workspace, "refs/heads/" + branch);
  if (hasLocal) {
    try {
      C(repoCtx, workspace, "checkout", "--quiet", branch);
    } catch (err) {
      throw new Error(`检出工作分支 ${branch}: ${err.message}`, { cause: err });
    }
    return;
  }
  let base = (repo.Ref ?? "").trim();
  if (base === "") {
    base = "HEAD";
  } else {
    const [, hasRemoteBase] = RevParse(repoCtx, workspace, "refs/remotes/origin/" + base);
    if (hasRemoteBase) {
      base = "origin/" + base;
    }
  }
  const coRes = spawnSync("git", ["-C", workspace, "checkout", "--quiet", "-b", branch, base]);
  if (coRes.error || coRes.status !== 0) {
    const coOut = Buffer.concat([coRes.stdout ?? Buffer.alloc(0), coRes.stderr ?? Buffer.alloc(0)]);
    const err = coRes.error ?? new Error(`exit status ${coRes.status}`);
    throw new Error(`git create work branch ${branch}: ${err.message} (${cloneOutput(coOut, repo.GitToken)})`, {
      cause: err,
    });
  }
}

/**
 * 构造克隆任务专用的 `procwatch.Options`（默认 5 分钟无输出卡死超时、10 分钟总超时与令牌脱敏）。
 * 使用场景：`cloneRepository` 监控 Git 克隆过程。
 *
 * @param {Object} repo 仓库配置（`domain.RunnerRepository`）。
 * @returns {Object} `procwatch.Options` 对象。
 */
function runnerCloneWatch(repo) {
  let name = (repo.Name ?? "").trim();
  if (name === "") {
    const base = path.posix.basename((repo.CloneURL ?? "").trim());
    name = base.endsWith(".git") ? base.slice(0, -".git".length) : base;
  }
  return {
    Stage: "clone",
    Label: "克隆仓库 " + name,
    Stall: procwatch.DurationEnv(CloneStallEnv, 5 * 60 * 1000),
    StallEnv: CloneStallEnv,
    Timeout: procwatch.DurationEnv(CloneTimeoutEnv, 10 * 60 * 1000),
    TimeoutEnv: CloneTimeoutEnv,
    Redact: (line) => Redact(line, repo.GitToken),
  };
}

/**
 * 脱敏并截断 Git 克隆错误输出（最多保留末尾 300 字节）。
 * 使用场景：`cloneRepository` 与分支检出构造精简报错信息。
 *
 * @param {Buffer} out 原始合并输出字节。
 * @param {string} token 待掩码的仓库令牌。
 * @returns {string} 脱敏截断后的尾部文本。
 */
function cloneOutput(out, token) {
  const detail = Redact(Buffer.from(out ?? "").toString("utf8").trim(), token);
  const buf = Buffer.from(detail, "utf8");
  if (buf.length > 300) {
    return buf.subarray(buf.length - 300).toString("utf8");
  }
  return detail;
}

/**
 * 将裸可执行文件名通过 PATH 解析为绝对路径，避免子进程意外解析到守护进程所在目录。
 * 使用场景：`executeInvocation` 在非 Docker 模式下启动命令前调用。
 *
 * @param {string[]} argv 原始参数数组。
 * @returns {string[]} 替换首元素后的参数数组。
 */
function resolveCommandPath(argv) {
  if (!argv || argv.length === 0 || argv[0] === "" || argv[0].includes(path.sep)) {
    return argv;
  }
  const whichCmd = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(whichCmd, [argv[0]], { encoding: "utf8" });
  if (res.status === 0 && (res.stdout ?? "").trim() !== "") {
    const resolved = res.stdout.trim().split(/\r?\n/)[0].trim();
    if (resolved !== "") {
      argv[0] = resolved;
    }
  }
  return argv;
}

/**
 * 返回注册时上报的 Runner 构建版本号。
 * 使用场景：`cmd/agentflow-runner` 输出版本信息或诊断日志。
 *
 * @returns {string} Runner 版本号字符串。
 */
function Version() {
  return runnerVersion;
}

module.exports = {
  Daemon,
  Config,
  daemonState,
  DefaultStatePath,
  New,
  Version,
  runnerVersion,
  maxArtifactUploadBytes,
  trimTrailingSlash,
  cleanupDockerWorkspace,
  dockerObjectGone,
  workspaceContainsPath,
  writeRunnerHumanContext,
  collectRunnerInvocationArtifacts,
  invocationRepositories,
  invocationRepositoryContexts,
  bindSandboxPrivateHome,
  bindInvocationCredentials,
  checkoutInvocationRepositories,
  configureRepositoryGitIdentity,
  runnerTaskSandboxDriver,
  safeRunnerRepoDir,
  checkoutRepository,
  cloneRepository,
  repositoryGitContext,
  checkoutExistingRepositoryBranch,
  createNewRepositoryBranch,
  checkoutCreatedRepositoryBranch,
  runnerCloneWatch,
  cloneOutput,
  resolveCommandPath,
};
