/**
 * @file internal/runtime/sandbox_docker.js
 * @description 对应 Go 源文件：internal/runtime/sandbox_docker.go
 *
 * 职责与边界：
 * 实现 Docker 沙箱驱动（`dockerSandbox`）的完整生命周期管理，包括镜像检测/按内容哈希缓存构建/过期镜像回收、
 * 容器创建/复用/重建/清理、工作区挂载校验与就绪等待、SOP CLI 按需探测与安装、`docker exec` 命令执行及异常识别（cwd 挂载失效、容器中断）。
 * 不负责会话级 CLI 安装细节（挂载于 `conversation_sandbox.js`）、浏览器容器管理（位于 `browser.js`）或工具链环境变量装配（位于 `toolchain.js`）。
 *
 * 语法差异说明：
 * - `context.Context` 译为 `AbortSignal`；`context.WithTimeout` 译为 `AbortSignal.timeout` 与 `AbortSignal.any` 组合。
 * - `sync.Mutex`、`sync.RWMutex`、`sync.Once` 及 `chan struct{}` 在单线程 JS 中不需要，直接略去。
 * - Go 多返回值 `(值, error)` 译为成功返回值、失败抛出 `Error`；`(值1, 值2, error)` 译为成功返回 `[值1, 值2]`、失败抛出 `Error`。
 * - `map[string]struct{}` 集合译为普通对象 `{}`（值为 `true`）；`map[string]string` 译为普通对象 `{}`。
 * - 与 `browser.js`、`conversation_sandbox.js`、`toolchain.js` 存在同包循环依赖，统一在函数内延迟 `require`。
 * - Go 标准库 `os/exec` 通过 `require("os/exec")` 保留原始调用形状，便于与 `runCommand`、`procwatch.Run` 1:1 对照。
 */

"use strict";

const crypto = require("node:crypto"); // Go crypto/rand, crypto/sha256, encoding/hex
const fs = require("node:fs"); // Go os
const path = require("node:path"); // Go path/filepath
const exec = require("os/exec"); // Go os/exec（标准库占位引用，保留原始调用形状）

const { SandboxProfile, DockerfileDefinition, ValidateRelativeFilePath } = require("../domain/assets.js"); // 对应 Go 的 domain.SandboxProfile/DockerfileDefinition/ValidateRelativeFilePath
const { WorkspaceImageBuildProgress } = require("../domain/runner_workspace.js"); // 对应 Go 的 domain.WorkspaceImageBuildProgress
const procwatch = require("../procwatch/procwatch.js"); // 对应 Go 的 procwatch 包，待翻译

const { SandboxRequirements } = require("./provider.js"); // 对应 Go 同包类型
const { runCommand } = require("./process.js"); // 对应 Go 同包函数
const { onDemandCLICatalog, InstallOnDemandCLI } = require("./cli_ondemand.js"); // 对应 Go 同包函数
const { RuntimeCLIDir, EnsureClaudeCode, ClaudeCodeBinDir } = require("./claude_install.js"); // 对应 Go 同包函数
const { safeID } = require("./identifier.js"); // 对应 Go 同包函数
const { dockerConversationProcessArgv, dockerConversationStopArgv } = require("./conversation_docker_process.js"); // 对应 Go 同包函数
const { conversationDockerAccess } = require("./conversation_network.js"); // 对应 Go 同包函数
const { DockerBuildProgressObserver, dockerBuildStep } = require("./docker_build_progress.js"); // 对应 Go 同包函数
const { writeManagedFile } = require("./managed_files.js"); // 对应 Go 同包函数
const { resetControlDirectory } = require("./materialize.js"); // 对应 Go 同包函数
const { catalogDirName } = require("./sandbox_environment.js"); // 对应 Go 同包函数
const { isManagedClaude } = require("./runner_login_claude.js"); // 对应 Go 同包函数，待翻译
const { appendEnvironment, dockerAgentStateMountRequirements } = require("./sandbox_process.js"); // 对应 Go 同包函数，待翻译

/**
 * Docker 容器沙箱实现，封装容器名称、工作区绑定、Dockerfile 镜像构建缓存与命令执行能力。
 * 对应 Go `dockerSandbox` 结构体（同包其他文件会在 `dockerSandbox.prototype` 上挂载扩展方法）。
 */
class dockerSandbox {
  /**
   * 构造 Docker 沙箱实例，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<dockerSandbox>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} 沙箱唯一 ID */
    this.id = init.id ?? "";
    /** @type {string} Docker 容器名 */
    this.name = init.name ?? "";
    /** @type {string} 宿主机工作区路径 */
    this.workspace = init.workspace ?? "";
    /** @type {SandboxProfile} 沙箱配置档案 */
    this.profile = init.profile ?? new SandboxProfile();
    /** @type {SandboxRequirements} 沙箱附加挂载与网络需求 */
    this.requirements = init.requirements ?? new SandboxRequirements();
    /** @type {DockerfileDefinition} 沙箱 Dockerfile 定义 */
    this.dockerfile = init.dockerfile ?? new DockerfileDefinition();
    /** @type {string} 本实例构建或解析出的镜像名 */
    this.builtImage = init.builtImage ?? "";
    // Go 的 mu、browserMu、cliSetupOnce、cliSetupGate、execGate 在单线程 JS 中不需要，略去。
    /** @type {boolean} 容器是否已确认处于启动就绪状态 */
    this.started = init.started ?? false;
  }

  /**
   * 返回沙箱唯一标识。
   *
   * @returns {string} 沙箱 ID。
   */
  ID() {
    return this.id;
  }

  /**
   * 返回沙箱绑定的宿主机工作区目录路径。
   *
   * @returns {string} 工作区绝对路径。
   */
  Workspace() {
    return this.workspace;
  }

  /**
   * 返回当前沙箱驱动名称。
   *
   * @returns {string} 固定返回 `"docker"`。
   */
  Driver() {
    return "docker";
  }

  /**
   * 按容器名称销毁沙箱及其临时镜像，而不依赖内存态的 `started` 标记。
   * 用于工作进程重启后仍能彻底回收遗留的运行中容器与一次性镜像。
   *
   * @param {AbortSignal | null} ctx 取消信号。
   * @returns {void} 无返回值。
   */
  Close(ctx) {
    this.started = false;
    let image = this.builtImage;
    this.builtImage = "";
    if (image === "") {
      image = tempDockerImageName(this.id);
    }
    removeDockerSandbox(ctx, this.name, image);
  }

  /**
   * 在 Docker 沙箱内执行单条命令：确保容器就绪、处理 cwd 挂载命名空间失效自动重建重试，
   * 并在发生容器/exec 实例丢失时附加守护进程错误行并使启动缓存失效。
   *
   * @param {AbortSignal | null} ctx 取消信号。
   * @param {import("./runtime.js").CommandSpec} command 命令启动规格。
   * @param {import("./runtime.js").EventSink | null} sink 遥测事件接收回调。
   * @returns {string} 命令合并输出文本；失败时抛出 `Error`（附带输出或包装后的中断信息）。
   */
  Exec(ctx, command, sink) {
    this.ensureStarted(ctx);
    let out = "";
    let err = null;
    try {
      out = this.execOnce(ctx, command, sink);
    } catch (execErr) {
      err = execErr;
      out = execErr.output ?? "";
    }
    if (err !== null && isDockerCwdUnsafe(out, err)) {
      let recErr = null;
      try {
        this.Recreate(ctx);
      } catch (e) {
        recErr = e;
      }
      if (recErr !== null) {
        const wrapped = new Error(`current working directory is outside of container mount namespace: ${err.message}`);
        wrapped.cause = err;
        wrapped.output = out;
        throw wrapped;
      }
      err = null;
      try {
        out = this.execOnce(ctx, command, sink);
      } catch (retryErr) {
        err = retryErr;
        out = retryErr.output ?? "";
      }
      if (err !== null && isDockerCwdUnsafe(out, err)) {
        const wrapped = new Error(`current working directory is outside of container mount namespace: ${err.message}`);
        wrapped.cause = err;
        wrapped.output = out;
        throw wrapped;
      }
    }
    // docker CLI 在 stderr 上报告 "No such exec instance" 并以退出码 1 结束；
    // 需保留该守护进程报错行供上层识别中断，且不在此处直接 Recreate 以免删掉仍在使用的工作区。
    if (err !== null) {
      err = annotateDockerExecError(out, err);
      if (isMissingDockerExec(err)) {
        this.invalidate();
      }
      err.output = out;
      throw err;
    }
    return out;
  }

  /**
   * 组装单次 `docker exec` 参数并执行命令；若启用了独立进程组（`OwnProcessGroup`），
   * 在命令结束后的 `finally` 中向容器发送进程组停止命令。
   *
   * @param {AbortSignal | null} ctx 取消信号。
   * @param {import("./runtime.js").CommandSpec} command 命令启动规格。
   * @param {import("./runtime.js").EventSink | null} sink 遥测事件接收回调。
   * @returns {string} 命令合并输出文本；失败时抛出 `Error`。
   */
  execOnce(ctx, command, sink) {
    // 延迟 require 打破与 conversation_sandbox.js / toolchain.js 的同包循环依赖。
    const { dockerCLISharedPathSetup } = require("./conversation_sandbox.js");
    const { toolchainPathSetup } = require("./toolchain.js");
    let cliPath = "";
    [command, cliPath] = this.prepareSOPCLI(ctx, command);
    const args = ["exec"];
    if (command.Stdin !== null || isManagedClaude(command)) {
      args.push("-i");
    }
    for (const environment of appendEnvironment(null, this.profile.Environment, command.environment)) {
      args.push("-e", environment);
    }
    if (cliPath !== "") {
      args.push("-e", "AGENTFLOW_RUNTIME_CLI_PATH=" + cliPath);
    }
    const toolchain = this.toolchainExecEnv();
    args.push(...toolchain);
    args.push(this.name);
    let argv = dockerWorkspaceExecArgv(command.Argv);
    if (command.WorkingDir !== "") {
      argv = [
        "sh",
        "-lc",
        dockerMCPCallLaunch + toolchainPathSetup + dockerCLISharedPathSetup + 'cd "$1" && shift && exec "$@"',
        "conversation",
        command.WorkingDir,
        ...dropShellLoginFlag(command.Argv),
      ];
    }
    let processFile = "";
    if (command.OwnProcessGroup) {
      processFile = path.join(this.requirements.ConversationRoot, "home", "tmp", `process-${Date.now() * 1000000}.pid`);
      argv = dockerConversationProcessArgv(processFile, argv);
    }
    args.push(...argv);
    const cmd = exec.CommandContext(ctx, "docker", ...args);
    cmd.Stdin = command.Stdin;
    let out = "";
    let runErr = null;
    try {
      out = runCommand(cmd, sink, command);
    } catch (err) {
      runErr = err;
    } finally {
      if (command.OwnProcessGroup) {
        const stopCtx = AbortSignal.timeout(10 * 1000);
        const stopArgs = ["exec", ...toolchain, this.name, ...dockerConversationStopArgv(processFile)];
        try {
          exec.CommandContext(stopCtx, "docker", ...stopArgs).Run();
        } catch (stopErr) {
          const wrappedStop = new Error(`停止 CLI 子进程失败: ${stopErr.message}`);
          wrappedStop.cause = stopErr;
          if (runErr !== null) {
            runErr = new Error(`${runErr.message}\n${wrappedStop.message}`);
          } else {
            runErr = wrappedStop;
          }
        }
      }
    }
    if (runErr !== null) {
      throw runErr;
    }
    return out;
  }

  /**
   * 为已注册供应商的默认 CLI 二进制做按需探测与准备；显式路径、Shell 任务及已准备好的对话命令保持原 `Argv` 不变。
   *
   * @param {AbortSignal | null} ctx 取消信号。
   * @param {import("./runtime.js").CommandSpec} command 命令启动规格。
   * @returns {[import("./runtime.js").CommandSpec, string]} 二元组 `[可能更新了 Argv 的命令规格, 按需挂载的 CLI 目录路径]`；探测或安装失败时抛出 `Error`。
   */
  prepareSOPCLI(ctx, command) {
    // 延迟 require 打破与 conversation_sandbox.js 的同包循环依赖。
    const { dockerCLIProbe, conversationSetupOutput } = require("./conversation_sandbox.js");
    const spec = onDemandCLICatalog()[command.Provider];
    if (!spec || command.Argv.length === 0 || command.Argv[0] !== spec.Binary) {
      return [command, ""];
    }
    // 使用普通命令用户的 PATH 探测，可复用前面节点已安装的 CLI，避免重复提权准备。
    const args = ["exec"];
    let envPath = (command.environment ?? {})["PATH"];
    let hasPath = envPath !== undefined;
    if (!hasPath) {
      envPath = (this.profile.Environment ?? {})["PATH"];
      hasPath = envPath !== undefined;
    }
    if (hasPath) {
      args.push("-e", "PATH=" + envPath);
    }
    args.push(...this.toolchainExecEnv(), this.name);
    args.push(...dockerWorkspaceExecArgv(["sh", "-c", dockerCLIProbe, "loopforge-cli-probe", spec.Binary]));
    try {
      exec.CommandContext(ctx, "docker", ...args).CombinedOutput();
      return [command, ""];
    } catch (err) {
      if (!isDockerCLIMissing(err)) {
        const output = err.output ?? Buffer.alloc(0);
        const wrapped = new Error(`探测沙箱 CLI ${spec.Binary} 失败：${err.message}: ${conversationSetupOutput(output)}`);
        wrapped.cause = err;
        throw wrapped;
      }
    }
    // 平台发布镜像可复用宿主机共享安装目录；其余自定义沙箱则在当前容器内准备官方 CLI。
    const cliPath = this.onDemandCLIPath(ctx, command);
    if (cliPath !== "") {
      return [command, cliPath];
    }
    const binary = this.ensureDockerCLI(ctx, command.Provider, "/workspace");
    const nextCommand = Object.assign(Object.create(Object.getPrototypeOf(command)), command, {
      Argv: [binary, ...command.Argv.slice(1)],
    });
    return [nextCommand, ""];
  }

  /**
   * 为使用平台发布运行时镜像的沙箱按需安装未内置的 CLI（如 Claude Code 与 npm Agent CLI），
   * 并返回挂载到容器中的二进制目录，以便追加到 `PATH` 尾部。
   *
   * @param {AbortSignal | null} ctx 取消信号。
   * @param {import("./runtime.js").CommandSpec} command 命令启动规格。
   * @returns {string} 需追加到 `PATH` 的二进制目录路径；不适用时返回空字符串。
   */
  onDemandCLIPath(ctx, command) {
    if (command.Argv.length === 0 || RuntimeCLIDir() === "" || isolatedRuntimeImage(this.dockerfile) === "") {
      return "";
    }
    const spec = onDemandCLICatalog()[command.Provider];
    if (!spec || spec.Bundled || spec.InstallerURL !== "" || command.Argv[0] !== spec.Binary) {
      return "";
    }
    if (spec.Engine === "claude-code") {
      EnsureClaudeCode(ctx);
      return ClaudeCodeBinDir();
    }
    const cliBinPath = InstallOnDemandCLI(ctx, spec.Engine);
    return path.dirname(cliBinPath);
  }

  /**
   * 强制重建当前 Docker 沙箱容器（删除旧容器后重新创建并启动）。
   *
   * @param {AbortSignal | null} ctx 取消信号。
   * @returns {void} 无返回值；重建失败时抛出 `Error`。
   */
  Recreate(ctx) {
    this.start(ctx, true);
  }

  /**
   * 清除内存中的已启动缓存标记而不删除容器，促使下次 `ensureStarted` 重新校验并按需复用或重建。
   *
   * @returns {void} 无返回值。
   */
  invalidate() {
    this.started = false;
  }

  /**
   * 将容器绑定并启动到当前工作区 inode；与 `Recreate` 不同，健康容器会被直接复用。
   *
   * @param {AbortSignal | null} ctx 取消信号。
   * @returns {void} 无返回值；启动失败时抛出 `Error`。
   */
  BindWorkspace(ctx) {
    this.ensureStarted(ctx);
  }

  /**
   * 确保容器已创建并处于就绪状态（非强制重建模式）。
   *
   * @param {AbortSignal | null} ctx 取消信号。
   * @returns {void} 无返回值；失败时抛出 `Error`。
   */
  ensureStarted(ctx) {
    this.start(ctx, false);
  }

  /**
   * 启动或重建 Docker 沙箱容器：检查已有容器挂载是否匹配、解析或构建镜像、装配安全与挂载参数、
   * 创建并启动容器，最后等待 `/workspace` 就绪。
   *
   * @param {AbortSignal | null} ctx 取消信号。
   * @param {boolean} recreate 是否强制重建容器。
   * @returns {void} 无返回值；任意阶段失败时抛出 `Error`。
   */
  start(ctx, recreate) {
    // 延迟 require 打破与 conversation_sandbox.js 的同包循环依赖。
    const { conversationGuardMounts } = require("./conversation_sandbox.js");
    if (this.started && !recreate) {
      return;
    }
    this.started = false;
    const name = this.name;
    const workspace = this.workspace;
    const p = this.profile;
    const mounts = inspectDockerWorkspaceMounts(ctx, name);
    if (mounts !== null) {
      if (!dockerBindMatchesWorkspace(mounts.source, workspace)) {
        throw new Error(`docker sandbox ${name} is bound to ${mounts.source}, not ${workspace}`);
      }
      if (!recreate && !mounts.legacyMasks) {
        let reused = false;
        try {
          exec.CommandContext(ctx, "docker", "start", name).Run();
          waitDockerWorkspaceReady(ctx, name);
          reused = true;
        } catch {
          // 复用已有容器失败时落入重建分支。
        }
        if (reused) {
          this.started = true;
          return;
        }
      }
    }
    const built = ensureDockerImage(ctx, workspace, this.dockerfile);
    const image = built;
    const args = [
      "create",
      "--name",
      name,
      "--init",
      "--cap-drop=ALL",
      "--security-opt",
      "no-new-privileges",
      "-v",
      workspace + ":/workspace",
    ];
    // 原生安装以服务用户持有 0700 工作区；去除 DAC 能力后的 root 镜像无法访问其他 UID 的挂载目录，
    // 因此默认/root 镜像降权为当前有效 UID/GID 运行，显式指定非 root 用户的镜像则保持原样。
    const euid = typeof process.geteuid === "function" ? process.geteuid() : 0;
    if (euid !== 0) {
      let configured;
      try {
        configured = exec.CommandContext(ctx, "docker", "image", "inspect", "--format", "{{.Config.User}}", image).CombinedOutput();
      } catch (err) {
        const outStr = String(err.output ?? "").trim();
        const wrapped = new Error(`inspect sandbox image user: ${err.message}: ${outStr}`);
        wrapped.cause = err;
        throw wrapped;
      }
      const trimmed = String(configured).trim();
      const colonIdx = trimmed.indexOf(":");
      const user = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
      if (user === "" || user === "root" || user === "0") {
        const egid = typeof process.getegid === "function" ? process.getegid() : 0;
        args.push("--user", `${euid}:${egid}`);
      }
    }
    let network = (process.env.AGENTFLOW_DOCKER_NETWORK ?? "").trim();
    if (this.requirements.ConversationRoot !== "" || this.requirements.RunnerLoginRelay) {
      const [, relayNetwork] = conversationDockerAccess(ctx);
      if (relayNetwork !== "") {
        network = relayNetwork;
      }
      args.push("--add-host", "host.docker.internal:host-gateway");
    }
    if (network !== "") {
      args.push("--network", network);
    }
    const root = this.requirements.ConversationRoot;
    if (root !== "") {
      args.push(
        "-v",
        root + ":" + root + ":ro",
        "-v",
        path.join(root, "home") + ":" + path.join(root, "home"),
        "-v",
        workspace + ":" + path.join(root, "ws")
      );
      const guards = conversationGuardMounts(root);
      args.push(...guards);
    }
    const stateArgs = dockerAgentStateMountRequirements(this.requirements);
    args.push(...stateArgs);
    const cliDir = RuntimeCLIDir();
    if (cliDir !== "") {
      try {
        fs.mkdirSync(cliDir, { recursive: true, mode: 0o755 });
      } catch (err) {
        const wrapped = new Error(`prepare runtime CLI directory: ${err.message}`);
        wrapped.cause = err;
        throw wrapped;
      }
      args.push("--mount", "type=bind,src=" + cliDir + ",dst=" + cliDir + ",readonly");
    }
    if (p.ReadOnlyRootFS) {
      args.push("--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=256m");
    }
    if (image === isolatedRuntimeImage(this.dockerfile)) {
      args.push("--entrypoint", "sh", image, "-lc", "trap : TERM INT; sleep infinity & wait");
    } else {
      args.push(image, "sh", "-lc", "trap : TERM INT; sleep infinity & wait");
    }
    // 先解析替换镜像与挂载参数，再销毁旧工作区容器（新容器 ID 会使旧准备回执自然失效）。
    if (mounts !== null || recreate) {
      removeDockerWorkspaceContainers(ctx, name);
    }
    this.builtImage = built;
    try {
      exec.CommandContext(ctx, "docker", ...args).CombinedOutput();
    } catch (err) {
      dropEphemeralDockerImage(this.builtImage);
      this.builtImage = "";
      const wrapped = new Error(`docker create: ${err.message}: ${String(err.output ?? "")}`);
      wrapped.cause = err;
      throw wrapped;
    }
    try {
      exec.CommandContext(ctx, "docker", "start", name).CombinedOutput();
    } catch (err) {
      try {
        exec.CommandContext(ctx, "docker", "rm", "-f", name).Run();
      } catch {
        // Go：_ = exec.CommandContext(...).Run()
      }
      dropEphemeralDockerImage(this.builtImage);
      this.builtImage = "";
      const wrapped = new Error(`docker start: ${err.message}: ${String(err.output ?? "")}`);
      wrapped.cause = err;
      throw wrapped;
    }
    try {
      waitDockerWorkspaceReady(ctx, name);
    } catch (err) {
      try {
        exec.Command("docker", "rm", "-f", name).Run();
      } catch {
        // Go：_ = exec.Command(...).Run()
      }
      this.started = false;
      throw err;
    }
    this.started = true;
  }
}

/**
 * 清理指定沙箱容器及其一次性临时镜像（`agentflow-tmp-*`）；内容哈希缓存镜像予以保留以加速复用。
 * 在沙箱关闭与后台定时回收时调用，内部附加 60 秒超时上限以防阻塞引擎状态锁。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @param {string} container 待清理的容器名。
 * @param {string} image 关联的镜像名。
 * @returns {void} 无返回值。
 */
function removeDockerSandbox(ctx, container, image) {
  if (!dockerAvailable()) {
    return;
  }
  const signals = [];
  if (ctx instanceof AbortSignal) {
    signals.push(ctx);
  }
  signals.push(AbortSignal.timeout(dockerTeardownTimeout));
  const timeoutCtx = AbortSignal.any(signals);
  if (container.trim() !== "") {
    try {
      removeDockerWorkspaceContainers(timeoutCtx, container);
    } catch {
      // Go：_ = removeDockerWorkspaceContainers(ctx, container)
    }
  }
  if (ephemeralDockerImage(image)) {
    try {
      exec.CommandContext(timeoutCtx, "docker", "rmi", "-f", image).Run();
    } catch {
      // Go：_ = exec.CommandContext(...).Run()
    }
  }
}

/** 沙箱容器销毁超时时长（毫秒，对应 Go `60 * time.Second`）。 */
const dockerTeardownTimeout = 60 * 1000;

/** 历史版本遗留脚本伴随容器的名称后缀。 */
const legacyDockerScriptSuffix = "-scripts";

/**
 * 按顺序移除工作区关联的旧版脚本伴随容器、浏览器伴随容器及主工作区容器。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @param {string} container 主工作区容器名。
 * @returns {void} 无返回值；容器删除发生非“已不存在”错误时抛出 `Error`。
 */
function removeDockerWorkspaceContainers(ctx, container) {
  // 延迟 require 打破与 browser.js 的同包循环依赖。
  const { removeDockerBrowser } = require("./browser.js");
  removeDockerContainer(ctx, container + legacyDockerScriptSuffix);
  removeDockerBrowser(ctx, container);
  removeDockerContainer(ctx, container);
}

/**
 * 强制删除单个 Docker 容器；若容器已不存在则视为成功。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @param {string} name 容器名。
 * @returns {void} 无返回值；非预期错误时抛出 `Error`。
 */
function removeDockerContainer(ctx, name) {
  try {
    exec.CommandContext(ctx, "docker", "rm", "-f", name).CombinedOutput();
  } catch (err) {
    const outStr = String(err.output ?? "");
    if (!dockerObjectGone(outStr, err)) {
      const wrapped = new Error(`remove Docker container ${name}: ${err.message}: ${outStr.trim()}`);
      wrapped.cause = err;
      throw wrapped;
    }
  }
}

let dockerAvailableChecked = false;
let dockerAvailableResult = false;

/**
 * 检查当前宿主机 `PATH` 中是否安装了 `docker` CLI，并缓存首次探测结果。
 * 对应 Go `sync.OnceValue`，避免在仅使用本地驱动的控制面上频繁派生子进程。
 *
 * @returns {boolean} 找到 `docker` 可执行文件返回 `true`，否则返回 `false`。
 */
function dockerAvailable() {
  if (!dockerAvailableChecked) {
    try {
      exec.LookPath("docker");
      dockerAvailableResult = true;
    } catch {
      dockerAvailableResult = false;
    }
    dockerAvailableChecked = true;
  }
  return dockerAvailableResult;
}

/** Docker 守护进程就绪探测缓存（1 分钟有效期）。 */
const dockerReady = {
  /** @type {Date | null} 上次探测时间 */
  checked: null,
  /** @type {boolean} 上次探测结果 */
  ok: false,
};

/**
 * 检测 Docker 守护进程是否可正常响应，并将结果缓存 1 分钟以降低 UI 页面轮询开销。
 *
 * @returns {boolean} 守护进程正常响应返回 `true`，否则返回 `false`。
 */
function DockerReady() {
  if (dockerReady.checked !== null && Date.now() - dockerReady.checked.getTime() < 60 * 1000) {
    return dockerReady.ok;
  }
  let ok = false;
  if (dockerAvailable()) {
    const ctx = AbortSignal.timeout(3 * 1000);
    try {
      exec.CommandContext(ctx, "docker", "version", "--format", "{{.Server.Version}}").Run();
      ok = true;
    } catch {
      ok = false;
    }
  }
  dockerReady.checked = new Date();
  dockerReady.ok = ok;
  return ok;
}

/**
 * 将命令包装在 `/workspace` 下通过登录 Shell 执行，避免使用 `docker exec -w` 触发 runc 126 错误；
 * 同时注入工作区助手 bin、按需 CLI 与共享 CLI 路径，并降级内层 `sh -lc` 防止二次登录覆盖 `PATH`。
 *
 * @param {string[]} argv 原始命令及参数数组。
 * @returns {string[]} 包装后的 `sh -lc ...` 参数数组。
 */
function dockerWorkspaceExecArgv(argv) {
  // 延迟 require 打破与 conversation_sandbox.js / toolchain.js 的同包循环依赖。
  const { dockerCLISharedPath } = require("./conversation_sandbox.js");
  const { toolchainPathSetup } = require("./toolchain.js");
  const launch = dockerMCPCallLaunch + toolchainPathSetup + "PATH=$PATH:" + dockerCLISharedPath + "\nexport PATH\n";
  if (argv.length === 0) {
    return ["sh", "-lc", launch + "pwd"];
  }
  return ["sh", "-lc", launch + 'exec "$0" "$@"', ...dropShellLoginFlag(argv)];
}

/**
 * 容器内命令启动前导 Shell 片段：切换至 `/workspace`，前置工作区助手 bin 与按需 CLI 路径。
 * 注：Go 原文在此常量末尾拼接了 `toolchainPathSetup`；为避免与 `toolchain.js` 产生模块加载期循环引用，
 * `toolchainPathSetup` 在 `execOnce` 与 `dockerWorkspaceExecArgv` 调用处动态拼接。
 */
const dockerMCPCallLaunch = `cd /workspace || exit
if [ -x /workspace/.agentflow/runtime/bin/agentflow-helper ]; then
  PATH=/workspace/.agentflow/runtime/bin:$PATH
  export PATH
fi
if [ -n "\${AGENTFLOW_RUNTIME_CLI_PATH:-}" ] && [ -d "$AGENTFLOW_RUNTIME_CLI_PATH" ]; then
  PATH=$PATH:$AGENTFLOW_RUNTIME_CLI_PATH
  export PATH
fi
`;

/**
 * 判断子进程错误是否为容器内 CLI 缺失（退出码 127）。
 * 兼容 Go `exec.ExitError`（`ExitCode()`）、Node `spawnSync` 退出码属性及 `"exit status 127"` 报错格式。
 *
 * @param {Error | null | undefined} err 子进程错误对象。
 * @returns {boolean} 退出码为 127 返回 `true`，否则返回 `false`。
 */
function isDockerCLIMissing(err) {
  if (!err) {
    return false;
  }
  if (typeof err.ExitCode === "function") {
    return err.ExitCode() === 127;
  }
  if (err.exitCode === 127 || err.status === 127) {
    return true;
  }
  return err.message === "exit status 127";
}

/**
 * 移除内层 Shell 命令（`sh`/`bash`/`dash`/`zsh`）的登录标志（`-l`/`--login`，并将 `-lc`/`-cl` 降级为 `-c`），
 * 防止二次登录 Shell 覆盖外层已配置好的工作区 `PATH`。
 *
 * @param {string[]} argv 原始命令参数数组。
 * @returns {string[]} 处理后的命令参数数组。
 */
function dropShellLoginFlag(argv) {
  if (argv.length === 0) {
    return argv;
  }
  switch (path.basename(argv[0])) {
    case "sh":
    case "bash":
    case "dash":
    case "zsh":
      break;
    default:
      return argv;
  }
  const out = [argv[0]];
  for (const arg of argv.slice(1)) {
    switch (arg) {
      case "-lc":
      case "-cl":
        out.push("-c");
        break;
      case "-l":
      case "--login":
        continue;
      default:
        out.push(arg);
        break;
    }
  }
  return out;
}

/**
 * 判断错误是否为容器工作目录挂载失效（runc 126 / cwd 超出容器挂载命名空间）。
 *
 * @param {Error | null | undefined} err 待检测错误对象。
 * @returns {boolean} 属于 cwd 挂载失效返回 `true`，否则返回 `false`。
 */
function IsCwdMountFailure(err) {
  return isDockerCwdUnsafe("", err);
}

/**
 * 判断错误是否属于部署或重启导致的沙箱中断（上下文取消、进程被 SIGKILL/SIGTERM 终止、或底层容器/exec 实例丢失）。
 * 此类中断应暂停节点等待续跑，而不消耗最大重试次数。
 *
 * @param {Error | null | undefined} err 待检测错误对象。
 * @returns {boolean} 属于沙箱中断返回 `true`，否则返回 `false`。
 */
function IsSandboxInterrupt(err) {
  if (!err) {
    return false;
  }
  if (err.name === "AbortError" || err.code === "ABORT_ERR") {
    return true;
  }
  const msg = String(err.message ?? err).toLowerCase();
  return (
    msg.includes("context canceled") ||
    msg.includes("signal: killed") ||
    msg.includes("signal: terminated") ||
    isMissingDockerExec(err)
  );
}

/**
 * 判断错误文本是否表明 Docker exec 实例或容器已不存在。
 *
 * @param {Error | null | undefined} err 待检测错误对象。
 * @returns {boolean} 匹配容器/exec 丢失特征返回 `true`，否则返回 `false`。
 */
function isMissingDockerExec(err) {
  if (!err) {
    return false;
  }
  return looksLikeDockerExecGone(String(err.message ?? err));
}

/**
 * 检测文本中是否包含 Docker 守护进程报告 exec 实例或容器不存在/未运行的典型报错片段。
 *
 * @param {string} text 待检测文本。
 * @returns {boolean} 命中特征返回 `true`，否则返回 `false`。
 */
function looksLikeDockerExecGone(text) {
  const msg = text.toLowerCase();
  return (
    msg.includes("no such exec instance") ||
    msg.includes("no such container") ||
    msg.includes("container not found") ||
    (msg.includes("error response from daemon") && msg.includes("is not running"))
  );
}

/**
 * 若 `err` 尚未包含 Docker exec 丢失特征，则从命令输出尾部提取守护进程自身的错误行并附加到 `err` 上。
 *
 * @param {string} out 命令合并输出文本。
 * @param {Error | null} err 原始错误对象。
 * @returns {Error | null} 附加了守护进程报错摘录的错误对象，或原错误。
 */
function annotateDockerExecError(out, err) {
  if (!err || looksLikeDockerExecGone(String(err.message ?? err))) {
    return err;
  }
  const excerpt = dockerInterruptExcerpt(out);
  if (excerpt === "") {
    return err;
  }
  const wrapped = new Error(`${err.message}: ${excerpt}`);
  wrapped.cause = err;
  return wrapped;
}

/**
 * 从命令输出最后若干行中提取 Docker CLI 自身打印的守护进程中断错误行（最多截断至 300 字符）。
 * 仅匹配以 `error response from daemon:` 或 `error: no such` 开头的行，防止普通构建日志误触发无限重入队。
 *
 * @param {string} out 命令合并输出文本。
 * @returns {string} 提取出的守护进程报错行；未匹配时返回空字符串。
 */
function dockerInterruptExcerpt(out) {
  let lines = out.replace(/\n+$/, "").split("\n");
  if (lines.length > dockerInterruptTailLines) {
    lines = lines.slice(lines.length - dockerInterruptTailLines);
  }
  for (let line of lines) {
    line = line.trim();
    const lower = line.toLowerCase();
    if (!lower.startsWith("error response from daemon:") && !lower.startsWith("error: no such")) {
      continue;
    }
    if (!looksLikeDockerExecGone(lower)) {
      continue;
    }
    if (line.length > 300) {
      return line.slice(0, 300);
    }
    return line;
  }
  return "";
}

/** 扫描 Docker CLI 中断报错行时检查的输出尾部行数。 */
const dockerInterruptTailLines = 5;

/**
 * 判断命令输出与错误是否命中容器工作目录挂载不安全或 runc exec 126 异常特征。
 *
 * @param {string} out 命令合并输出文本。
 * @param {Error | null | undefined} err 错误对象。
 * @returns {boolean} 命中特征返回 `true`，否则返回 `false`。
 */
function isDockerCwdUnsafe(out, err) {
  if (!err) {
    return false;
  }
  const msg = (out + "\n" + String(err.message ?? err)).toLowerCase();
  return (
    msg.includes("outside of container mount") ||
    msg.includes("container breakout") ||
    msg.includes("oci runtime exec failed") ||
    msg.includes("exit status 126")
  );
}

/**
 * 容器 `/workspace` 挂载检查结果。
 */
class dockerWorkspaceMounts {
  /**
   * 构造挂载检查结果对象，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<dockerWorkspaceMounts>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {string} `/workspace` 对应的宿主机挂载源路径 */
    this.source = init.source ?? "";
    /** @type {boolean} 是否仍存在历史版本的隔离遮罩挂载 */
    this.legacyMasks = init.legacyMasks ?? false;
  }
}

/**
 * 通过 `docker inspect` 读取指定容器的挂载列表，提取 `/workspace` 源路径及是否存在旧版隔离遮罩挂载。
 * 容器不存在时返回 `null`。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @param {string} name 容器名。
 * @returns {dockerWorkspaceMounts | null} 挂载检查结果；容器不存在返回 `null`，其余错误抛出 `Error`。
 */
function inspectDockerWorkspaceMounts(ctx, name) {
  let out;
  try {
    out = exec.CommandContext(ctx, "docker", "inspect", "--type", "container", "--format", "{{json .Mounts}}", name).CombinedOutput();
  } catch (err) {
    const outStr = String(err.output ?? "");
    if (dockerObjectGone(outStr, err)) {
      return null;
    }
    const wrapped = new Error(`docker inspect mounts: ${err.message}: ${outStr.trim()}`);
    wrapped.cause = err;
    throw wrapped;
  }
  let mounts;
  try {
    mounts = JSON.parse(String(out));
  } catch (err) {
    const wrapped = new Error(`decode Docker mounts for ${name}: ${err.message}`);
    wrapped.cause = err;
    throw wrapped;
  }
  const workspace = new dockerWorkspaceMounts();
  for (const mount of mounts ?? []) {
    switch (mount.Destination) {
      case "/workspace":
        workspace.source = mount.Source;
        break;
      case "/workspace/.agentflow/isolation/empty-dir":
      case "/workspace/.agentflow/isolation/empty-file":
        // 旧容器在重启后仍会保留这些遮罩挂载，标记以便触发重建清理。
        workspace.legacyMasks = true;
        break;
    }
  }
  return workspace;
}

/**
 * 比较容器 `/workspace` 的宿主机挂载源路径与期望工作区路径在规范化后是否一致。
 *
 * @param {string} source 容器实际挂载的宿主机源路径。
 * @param {string} workspace 期望的工作区路径。
 * @returns {boolean} 两者指向同一目录返回 `true`，否则返回 `false`。
 */
function dockerBindMatchesWorkspace(source, workspace) {
  if (source.trim() === "" || workspace.trim() === "") {
    return false;
  }
  const want = path.resolve(workspace);
  const got = path.resolve(source);
  return path.normalize(got) === path.normalize(want);
}

/**
 * 扫描所有以 `agentflow-` 为前缀的容器，返回 `/workspace` 挂载直接位于 `root` 下的容器名到工作区目录名映射。
 * 通过挂载路径而非容器名判断归属，避免误清理同宿主机上其他 runner 守护进程创建的容器。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @param {string} root 当前沙箱管理器负责的工作区根目录。
 * @returns {Record<string, string> | null} 容器名到工作区目录名映射；无 Docker 时返回 `null`，命令失败时抛出 `Error`。
 */
function dockerSandboxesUnder(ctx, root) {
  if (!dockerAvailable()) {
    return null;
  }
  const absRoot = path.resolve(root);
  let ids;
  try {
    ids = exec.CommandContext(ctx, "docker", "ps", "-aq", "--filter", "name=^/" + dockerSandboxPrefix).Output();
  } catch (err) {
    const wrapped = new Error(`docker ps: ${err.message}`);
    wrapped.cause = err;
    throw wrapped;
  }
  const idText = String(ids).trim();
  const idList = idText === "" ? [] : idText.split(/\s+/);
  const out = collectDockerSandboxMounts(ctx, idList);
  return parseDockerSandboxMounts(out, absRoot);
}

/** 单行 `docker inspect` 模板：输出 `容器名\t/workspace 宿主机挂载路径`。 */
const dockerSandboxMountFormat = '{{.Name}}\t{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.Source}}{{end}}{{end}}';

/**
 * 逐个检查容器的 `/workspace` 挂载信息；若容器在 `ps` 与 `inspect` 之间已消失则跳过，避免单个并发销毁中断整轮回收。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @param {string[]} ids 待检查的容器 ID 列表。
 * @returns {string} 按行拼接的 `名称\t挂载源路径` 文本；非“已不存在”错误时抛出 `Error`。
 */
function collectDockerSandboxMounts(ctx, ids) {
  let outText = "";
  for (const id of ids) {
    let out;
    try {
      out = exec.CommandContext(ctx, "docker", "inspect", "-f", dockerSandboxMountFormat, id).CombinedOutput();
    } catch (err) {
      const outStr = String(err.output ?? "");
      if (dockerObjectGone(outStr, err)) {
        continue;
      }
      const wrapped = new Error(`docker inspect ${id}: ${err.message}: ${outStr.trim()}`);
      wrapped.cause = err;
      throw wrapped;
    }
    const line = String(out).trim();
    if (line === "") {
      continue;
    }
    outText += line + "\n";
  }
  return outText;
}

/**
 * 判断 Docker 命令输出与错误是否表示目标容器或对象已不存在。
 *
 * @param {string} output 命令输出文本。
 * @param {Error | null | undefined} err 命令错误对象。
 * @returns {boolean} 对象不存在返回 `true`，否则返回 `false`。
 */
function dockerObjectGone(output, err) {
  if (!err) {
    return false;
  }
  const msg = (output + "\n" + String(err.message ?? err)).toLowerCase();
  return (
    msg.includes("no such object") ||
    msg.includes("no such container") ||
    msg.includes("container not found")
  );
}

/**
 * 解析 `docker inspect` 输出的 `name\tbindSource` 行，仅保留挂载源直接位于 `absRoot` 下一级的容器。
 *
 * @param {string} out `collectDockerSandboxMounts` 返回的多行文本。
 * @param {string} absRoot 规范化后的工作区根目录绝对路径。
 * @returns {Record<string, string>} 容器名到工作区目录名的映射。
 */
function parseDockerSandboxMounts(out, absRoot) {
  const found = {};
  for (const line of out.trim().split("\n")) {
    const trimmedLine = line.trim();
    const tabIdx = trimmedLine.indexOf("\t");
    if (tabIdx < 0) {
      continue;
    }
    let name = trimmedLine.slice(0, tabIdx).trim();
    if (name.startsWith("/")) {
      name = name.slice(1);
    }
    const source = trimmedLine.slice(tabIdx + 1).trim();
    if (name === "" || source === "") {
      continue;
    }
    const abs = path.resolve(source);
    if (path.dirname(abs) !== absRoot) {
      continue;
    }
    found[name] = path.basename(abs);
  }
  return found;
}

/**
 * 创建 `dockerSandbox` 实例；延迟至首次 `Exec` 再执行 `docker create`，
 * 确保仓库克隆完成后再建立工作区挂载，避免 git 替换目录 inode 导致 runc 126 失败。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @param {string} id 沙箱 ID。
 * @param {string} workspace 宿主机工作区路径。
 * @param {SandboxProfile} p 沙箱配置档案。
 * @param {SandboxRequirements} requirements 沙箱附加挂载与网络需求。
 * @param {DockerfileDefinition} dockerfile Dockerfile 定义。
 * @returns {dockerSandbox} 新建的 Docker 沙箱实例；Dockerfile 内容为空时抛出 `Error`。
 */
function createDocker(ctx, id, workspace, p, requirements, dockerfile) {
  if (dockerfile.Content.trim() === "") {
    throw new Error("docker sandbox requires a dockerfile");
  }
  return new dockerSandbox({
    id,
    name: dockerContainerName(id),
    workspace,
    profile: p,
    requirements,
    dockerfile,
  });
}

/** Docker 沙箱容器名称前缀。 */
const dockerSandboxPrefix = "agentflow-";

/** 内容哈希缓存镜像名称前缀。 */
const dockerCachedImagePrefix = "agentflow-img-";

/** 按次创建的一次性临时镜像名称前缀。 */
const dockerTempImagePrefix = "agentflow-tmp-";

/**
 * 根据沙箱 ID 生成 Docker 容器名。
 *
 * @param {string} id 沙箱 ID。
 * @returns {string} 带前缀的容器名。
 */
function dockerContainerName(id) {
  return dockerSandboxPrefix + id;
}

/**
 * 根据沙箱 ID 生成一次性临时镜像名。
 *
 * @param {string} id 沙箱 ID。
 * @returns {string} 带前缀的安全镜像名。
 */
function tempDockerImageName(id) {
  return dockerTempImagePrefix + safeID(id);
}

/**
 * 判断镜像名是否为按次创建的一次性临时镜像（`agentflow-tmp-*`）。
 *
 * @param {string} image 镜像名。
 * @returns {boolean} 是临时镜像返回 `true`，否则返回 `false`。
 */
function ephemeralDockerImage(image) {
  return image.trim().startsWith(dockerTempImagePrefix);
}

/**
 * 若给定镜像属于一次性临时镜像，则静默尝试执行 `docker rmi -f` 清理。
 *
 * @param {string} image 镜像名。
 * @returns {void} 无返回值。
 */
function dropEphemeralDockerImage(image) {
  if (!ephemeralDockerImage(image)) {
    return;
  }
  try {
    exec.Command("docker", "rmi", "-f", image).Run();
  } catch {
    // Go：_ = exec.Command(...).Run()
  }
}

/**
 * 根据 Dockerfile 内容与附带文件的 SHA-256 哈希前 16 位十六进制字符生成缓存镜像名。
 *
 * @param {DockerfileDefinition} dockerfile Dockerfile 定义。
 * @returns {string} 内容哈希缓存镜像名。
 */
function cachedDockerImageName(dockerfile) {
  const sum = crypto.createHash("sha256").update(dockerImageCacheKey(dockerfile)).digest("hex");
  return dockerCachedImagePrefix + sum.slice(0, 16);
}

/**
 * 将 Dockerfile 正文及按文件名排序后的全部上下文附带文件拼装为以 `\0` 分隔的字节缓冲区，用于计算缓存哈希。
 *
 * @param {DockerfileDefinition} dockerfile Dockerfile 定义。
 * @returns {Buffer} 用于哈希计算的序列化字节数据。
 */
function dockerImageCacheKey(dockerfile) {
  const parts = [dockerfile.Content, "\0"];
  const files = dockerfile.Files ?? {};
  const names = Object.keys(files).sort();
  for (const name of names) {
    parts.push(name, "\0", files[name], "\0");
  }
  return Buffer.from(parts.join(""), "utf8");
}

/**
 * 检查本地 Docker 守护进程中是否已存在指定镜像。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @param {string} image 镜像名或标签。
 * @returns {boolean} 镜像存在返回 `true`，否则返回 `false`。
 */
function dockerImageExists(ctx, image) {
  if (image.trim() === "" || !dockerAvailable()) {
    return false;
  }
  try {
    exec.CommandContext(ctx, "docker", "image", "inspect", image).Run();
    return true;
  } catch {
    return false;
  }
}

/**
 * 检测给定 Dockerfile 对应的本地缓存镜像（或预装隔离运行时镜像）是否已存在。
 * 供引擎在首次运行前提示用户即将进入较长的镜像构建阶段。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @param {DockerfileDefinition} dockerfile Dockerfile 定义。
 * @returns {boolean} 本地已有对应镜像返回 `true`，否则返回 `false`。
 */
function DockerImageCached(ctx, dockerfile) {
  if (dockerfile.Content.trim() === "") {
    return false;
  }
  const image = isolatedRuntimeImage(dockerfile);
  if (image !== "") {
    return dockerImageExists(ctx, image);
  }
  return dockerImageExists(ctx, cachedDockerImageName(effectiveIsolatedDockerfile(dockerfile)));
}

/**
 * 回收不再被目录定义保留且当前无任何容器引用的过期内容哈希缓存镜像。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @param {Record<string, boolean>} keep 需保留的缓存镜像名集合（对应 Go `map[string]struct{}`）。
 * @returns {number} 本次成功删除的镜像数量；失败时抛出 `Error`。
 */
function reclaimCachedDockerImages(ctx, keep) {
  const listed = listCachedDockerImages(ctx);
  const inUse = cachedDockerImagesInUse(ctx);
  let removed = 0;
  for (const image of staleCachedDockerImages(listed, keep, inUse)) {
    try {
      exec.CommandContext(ctx, "docker", "rmi", "-f", image).CombinedOutput();
    } catch (err) {
      const wrapped = new Error(`docker rmi ${image}: ${err.message}: ${String(err.output ?? "").trim()}`);
      wrapped.cause = err;
      throw wrapped;
    }
    removed++;
  }
  return removed;
}

/**
 * 列出本地所有带 `agentflow-img-` 前缀的缓存镜像仓库名。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @returns {string[]} 去重后的缓存镜像名列表；命令失败时抛出 `Error`。
 */
function listCachedDockerImages(ctx) {
  let out;
  try {
    out = exec.CommandContext(ctx, "docker", "images", "--format", "{{.Repository}}", "--filter", "reference=" + dockerCachedImagePrefix + "*").Output();
  } catch (err) {
    const wrapped = new Error(`docker images: ${err.message}: ${String(err.output ?? "").trim()}`);
    wrapped.cause = err;
    throw wrapped;
  }
  return parseCachedDockerImageNames(String(out));
}

/**
 * 收集当前全部容器（含已停止容器）正在引用的缓存镜像名集合。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @returns {Record<string, boolean>} 正在使用中的缓存镜像名集合（对应 Go `map[string]struct{}`）；失败时抛出 `Error`。
 */
function cachedDockerImagesInUse(ctx) {
  let out;
  try {
    out = exec.CommandContext(ctx, "docker", "ps", "-a", "--format", "{{.Image}}").Output();
  } catch (err) {
    const wrapped = new Error(`docker ps: ${err.message}: ${String(err.output ?? "").trim()}`);
    wrapped.cause = err;
    throw wrapped;
  }
  const used = {};
  for (const image of parseCachedDockerImageNames(String(out))) {
    used[image] = true;
  }
  return used;
}

/**
 * 从多行 Docker 输出中解析、规范化并去重缓存镜像名列表。
 *
 * @param {string} out Docker 命令输出文本。
 * @returns {string[]} 去重后的合法缓存镜像名数组。
 */
function parseCachedDockerImageNames(out) {
  const names = [];
  const seen = {};
  for (const line of out.split("\n")) {
    const name = normalizeCachedDockerImageName(line);
    if (name === "") {
      continue;
    }
    if (seen[name]) {
      continue;
    }
    seen[name] = true;
    names.push(name);
  }
  return names;
}

/**
 * 去除镜像名首尾空白与尾部 `:tag`，并校验是否以 `agentflow-img-` 开头。
 *
 * @param {string} raw 原始镜像名字符串。
 * @returns {string} 规范化后的缓存镜像名；不符合前缀要求时返回空字符串。
 */
function normalizeCachedDockerImageName(raw) {
  let name = raw.trim();
  if (name === "") {
    return "";
  }
  const tag = name.lastIndexOf(":");
  if (tag > 0 && !name.slice(tag).includes("/")) {
    name = name.slice(0, tag);
  }
  if (!name.startsWith(dockerCachedImagePrefix)) {
    return "";
  }
  return name;
}

/**
 * 从已列出的缓存镜像中筛选出既不在保留集合中、也未被任何容器使用的过期镜像列表。
 *
 * @param {string[]} listed 本地全部缓存镜像名。
 * @param {Record<string, boolean>} keep 需保留的镜像名集合。
 * @param {Record<string, boolean>} inUse 正在被容器使用的镜像名集合。
 * @returns {string[]} 可安全删除的过期缓存镜像名数组。
 */
function staleCachedDockerImages(listed, keep, inUse) {
  const stale = [];
  for (const image of listed) {
    if (!image.startsWith(dockerCachedImagePrefix)) {
      continue;
    }
    if (keep && keep[image]) {
      continue;
    }
    if (inUse && inUse[image]) {
      continue;
    }
    stale.push(image);
  }
  return stale;
}

/**
 * 轮询等待新启动容器的 `/workspace` 挂载目录可正常访问（最多等待 20 秒，每 200ms 重试一次）。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @param {string} name 容器名。
 * @returns {void} 就绪后无返回值；取消或超时时抛出 `Error`。
 */
function waitDockerWorkspaceReady(ctx, name) {
  const deadline = Date.now() + 20 * 1000;
  let lastOut = "";
  let lastErr = null;
  for (;;) {
    try {
      lastOut = String(exec.CommandContext(ctx, "docker", "exec", name, "sh", "-lc", "cd /workspace && pwd").CombinedOutput());
      lastErr = null;
    } catch (err) {
      lastErr = err;
      lastOut = String(err.output ?? "");
    }
    if (lastErr === null && lastOut.includes("/workspace")) {
      return;
    }
    if (ctx instanceof AbortSignal && ctx.aborted) {
      throw ctx.reason ?? new Error("context canceled");
    }
    if (Date.now() > deadline) {
      if (lastErr === null) {
        lastErr = new Error(`unexpected pwd output ${JSON.stringify(lastOut.trim())}`);
      }
      const wrapped = new Error(`docker workspace not ready: ${lastErr.message}: ${lastOut.trim()}`);
      wrapped.cause = lastErr;
      throw wrapped;
    }
    // 同步等待 200 毫秒，对应 Go `time.Sleep(200 * time.Millisecond)`。
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}

/**
 * 构造 `docker build` 命令参数数组。
 *
 * @param {string} image 目标镜像名。
 * @param {string} contextDir 构建上下文目录路径。
 * @returns {string[]} 传给 `docker` 的参数数组。
 */
function dockerBuildArgs(image, contextDir) {
  return ["build", "-t", image, contextDir];
}

/**
 * 在工作区控制目录下重置并写入 `Dockerfile` 及全部受控上下文附带文件，同时防御路径穿越。
 *
 * @param {string} workspace 宿主机工作区路径。
 * @param {DockerfileDefinition} dockerfile Dockerfile 定义。
 * @returns {string} 生成好的构建上下文目录路径；内容为空或路径非法时抛出 `Error`。
 */
function prepareDockerfileBuildContext(workspace, dockerfile) {
  if (dockerfile.Content.trim() === "") {
    throw new Error("dockerfile content is empty");
  }
  let contextID;
  try {
    contextID = catalogDirName(dockerfile.ID);
  } catch {
    contextID = "default";
  }
  const root = resetControlDirectory(workspace, "docker", contextID);
  writeManagedFile(workspace, path.join(root, "Dockerfile"), Buffer.from(dockerfile.Content, "utf8"), 0o600);
  for (const [name, data] of Object.entries(dockerfile.Files ?? {})) {
    try {
      ValidateRelativeFilePath(name);
    } catch (err) {
      const wrapped = new Error(`dockerfile file: ${err.message}`);
      wrapped.cause = err;
      throw wrapped;
    }
    const normalizedSlash = name.split("/").join(path.sep);
    if (path.basename(name) === "Dockerfile" && path.dirname(normalizedSlash) === ".") {
      continue;
    }
    const target = path.join(root, path.normalize(normalizedSlash));
    const rel = path.relative(root, target);
    if (rel === ".." || rel.startsWith(".." + path.sep)) {
      throw new Error(`invalid dockerfile file path ${JSON.stringify(name)}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
    writeManagedFile(workspace, target, Buffer.from(data, "utf8"), 0o644);
  }
  return root;
}

/**
 * 确保沙箱所需 Docker 镜像已就绪：若匹配预装隔离运行时镜像则直接校验存在性，
 * 否则检查内容哈希缓存镜像并在未命中时通过 `procwatch.Run` 构建镜像并上报进度。
 *
 * @param {AbortSignal | null} ctx 取消信号。
 * @param {string} workspace 宿主机工作区路径。
 * @param {DockerfileDefinition} dockerfile Dockerfile 定义。
 * @returns {string} 可用的镜像名；镜像缺失或构建失败时抛出 `Error`。
 */
function ensureDockerImage(ctx, workspace, dockerfile) {
  const prebuilt = isolatedRuntimeImage(dockerfile);
  if (prebuilt !== "") {
    if (!dockerImageExists(ctx, prebuilt)) {
      throw new Error(`isolated runtime image ${JSON.stringify(prebuilt)} is not available in the sandbox Docker daemon`);
    }
    return prebuilt;
  }
  dockerfile = effectiveIsolatedDockerfile(dockerfile);
  const image = cachedDockerImageName(dockerfile);
  if (dockerImageExists(ctx, image)) {
    return image;
  }
  const contextDir = prepareDockerfileBuildContext(workspace, dockerfile);
  const args = dockerBuildArgs(image, contextDir);
  const watch = dockerBuildWatch(dockerfile);
  const report = DockerBuildProgressObserver(ctx);
  const build = (buildCtx) => {
    const cmd = exec.CommandContext(buildCtx, "docker", ...args);
    if (report !== null) {
      cmd.Env = [...cmd.Environ(), "BUILDKIT_PROGRESS=plain"];
    }
    return cmd;
  };
  let buildID = "";
  if (report !== null) {
    buildID = crypto.randomBytes(16).toString("base64url");
    let step = "启动构建";
    report(new WorkspaceImageBuildProgress({ ID: buildID, Step: step }));
    watch.OnLine = (line) => {
      const next = dockerBuildStep(line);
      if (next !== "" && next !== step) {
        step = next;
        report(new WorkspaceImageBuildProgress({ ID: buildID, Step: step }));
      }
    };
  }
  let tail = "";
  let buildErr = null;
  try {
    tail = procwatch.Run(ctx, build, watch);
  } catch (err) {
    buildErr = err;
    tail = err.tail ?? "";
  }
  if (report !== null) {
    report(new WorkspaceImageBuildProgress({ ID: buildID, Done: true, Failed: buildErr !== null }));
  }
  if (buildErr !== null) {
    // 仅保留尾部日志，防止长时间 apt 输出导致错误对象过大。
    const wrapped = new Error(`docker build: ${buildErr.message}: ${tail}`);
    wrapped.cause = buildErr;
    throw wrapped;
  }
  return image;
}

/** 镜像构建静默停滞超时环境变量名（仅显式配置时生效）。 */
const dockerBuildStallEnv = "AGENTFLOW_DOCKER_BUILD_STALL_TIMEOUT";

/** 镜像构建总超时环境变量名（仅显式配置时生效）。 */
const dockerBuildTimeoutEnv = "AGENTFLOW_DOCKER_BUILD_TIMEOUT";

/**
 * 构造传给 `procwatch.Run` 的镜像构建监控选项。
 *
 * @param {DockerfileDefinition} dockerfile Dockerfile 定义。
 * @returns {object} `procwatch.Options` 实例。
 */
function dockerBuildWatch(dockerfile) {
  let name = dockerfile.Name.trim();
  if (name === "") {
    name = dockerfile.ID.trim();
  }
  let label = "构建沙箱镜像";
  if (name !== "") {
    label += " " + name;
  }
  return new procwatch.Options({
    Stage: "image",
    Label: label,
    Stall: procwatch.DurationEnv(dockerBuildStallEnv, 0),
    StallEnv: dockerBuildStallEnv,
    Timeout: procwatch.DurationEnv(dockerBuildTimeoutEnv, 0),
    TimeoutEnv: dockerBuildTimeoutEnv,
  });
}

/**
 * 若当前 Dockerfile 属于平台内置隔离镜像配方，则返回环境变量 `AGENTFLOW_ISOLATED_IMAGE` 指定的预构建镜像名。
 *
 * @param {DockerfileDefinition} dockerfile Dockerfile 定义。
 * @returns {string} 预构建运行时镜像名；不适用或未配置时返回空字符串。
 */
function isolatedRuntimeImage(dockerfile) {
  if (!isBuiltInIsolatedDockerfile(dockerfile)) {
    return "";
  }
  return (process.env.AGENTFLOW_ISOLATED_IMAGE ?? "").trim();
}

/** 平台内置隔离镜像的基础层定义（Node 22 + 常用系统工具）。 */
const isolatedDockerfileBase = "FROM node:22-bookworm\nRUN apt-get update && apt-get install -y --no-install-recommends git openssh-client python3 ripgrep ca-certificates curl && rm -rf /var/lib/apt/lists/*\n";

/** 旧版预置通用 Docker 沙箱的 Dockerfile 配方。 */
const legacyIsolatedDockerfile = isolatedDockerfileBase + "RUN npm install -g @openai/codex @anthropic-ai/claude-code @tencent-ai/codebuddy-code\nWORKDIR /workspace\n";

/**
 * 平台默认隔离镜像的 Dockerfile 配方。
 * 与此配方或旧版预置配方一致的沙箱可直接使用 `AGENTFLOW_ISOLATED_IMAGE` 运行而无需自行构建。
 */
const IsolatedDockerfile = isolatedDockerfileBase + 'RUN npm install -g @openai/codex @anthropic-ai/claude-code\nARG CODEBUDDY_PACKAGE=@tencent-ai/codebuddy-code\nRUN if [ -n "$CODEBUDDY_PACKAGE" ]; then npm install -g "$CODEBUDDY_PACKAGE"; fi\nWORKDIR /workspace\n';

/**
 * 判断给定 Dockerfile 是否为无额外附带文件的平台内置隔离镜像配方（新版或旧版）。
 *
 * @param {DockerfileDefinition} dockerfile Dockerfile 定义。
 * @returns {boolean} 是内置隔离配方返回 `true`，否则返回 `false`。
 */
function isBuiltInIsolatedDockerfile(dockerfile) {
  return (
    Object.keys(dockerfile.Files ?? {}).length === 0 &&
    (dockerfile.Content === IsolatedDockerfile || dockerfile.Content === legacyIsolatedDockerfile)
  );
}

/**
 * 按环境变量 `AGENTFLOW_SKIP_CODEBUDDY_INSTALL=1` 调整内置隔离 Dockerfile 配方（跳过 CodeBuddy 包安装）。
 * 返回浅拷贝后的 `DockerfileDefinition` 以保持 Go 值传递语义。
 *
 * @param {DockerfileDefinition} dockerfile 原始 Dockerfile 定义。
 * @returns {DockerfileDefinition} 实际用于构建与计算缓存哈希的 Dockerfile 定义。
 */
function effectiveIsolatedDockerfile(dockerfile) {
  if (process.env.AGENTFLOW_SKIP_CODEBUDDY_INSTALL === "1" && isBuiltInIsolatedDockerfile(dockerfile)) {
    return new DockerfileDefinition({
      ...dockerfile,
      Content: IsolatedDockerfile.replace("ARG CODEBUDDY_PACKAGE=@tencent-ai/codebuddy-code", "ARG CODEBUDDY_PACKAGE="),
    });
  }
  return dockerfile;
}

module.exports = {
  dockerSandbox,
  removeDockerSandbox,
  removeDockerWorkspaceContainers,
  removeDockerContainer,
  dockerAvailable,
  DockerReady,
  dockerWorkspaceExecArgv,
  dockerMCPCallLaunch,
  isDockerCLIMissing,
  dropShellLoginFlag,
  IsCwdMountFailure,
  IsSandboxInterrupt,
  isMissingDockerExec,
  looksLikeDockerExecGone,
  annotateDockerExecError,
  dockerInterruptExcerpt,
  isDockerCwdUnsafe,
  dockerWorkspaceMounts,
  inspectDockerWorkspaceMounts,
  dockerBindMatchesWorkspace,
  dockerSandboxesUnder,
  collectDockerSandboxMounts,
  dockerObjectGone,
  parseDockerSandboxMounts,
  createDocker,
  dockerSandboxPrefix,
  dockerCachedImagePrefix,
  dockerTempImagePrefix,
  dockerContainerName,
  tempDockerImageName,
  ephemeralDockerImage,
  dropEphemeralDockerImage,
  cachedDockerImageName,
  dockerImageCacheKey,
  dockerImageExists,
  DockerImageCached,
  reclaimCachedDockerImages,
  listCachedDockerImages,
  cachedDockerImagesInUse,
  parseCachedDockerImageNames,
  normalizeCachedDockerImageName,
  staleCachedDockerImages,
  waitDockerWorkspaceReady,
  dockerBuildArgs,
  prepareDockerfileBuildContext,
  ensureDockerImage,
  dockerBuildWatch,
  isolatedRuntimeImage,
  IsolatedDockerfile,
  isBuiltInIsolatedDockerfile,
  effectiveIsolatedDockerfile,
};
