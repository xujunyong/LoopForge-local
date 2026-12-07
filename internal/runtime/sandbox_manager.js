/**
 * @file internal/runtime/sandbox_manager.js
 * @description 对应 Go 源文件：internal/runtime/sandbox_manager.go
 *
 * 职责与边界：
 * 实现沙箱生命周期管理器（`Manager`）与受管沙箱包装器（`managedSandbox`）：
 * 负责工作区目录与文件锁获取、按驱动类型创建本地/Seatbelt/bwrap/Docker 沙箱、
 * 并发槽位限流、运行时凭据快照更新与命令级 Git 凭据绑定、以及空闲容器/缓存镜像/过期工作区回收。
 * 同时为 `processSandbox`、`localSandbox`、`dockerSandbox` 挂载跨文件的 `IsolationEnv` 方法。
 * 不负责具体文件锁底层实现（位于 `workspace_lock.js`）或具体驱动内部执行逻辑。
 *
 * 语法差异说明：
 * - `context.Context` 译为 `AbortSignal`。
 * - `sync.Mutex` / `sync.RWMutex` 在单线程 JS 中略去；`sync.Once` 以布尔标记 `_onceDone` 保留单次执行语义。
 * - `slots chan struct{}` 为真实并发信号量，`managedSandbox.Exec` 结合 `prepareRunGitBinding` 与 `ctx.Done()` 按 `async` 表达。
 * - `managedSandbox` 对 Go 匿名嵌入 `Sandbox` 接口采用组合属性 `this.Sandbox` 并透传 `ID()`、`Workspace()`。
 * - 与 `run_git_credentials.js`（经由 `remote_sandbox.js`/`runner.js`）及 `workspace_lock.js` 存在循环依赖，统一采用函数内延迟 `require`。
 * - Go 多返回值 `(值, error)` 译为成功返回值、失败抛出 `Error`；`map[string]struct{}` 译为普通对象 `{}`（值为 `true`）。
 */

"use strict";

const fs = require("node:fs"); // Go os
const path = require("node:path"); // Go path/filepath

const { SandboxProfile, DockerfileDefinition, ResolveSandboxDriver } = require("../domain/assets.js"); // 对应 Go domain 类型与函数
const { safeID } = require("./identifier.js"); // 对应 Go 同包函数
const { SandboxRequirements } = require("./provider.js"); // 对应 Go 同包类型
const { CommandSpec, RunCredentials } = require("./runtime.js"); // 对应 Go 同包类型
const { SandboxResources } = require("./sandbox_environment.js"); // 对应 Go 同包类型
const { localSandbox } = require("./sandbox_local.js"); // 对应 Go 同包类型
const { processSandbox, createSeatbelt, createBwrap } = require("./sandbox_process.js"); // 对应 Go 同包类型与函数
const {
  dockerSandbox,
  createDocker,
  removeDockerSandbox,
  dockerContainerName,
  tempDockerImageName,
  dockerSandboxesUnder,
  dockerAvailable,
  cachedDockerImageName,
  reclaimCachedDockerImages,
} = require("./sandbox_docker.js"); // 对应 Go 同包类型与函数
const { bindCommand } = require("./command_binding.js"); // 对应 Go 同包函数
const { bindCommandGitSSH } = require("./git_ssh.js"); // 对应 Go 同包函数

/**
 * 沙箱管理器，统一管理宿主机工作区根目录与全局命令执行并发槽位。
 * 对应 Go `Manager` 结构体（`workspace_lock.js` 会在 `Manager.prototype` 上挂载 `lockPath`/`acquireLock`/`workspaceInUse`）。
 */
class Manager {
  /**
   * 构造沙箱管理器实例，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<Manager>} [init={}] - 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 宿主机工作区根目录路径 */
    this.root = init.root ?? "";
    /** @type {{ capacity: number, count: number, waiters: Array<() => void> } | null} 并发执行槽位信号量（对应 Go `chan struct{}`） */
    this.slots = init.slots ?? null;
  }

  /**
   * 返回管理器配置的工作区根目录路径。
   * 供上层服务和清理逻辑查询根目录位置。
   *
   * @returns {string} 工作区根目录路径。
   */
  Root() {
    return this.root;
  }

  /**
   * 返回为指定运行保留的宿主机工作区路径。
   * 该方法不会创建目录，调用方仍需检查该运行是否已物化目录。
   *
   * @param {string} runID - 运行 ID。
   * @returns {string} 工作区目录路径；根目录为空时返回空字符串。
   */
  RunWorkspace(runID) {
    if (this.root.trim() === "") {
      return "";
    }
    return path.join(this.root, safeID(runID));
  }

  /**
   * 为单个节点创建临时沙箱（每次都会清空工作区，并在关闭时删除目录）。
   * 适用于不需要跨节点保留文件的一次性节点执行。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @param {string} runID - 运行 ID。
   * @param {string} nodeID - 节点 ID。
   * @param {SandboxProfile} profile - 沙箱配置。
   * @returns {managedSandbox} 受管沙箱实例；失败时抛出 `Error`。
   */
  Create(ctx, runID, nodeID, profile) {
    const id = safeID(`${runID}-${nodeID}`);
    return this.open(
      ctx,
      id,
      id,
      profile,
      true,
      true,
      new SandboxRequirements(),
      new RunCredentials(),
      new SandboxResources()
    );
  }

  /**
   * 获取可跨 SOP 节点复用的持久化工作区沙箱，保留已有 Git 检出以便后续节点在同一分支上继续工作。
   * 适用于按 run 或 issue 维度复用的工作区场景。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @param {string} persistID - 持久化标识。
   * @param {SandboxProfile} profile - 沙箱配置。
   * @returns {managedSandbox} 受管沙箱实例；失败时抛出 `Error`。
   */
  AcquirePersistent(ctx, persistID, profile) {
    const id = `persist-${safeID(persistID)}`;
    return this.open(
      ctx,
      id,
      id,
      profile,
      false,
      false,
      new SandboxRequirements(),
      new RunCredentials(),
      new SandboxResources()
    );
  }

  /**
   * 打开或重建工作流运行独占的沙箱与工作区。
   * 调用前需先汇总所有工作流 provider 的需求，确保 Docker 挂载不依赖首个执行节点。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @param {string} runID - 运行 ID。
   * @param {SandboxProfile} profile - 沙箱配置。
   * @param {SandboxRequirements} requirements - 汇总后的沙箱需求。
   * @param {RunCredentials} credentials - 运行凭据集合。
   * @param {SandboxResources} resources - 沙箱资源（如 Dockerfile 定义）。
   * @returns {managedSandbox} 受管沙箱实例；失败时抛出 `Error`。
   */
  AcquireRun(ctx, runID, profile, requirements, credentials, resources) {
    return this.AcquireRunIn(ctx, runID, runID, profile, requirements, credentials, resources);
  }

  /**
   * 在 `workspaceRunID` 对应的工作区目录上打开属于 `runID` 的沙箱。
   * 子 SOP 拥有独立的锁、容器与环境安装，但直接操作父运行的代码检出目录。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @param {string} runID - 当前沙箱所属运行 ID。
   * @param {string} workspaceRunID - 共享工作区所属运行 ID（为空时回退为 `runID`）。
   * @param {SandboxProfile} profile - 沙箱配置。
   * @param {SandboxRequirements} requirements - 沙箱需求。
   * @param {RunCredentials} credentials - 运行凭据集合。
   * @param {SandboxResources} resources - 沙箱资源。
   * @returns {managedSandbox} 受管沙箱实例；失败时抛出 `Error`。
   */
  AcquireRunIn(ctx, runID, workspaceRunID, profile, requirements, credentials, resources) {
    if (workspaceRunID.trim() === "") {
      workspaceRunID = runID;
    }
    return this.open(ctx, safeID(runID), safeID(workspaceRunID), profile, false, false, requirements, credentials, resources);
  }

  /**
   * 获取工作区文件锁、解析驱动、按需重建目录并构造底层驱动沙箱，最终包装为 `managedSandbox`。
   * 为 `Create`、`AcquirePersistent`、`AcquireRunIn` 的统一内部实现。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @param {string} id - 沙箱与锁标识。
   * @param {string} dir - 工作区子目录名。
   * @param {SandboxProfile} profile - 沙箱配置。
   * @param {boolean} wipe - 是否先清空已有工作区目录。
   * @param {boolean} ephemeral - 关闭沙箱时是否删除工作区目录。
   * @param {SandboxRequirements} requirements - 沙箱需求。
   * @param {RunCredentials} credentials - 运行凭据集合。
   * @param {SandboxResources} resources - 沙箱资源。
   * @returns {managedSandbox} 包装后的受管沙箱实例；失败时释放锁并抛出 `Error`。
   */
  open(ctx, id, dir, profile, wipe, ephemeral, requirements, credentials, resources) {
    const { unlockFile } = require("./workspace_lock.js"); // 待翻译
    let lock;
    try {
      lock = this.acquireLock(ctx, id);
    } catch (err) {
      const wrapped = new Error(`sandbox lock: ${err.message}`);
      wrapped.cause = err;
      throw wrapped;
    }
    const fail = (err) => {
      try {
        unlockFile(lock);
      } catch {
        // 忽略解锁错误，对应 Go `_ = unlockFile(lock)`。
      }
      throw err;
    };
    const goos = process.platform === "win32" ? "windows" : process.platform;
    let resolvedDriver;
    try {
      resolvedDriver = ResolveSandboxDriver(profile.Driver, goos);
    } catch (err) {
      fail(err);
    }
    const resolvedProfile = new SandboxProfile({ ...profile, Driver: resolvedDriver });
    const workspace = path.join(this.root, dir);
    if (wipe) {
      try {
        fs.rmSync(workspace, { recursive: true, force: true });
      } catch (err) {
        const wrapped = new Error(`clean sandbox workspace: ${err.message}`);
        wrapped.cause = err;
        fail(wrapped);
      }
    }
    try {
      fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
    } catch (err) {
      fail(err);
    }
    let sandbox;
    try {
      sandbox = createDriverSandbox(ctx, "sandbox", id, workspace, resolvedProfile, requirements, resources.Dockerfile);
    } catch (err) {
      fail(err);
    }
    return new managedSandbox({
      Sandbox: sandbox,
      slots: this.slots,
      lock,
      ephemeral,
      workspace,
      credentials,
    });
  }

  /**
   * 删除已完成 SOP 运行的宿主机工作区（包括持久化检出目录与按节点生成的子目录）及其 Docker 容器与临时镜像。
   * 调用前应确保产物已落库保存。
   *
   * @param {string} runID - 待销毁的运行 ID。
   * @returns {void} 无返回值；目录清理失败时抛出 `Error`。
   */
  DestroyRun(runID) {
    if (this.root.trim() === "") {
      return;
    }
    const id = safeID(runID);
    if (id === "") {
      return;
    }
    // 仅删目录会让容器继续绑定到已不存在的路径，Docker 仍视为活跃容器从而无法回收其可写层。
    removeDockerSandbox(null, dockerContainerName(id), tempDockerImageName(id));
    this.removeMatching(
      (name) =>
        name === id ||
        name.startsWith(`${id}-`) ||
        name === `persist-${id}` ||
        name.startsWith(`persist-${id}-`)
    );
  }

  /**
   * 删除指定运行的沙箱容器与临时镜像，但保留宿主机工作区目录。
   * 用于重跑场景：保留现有 Git 检出，丢弃上次尝试残留的可写层缓存与依赖安装。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @param {string} runID - 运行 ID。
   * @returns {void} 无返回值。
   */
  DiscardRunContainer(ctx, runID) {
    const id = safeID(runID);
    if (id !== "") {
      removeDockerSandbox(ctx, dockerContainerName(id), tempDockerImageName(id));
    }
  }

  /**
   * 从给定运行 ID 列表中筛选出本机仍存在 Docker 沙箱容器且当前无进程持有其工作区锁的运行。
   * 用于后台空闲容器巡检与回收。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @param {string[]} runIDs - 待检查的运行 ID 列表。
   * @returns {string[] | null} 拥有空闲 Docker 沙箱的运行 ID 列表；查询失败时抛出 `Error`。
   */
  RunsWithIdleDockerSandbox(ctx, runIDs) {
    if (this.root.trim() === "" || !runIDs || runIDs.length === 0) {
      return null;
    }
    const found = dockerSandboxesUnder(ctx, this.root);
    if (!found || Object.keys(found).length === 0) {
      return null;
    }
    const workspaces = {};
    for (const workspace of Object.values(found)) {
      workspaces[workspace] = true;
    }
    const out = [];
    for (const runID of runIDs) {
      const id = safeID(runID);
      if (id === "") {
        continue;
      }
      // 子 SOP 的容器以子运行命名，但绑定父运行工作区，锁归属于子运行本身。
      if (Object.prototype.hasOwnProperty.call(found, dockerContainerName(id))) {
        if (!this.workspaceInUse(id)) {
          out.push(runID);
        }
        continue;
      }
      for (const workspace of [id, `persist-${id}`]) {
        if (Object.prototype.hasOwnProperty.call(workspaces, workspace) && !this.workspaceInUse(workspace)) {
          out.push(runID);
          break;
        }
      }
    }
    return out;
  }

  /**
   * 回收不再归属于任何活跃运行的孤立 Docker 沙箱容器。
   * 直接从 Docker 查询实时容器集合而非依赖内存表，确保进程重启后遗留的容器也能被清理。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @param {string[]} liveRunIDs - 当前仍活跃、允许保留工作区的运行 ID 列表。
   * @returns {number} 本次实际移除的容器数量；查询 Docker 失败时抛出 `Error`。
   */
  ReclaimDockerSandboxes(ctx, liveRunIDs) {
    if (this.root.trim() === "") {
      return 0;
    }
    const found = dockerSandboxesUnder(ctx, this.root);
    if (!found || Object.keys(found).length === 0) {
      return 0;
    }
    let removed = 0;
    for (const [container, workspace] of Object.entries(staleSandboxContainers(found, liveRunIDs))) {
      // 只要沙箱处于打开状态（含本机其他进程），文件锁即被持有；跳过以避免误删运行中的容器。
      if (this.workspaceInUse(workspace)) {
        continue;
      }
      removeDockerSandbox(ctx, container, tempDockerImageName(workspace));
      removed++;
    }
    return removed;
  }

  /**
   * 回收不再对应目录中任何有效 Dockerfile 且无容器正在使用的按内容哈希缓存的 Docker 镜像。
   * 保留仍在使用的配方镜像标签，避免下次运行重复构建。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @param {DockerfileDefinition[]} dockerfiles - 目录中当前有效的 Dockerfile 定义列表。
   * @returns {number} 被清理的缓存镜像数量；Docker 查询或删除失败时抛出 `Error`。
   */
  ReclaimCachedDockerImages(ctx, dockerfiles) {
    if (!dockerAvailable()) {
      return 0;
    }
    const keep = {};
    for (const dockerfile of dockerfiles ?? []) {
      if ((dockerfile.Content ?? "").trim() === "") {
        continue;
      }
      keep[cachedDockerImageName(dockerfile)] = true;
    }
    return reclaimCachedDockerImages(ctx, keep);
  }

  /**
   * 删除根目录中不属于给定活跃运行列表的工作区目录。
   * 等待审批或运行中的检出目录会被保留，以支持恢复继续执行。
   *
   * @param {string[]} liveRunIDs - 需要保留的活跃运行 ID 列表。
   * @returns {number} 被删除的工作区目录数量；删除过程中出现错误时抛出首个 `Error`。
   */
  ReclaimExcept(liveRunIDs) {
    if (this.root.trim() === "") {
      return 0;
    }
    const keep = {};
    for (const runID of liveRunIDs ?? []) {
      const id = safeID(runID);
      if (id === "") {
        continue;
      }
      keep[id] = true;
      keep[`persist-${id}`] = true;
    }
    return this.removeMatching((name) => {
      for (const prefix of Object.keys(keep)) {
        if (name === prefix || name.startsWith(`${prefix}-`)) {
          return false;
        }
      }
      return true;
    });
  }

  /**
   * 遍历工作区根目录下的直接子项，删除满足匹配条件且当前未被文件锁占用的目录。
   * 内部供 `DestroyRun` 与 `ReclaimExcept` 复用。
   *
   * @param {(name: string) => boolean} match - 判断目录名是否应当删除的谓词函数。
   * @returns {number} 成功删除的目录数量；若发生错误则抛出首个 `Error`。
   */
  removeMatching(match) {
    const { sandboxLockDir } = require("./workspace_lock.js"); // 待翻译
    const root = path.resolve(this.root);
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === "ENOENT") {
        return 0;
      }
      throw err;
    }
    let first = null;
    let removed = 0;
    for (const entry of entries) {
      const name = entry.name;
      if (name === sandboxLockDir || name.startsWith(".")) {
        continue;
      }
      if (!match(name)) {
        continue;
      }
      const dir = path.join(root, name);
      const rel = path.relative(root, dir);
      if (rel === "" || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
        continue;
      }
      // 正在执行中的命令以该目录作为 cwd，直接删除会导致 Node 抛出 uv_cwd ENOENT 错误。
      if (this.workspaceInUse(name)) {
        continue;
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (err) {
        if (first === null) {
          first = err;
        }
        continue;
      }
      removed++;
    }
    if (first !== null) {
      throw first;
    }
    return removed;
  }
}

/**
 * 使用默认并发上限（8）创建沙箱管理器。
 * 用于常规运行时的默认沙箱调度。
 *
 * @param {string} root - 宿主机工作区根目录路径。
 * @returns {Manager} 新建的沙箱管理器实例。
 */
function NewManager(root) {
  return NewManagerWithLimit(root, 8);
}

/**
 * 使用指定并发上限创建沙箱管理器；若 `concurrency < 1` 则自动兜底为 1。
 * 用于需要自定义同时执行命令数量的运行环境。
 *
 * @param {string} root - 宿主机工作区根目录路径。
 * @param {number} concurrency - 最大并发命令执行数。
 * @returns {Manager} 新建的沙箱管理器实例。
 */
function NewManagerWithLimit(root, concurrency) {
  if (concurrency < 1) {
    concurrency = 1;
  }
  return new Manager({
    root,
    slots: { capacity: concurrency, count: 0, waiters: [] },
  });
}

/**
 * 从「容器名 -> 工作区名」映射中筛选出不再归属于任何活跃运行的过期容器集合。
 * 供 `Manager.ReclaimDockerSandboxes` 与单元测试使用。
 *
 * @param {Record<string, string>} found - Docker 查询得到的容器名到工作区名映射。
 * @param {string[]} liveRunIDs - 活跃运行 ID 列表。
 * @returns {Record<string, string>} 需要回收的过期容器映射。
 */
function staleSandboxContainers(found, liveRunIDs) {
  const keep = {};
  for (const runID of liveRunIDs ?? []) {
    const id = safeID(runID);
    if (id !== "") {
      keep[id] = true;
      keep[`persist-${id}`] = true;
    }
  }
  const stale = {};
  for (const [container, workspace] of Object.entries(found ?? {})) {
    if (!Object.prototype.hasOwnProperty.call(keep, workspace)) {
      stale[container] = workspace;
    }
  }
  return stale;
}

/**
 * 受管沙箱包装器，在底层驱动沙箱之上叠加并发限流、工作区文件锁、临时目录自动清理与命令级凭据绑定。
 * 对应 Go `managedSandbox` 结构体。
 */
class managedSandbox {
  /**
   * 构造受管沙箱实例，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<managedSandbox>} [init={}] - 初始字段值。
   */
  constructor(init = {}) {
    /** @type {object | null} 底层驱动沙箱（对应 Go 匿名嵌入 `Sandbox` 接口） */
    this.Sandbox = init.Sandbox ?? null;
    /** @type {boolean} 是否已完成单次关闭/分离操作（对应 Go `sync.Once`） */
    this._onceDone = false;
    /** @type {{ capacity: number, count: number, waiters: Array<() => void> } | null} 并发槽位信号量 */
    this.slots = init.slots ?? null;
    /** @type {object | null} 工作区排他文件锁句柄（对应 Go `*os.File`） */
    this.lock = init.lock ?? null;
    /** @type {boolean} 关闭时是否删除工作区目录 */
    this.ephemeral = init.ephemeral ?? false;
    /** @type {string} 工作区目录路径 */
    this.workspace = init.workspace ?? "";
    /** @type {RunCredentials} 当前生效的运行凭据快照 */
    this.credentials = init.credentials ?? new RunCredentials();
  }

  /**
   * 透传底层沙箱的唯一标识（对应 Go 嵌入 `Sandbox.ID()`）。
   *
   * @returns {string} 沙箱 ID。
   */
  ID() {
    return this.Sandbox.ID();
  }

  /**
   * 透传底层沙箱的工作区路径（对应 Go 嵌入 `Sandbox.Workspace()`）。
   *
   * @returns {string} 工作区目录路径。
   */
  Workspace() {
    return this.Sandbox.Workspace();
  }

  /**
   * 返回被包装的底层驱动沙箱，使包装器对浏览器预置、会话 CLI 初始化等辅助模块保持透明。
   *
   * @returns {object | null} 底层驱动沙箱实例。
   */
  Unwrap() {
    return this.Sandbox;
  }

  /**
   * 返回底层沙箱的驱动名称；若底层沙箱未实现 `Driver()` 则返回空字符串。
   *
   * @returns {string} 驱动名称。
   */
  Driver() {
    if (this.Sandbox != null && typeof this.Sandbox.Driver === "function") {
      return this.Sandbox.Driver();
    }
    return "";
  }

  /**
   * 返回底层沙箱的隔离环境变量映射；若底层沙箱未实现 `IsolationEnv()` 则返回 `null`。
   *
   * @returns {Record<string, string> | null} 环境变量映射或 `null`。
   */
  IsolationEnv() {
    if (this.Sandbox != null && typeof this.Sandbox.IsolationEnv === "function") {
      return this.Sandbox.IsolationEnv();
    }
    return null;
  }

  /**
   * 关闭底层沙箱，若为临时沙箱则删除工作区目录，并释放工作区文件锁（幂等仅执行一次）。
   * 在运行结束或节点清理时调用。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @returns {void} 无返回值；底层关闭失败时抛出 `Error`。
   */
  Close(ctx) {
    const { unlockFile } = require("./workspace_lock.js"); // 待翻译
    let closeErr = null;
    if (!this._onceDone) {
      this._onceDone = true;
      try {
        this.Sandbox.Close(ctx);
      } catch (err) {
        closeErr = err;
      }
      if (this.ephemeral && this.workspace !== "") {
        try {
          fs.rmSync(this.workspace, { recursive: true, force: true });
        } catch {
          // 忽略临时目录清理错误，对应 Go `_ = os.RemoveAll(s.workspace)`。
        }
      }
      try {
        unlockFile(this.lock);
      } catch {
        // 忽略解锁错误，对应 Go `_ = unlockFile(s.lock)`。
      }
    }
    if (closeErr !== null) {
      throw closeErr;
    }
  }

  /**
   * 仅释放工作区文件锁而不删除底层容器（幂等仅执行一次）。
   * 用于部署排空（drain）时暂存运行状态，让后续工作进程复用同一绑定挂载的容器。
   *
   * @returns {void} 无返回值。
   */
  Detach() {
    const { unlockFile } = require("./workspace_lock.js"); // 待翻译
    if (!this._onceDone) {
      this._onceDone = true;
      try {
        unlockFile(this.lock);
      } catch {
        // 忽略解锁错误，对应 Go `_ = unlockFile(s.lock)`。
      }
    }
  }

  /**
   * 若底层沙箱支持重建容器，则调用其 `Recreate` 方法；否则无操作返回。
   * 用于容器异常或需要重建运行环境时恢复沙箱。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @returns {void} 无返回值；重建失败时抛出 `Error`。
   */
  Recreate(ctx) {
    if (this.Sandbox != null && typeof this.Sandbox.Recreate === "function") {
      this.Sandbox.Recreate(ctx);
    }
  }

  /**
   * 若底层沙箱支持单独重新绑定工作区，则调用其 `BindWorkspace`；否则回退为 `Recreate`。
   * 用于工作区挂载失效后的快速恢复。
   *
   * @param {AbortSignal | null} ctx - 取消信号。
   * @returns {void} 无返回值；失败时抛出 `Error`。
   */
  BindWorkspace(ctx) {
    if (this.Sandbox != null && typeof this.Sandbox.BindWorkspace === "function") {
      this.Sandbox.BindWorkspace(ctx);
      return;
    }
    this.Recreate(ctx);
  }

  /**
   * 替换后续 `Exec` 调用使用的运行凭据快照，工作区与容器保持不变。
   * 用于运行过程中令牌刷新后更新凭据。
   *
   * @param {RunCredentials} credentials - 新的运行凭据快照。
   * @returns {void} 无返回值。
   */
  SetCredentials(credentials) {
    this.credentials = credentials;
  }

  /**
   * 返回当前持有的只读运行凭据快照。
   * 供准备阶段提前校验节点声明的凭据是否齐全。
   *
   * @returns {RunCredentials} 当前凭据快照。
   */
  CredentialSnapshot() {
    return this.credentials;
  }

  /**
   * 在并发槽位控制下执行命令：先获取槽位，再完成 Git 凭据中继绑定、命令凭据绑定与 SSH 绑定，
   * 执行结束后按 LIFO 顺序清理工作区凭据、SSH 代理、Git 中继并释放槽位，同时对输出脱敏。
   *
   * @param {AbortSignal | null} ctx - 取消信号（对应 Go `context.Context`）。
   * @param {CommandSpec} command - 待执行的命令规格。
   * @param {((event: object) => void) | null} sink - 遥测事件接收回调。
   * @returns {Promise<string>} 脱敏后的命令合并输出文本；取消或执行失败时抛出 `Error`。
   */
  async Exec(ctx, command, sink) {
    const {
      prepareRunGitBinding,
      runGitHosts,
      scrubRunGitCredentials,
      runGitEventSink,
      redactRunGitSecrets,
    } = require("./run_git_credentials.js");

    // 对应 Go `select { case s.slots <- struct{}{}: case <-ctx.Done(): return "", ctx.Err() }`
    if (this.slots != null) {
      if (ctx?.aborted) {
        throw ctx.reason ?? new Error("context canceled");
      }
      if (this.slots.count >= this.slots.capacity) {
        await new Promise((resolve, reject) => {
          const onAbort = () => {
            const idx = this.slots.waiters.indexOf(onGrant);
            if (idx >= 0) {
              this.slots.waiters.splice(idx, 1);
            }
            reject(ctx.reason ?? new Error("context canceled"));
          };
          const onGrant = () => {
            if (ctx != null) {
              ctx.removeEventListener("abort", onAbort);
            }
            resolve();
          };
          this.slots.waiters.push(onGrant);
          if (ctx != null) {
            ctx.addEventListener("abort", onAbort, { once: true });
          }
        });
      }
      this.slots.count++;
    }
    try {
      const credentials = new RunCredentials(this.credentials);
      const [preparedCommand, closeGit] = await prepareRunGitBinding(ctx, this.Sandbox, command, credentials);
      command = preparedCommand;
      try {
        if (credentials.GitHTTPCredentials != null) {
          credentials.GitHTTPHosts = runGitHosts(credentials);
        }
        const bound = bindCommand(ctx, this.Sandbox, this.workspace, command, credentials);
        const cleanup = bindCommandGitSSH(ctx, this.Sandbox, this.workspace, bound, credentials);
        try {
          const out = this.Sandbox.Exec(ctx, bound, runGitEventSink(sink, credentials));
          return redactRunGitSecrets(out, credentials);
        } finally {
          try {
            scrubRunGitCredentials(ctx, this.Sandbox, this.workspace, bound, credentials);
          } finally {
            cleanup();
          }
        }
      } finally {
        closeGit();
      }
    } finally {
      if (this.slots != null) {
        this.slots.count--;
        if (this.slots.waiters.length > 0) {
          const next = this.slots.waiters.shift();
          next();
        }
      }
    }
  }
}

/**
 * 读取沙箱对外暴露的隔离环境变量映射；若沙箱未实现 `IsolationEnv` 接口则返回 `null`。
 * 供执行器与凭据绑定逻辑获取沙箱环境配置。
 *
 * @param {object | null} sb - 沙箱实例。
 * @returns {Record<string, string> | null} 环境变量映射或 `null`。
 */
function sandboxIsolationEnv(sb) {
  if (sb != null && typeof sb.IsolationEnv === "function") {
    return sb.IsolationEnv();
  }
  return null;
}

/**
 * 返回进程沙箱配置中的隔离环境变量映射。
 * 对应 Go `func (s *processSandbox) IsolationEnv() map[string]string`。
 *
 * @returns {Record<string, string>} 环境变量映射。
 */
processSandbox.prototype.IsolationEnv = function IsolationEnv() {
  return this.profile.Environment;
};

/**
 * 返回本地沙箱的隔离环境变量映射。
 * 对应 Go `func (s *localSandbox) IsolationEnv() map[string]string`。
 *
 * @returns {Record<string, string>} 环境变量映射。
 */
localSandbox.prototype.IsolationEnv = function IsolationEnv() {
  return this.environment;
};

/**
 * 返回 Docker 沙箱配置中的隔离环境变量映射。
 * 对应 Go `func (s *dockerSandbox) IsolationEnv() map[string]string`。
 *
 * @returns {Record<string, string>} 环境变量映射。
 */
dockerSandbox.prototype.IsolationEnv = function IsolationEnv() {
  return this.profile.Environment;
};

/**
 * 根据 `profile.Driver` 构造对应的底层驱动沙箱实例。
 * `kind` 仅用于不支持的驱动类型报错文案中标识调用方类别。
 *
 * @param {AbortSignal | null} ctx - 取消信号。
 * @param {string} kind - 调用方类别名称（用于错误信息）。
 * @param {string} id - 沙箱唯一标识。
 * @param {string} workspace - 宿主机工作区目录路径。
 * @param {SandboxProfile} profile - 沙箱配置。
 * @param {SandboxRequirements} requirements - 沙箱需求。
 * @param {DockerfileDefinition} dockerfile - Docker 驱动使用的 Dockerfile 定义。
 * @returns {object} 底层驱动沙箱实例；驱动不受支持或初始化失败时抛出 `Error`。
 */
function createDriverSandbox(ctx, kind, id, workspace, profile, requirements, dockerfile) {
  switch ((profile.Driver ?? "").trim()) {
    case "":
    case "local":
      return new localSandbox({ id, workspace, environment: profile.Environment });
    case "seatbelt":
      return createSeatbelt(id, workspace, profile, requirements);
    case "bwrap":
      return createBwrap(id, workspace, profile, requirements);
    case "docker":
      return createDocker(ctx, id, workspace, profile, requirements, dockerfile);
    default:
      throw new Error(`unsupported ${kind} driver ${JSON.stringify(profile.Driver)}`);
  }
}

module.exports = {
  Manager,
  NewManager,
  NewManagerWithLimit,
  staleSandboxContainers,
  managedSandbox,
  sandboxIsolationEnv,
  createDriverSandbox,
};
