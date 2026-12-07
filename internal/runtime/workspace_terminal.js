// workspace_terminal.js —— 对应 Go 文件：internal/runtime/workspace_terminal.go
//
// 文件作用与职责边界：
// 管理工作区宿主机或沙箱内的临时交互式 PTY 终端会话池（`TerminalPool`），支持打开终端、
// 轮询读取输出、写入输入、调整窗口大小、超时自动回收以及按作用域批量关闭终端，
// 并支持绑定调用方专属的 Git HTTPS/SSH 凭证。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(TerminalResult, error)` 译为成功返回 `TerminalResult`、失败 `throw Error`；
// - Go 的 `sync.Mutex` 在单线程 JS 中略去；`sync.Once` 译为实例布尔标记 `stopped`；
// - Go 的 `goroutine` / `channel` / `select`（后台 PTY 读循环、进程退出等待、写入 2 秒超时）译为 `Promise` / `async`；
// - Go 的 `time.Duration` 译为毫秒数，`time.Time` 译为 `Date`；
// - 第三方/底层 Go 包 `github.com/creack/pty`、`golang.org/x/sys/unix`、`syscall` 按约定直接 `require`。

"use strict";

const crypto = require("node:crypto"); // 对应 Go 标准库 crypto/rand 与 encoding/hex
const fs = require("node:fs"); // 对应 Go 标准库 os
const os = require("node:os"); // 对应 Go 标准库 os.MkdirTemp
const path = require("node:path"); // 对应 Go 标准库 path/filepath
const exec = require("os/exec"); // 对应 Go 标准库 os/exec
const syscall = require("syscall"); // 对应 Go 标准库 syscall
const pty = require("github.com/creack/pty"); // 对应 Go 第三方包 github.com/creack/pty
const unix = require("golang.org/x/sys/unix"); // 对应 Go 扩展包 golang.org/x/sys/unix

const { BindTerminalGitSSH } = require("./git_ssh.js"); // 对应 Go 同包函数，git_ssh.js 待翻译
const {
  terminalBaseEnvironment,
  terminalShellLaunch,
  sandboxTerminalCommandWithBinding,
  sandboxTerminalCleanup,
  removeTerminalHome,
} = require("./workspace_terminal_sandbox.js"); // 对应 Go 同包函数与常量

/**
 * 管理当前机器上全部临时工作区 PTY 终端会话的会话池。
 * 浏览器超过 15 秒未轮询时自动超时关闭对应终端。
 */
class TerminalPool {
  /**
   * 创建终端会话池实例，按 Go 零值初始化字段。
   *
   * @param {Partial<TerminalPool>} [init={}] 可选初始字段值。
   * @returns {TerminalPool} 新的 `TerminalPool` 实例。
   */
  constructor(init = {}) {
    this.sessions = init.sessions ?? {};
  }

  /**
   * 旧版仅限本地工作区的终端入口；生产环境应改用 `HandleSandbox` 以复用沙箱隔离驱动。
   *
   * @param {string} root 工作区根目录路径。
   * @param {string} scope 终端所属作用域标识。
   * @param {Object} req 终端操作请求（`domain.WorkspaceTerminalRequest`）。
   * @param {(() => void) | null} release 终端关闭时调用的资源释放回调。
   * @returns {Promise<TerminalResult>} 操作结果；工作区不可用或操作失败时抛出 `Error`。
   */
  async Handle(root, scope, req, release) {
    return this.handle(scope, req, release, () => {
      let info;
      try {
        info = fs.statSync(root);
      } catch (_) {
        throw new Error("工作区不可用");
      }
      if (!info.isDirectory()) {
        throw new Error("工作区不可用");
      }
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "agentflow-terminal-home-"));
      const cmd = exec.Command("/bin/sh", "-c", terminalShellLaunch);
      cmd.Dir = root;
      cmd.Env = terminalBaseEnvironment(home);
      return [cmd, home];
    });
  }

  /**
   * 通过与 SOP 沙箱相同的隔离驱动和环境覆盖层打开或操作交互式 PTY 终端。
   * `ctx` 仅覆盖打开与驱动准备阶段；打开成功后由会话池的超时/关闭机制接管生命周期与 `release` 回调。
   * 打开失败时不会调用 `release`，仍由调用方负责清理；非 `"open"` 操作忽略 `release`。
   *
   * @param {AbortSignal | null} ctx 打开阶段取消上下文信号。
   * @param {Object | null} sandbox 目标沙箱实例（`Sandbox`）。
   * @param {string} scope 终端所属作用域标识。
   * @param {Object} req 终端操作请求（`domain.WorkspaceTerminalRequest`）。
   * @param {(() => void) | null} release 终端关闭时调用的资源释放回调。
   * @returns {Promise<TerminalResult>} 操作结果；失败时抛出 `Error`。
   */
  async HandleSandbox(ctx, sandbox, scope, req, release) {
    return this.HandleSandboxWithGit(ctx, sandbox, scope, req, release, new TerminalGitCredentials());
  }

  /**
   * 打开或操作沙箱终端，并在终端生命周期内绑定调用方专属的 Git HTTPS/SSH 凭证。
   *
   * @param {AbortSignal | null} ctx 打开阶段取消上下文信号。
   * @param {Object | null} sandbox 目标沙箱实例（`Sandbox`）。
   * @param {string} scope 终端所属作用域标识。
   * @param {Object} req 终端操作请求（`domain.WorkspaceTerminalRequest`）。
   * @param {(() => void) | null} release 终端关闭时调用的资源释放回调。
   * @param {TerminalGitCredentials} credentials 终端调用方的 Git 凭证集合。
   * @returns {Promise<TerminalResult>} 操作结果；失败时抛出 `Error`。
   */
  async HandleSandboxWithGit(ctx, sandbox, scope, req, release, credentials) {
    if (req.Operation !== "open") {
      return this.handle(scope, req, null, null);
    }
    terminalTTL(req);
    let stopSSH = () => {};
    let bind = null;
    if (credentials && credentials.SSHKeys && Object.keys(credentials.SSHKeys).length > 0 && sandbox !== null && sandbox !== undefined) {
      bind = (command) => {
        const stop = BindTerminalGitSSH(ctx, sandbox, command, credentials.SSHKeys);
        stopSSH = stop;
      };
    }
    let cmd;
    let home;
    try {
      [cmd, home] = sandboxTerminalCommandWithBinding(ctx, sandbox, credentials ? credentials.HTTPS : null, bind);
    } catch (err) {
      stopSSH();
      throw err;
    }
    const ownedRelease = () => {
      stopSSH();
      sandboxTerminalCleanup(sandbox, home);
      if (release !== null && release !== undefined) {
        release();
      }
    };
    try {
      return await this.handle(scope, req, ownedRelease, () => [cmd, home]);
    } catch (err) {
      stopSSH();
      sandboxTerminalCleanup(sandbox, home);
      try {
        removeTerminalHome(home);
      } catch (_) {
        // 忽略打开失败后的临时家目录清理错误
      }
      throw err;
    }
  }

  /**
   * 执行终端会话池的核心分发逻辑，处理 `open`、`read`、`input`、`resize`、`close` 五类操作。
   *
   * @param {string} scope 终端所属作用域标识。
   * @param {Object} req 终端操作请求（`domain.WorkspaceTerminalRequest`）。
   * @param {(() => void) | null} release 会话结束时的清理回调。
   * @param {(() => [Object, string]) | null} openCommand 打开终端时用于构造命令与临时家目录的工厂函数。
   * @returns {Promise<TerminalResult>} 操作结果；超限、超时、无权或系统调用失败时抛出 `Error`。
   */
  async handle(scope, req, release, openCommand) {
    const ttl = terminalTTL(req);
    if (!this.sessions) {
      this.sessions = {};
    }
    if (req.Operation === "open") {
      let count = 0;
      for (const s of Object.values(this.sessions)) {
        if (s.scope === scope) {
          count++;
        }
      }
      if (count >= 2 || Object.keys(this.sessions).length >= 64) {
        throw new Error("终端数量已达上限，请先关闭已有终端");
      }
      const [cmd, home] = openCommand();
      let random;
      try {
        random = crypto.randomBytes(24);
      } catch (err) {
        try {
          removeTerminalHome(home);
        } catch (_) {
          // 忽略清理错误
        }
        throw err;
      }
      let file;
      try {
        file = pty.StartWithSize(cmd, terminalSize(req));
      } catch (err) {
        try {
          removeTerminalHome(home);
        } catch (_) {
          // 忽略清理错误
        }
        throw err;
      }
      const id = random.toString("hex");
      let resolveDone;
      const donePromise = new Promise((resolve) => {
        resolveDone = resolve;
      });
      const s = new workspaceTerminal({
        scope,
        file,
        cmd,
        home,
        done: donePromise,
        release,
      });
      this.sessions[id] = s;
      s.timer = setTimeout(() => {
        this.close(id);
      }, ttl);
      // 后台持续读取 PTY 输出并缓冲，单次缓冲上限 256 KiB（对应 Go goroutine）
      (async () => {
        try {
          const buf = Buffer.alloc(8192);
          for (;;) {
            let n = 0;
            let readErr = null;
            try {
              n = await file.Read(buf);
            } catch (err) {
              readErr = err;
            }
            if (n > 0) {
              if (s.output.length + n > 256 * 1024) {
                s.output = Buffer.from("\r\n[输出过多，较早内容已省略]\r\n", "utf8");
              }
              s.output = Buffer.concat([s.output, buf.subarray(0, n)]);
            }
            if (readErr !== null) {
              break;
            }
          }
        } finally {
          s.doneClosed = true;
          resolveDone();
        }
      })();
      // 后台等待子进程退出后标记状态并触发清理（对应 Go goroutine）
      (async () => {
        try {
          await cmd.Wait();
        } catch (_) {
          // 忽略子进程非零退出码
        }
        s.exited = true;
        s.stop();
      })();
      return new TerminalResult({ ID: id });
    }
    const s = this.sessions[req.ID];
    if (!s || s.scope !== scope) {
      throw new Error("终端已关闭或无权访问");
    }
    clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      this.close(req.ID);
    }, ttl);
    switch (req.Operation) {
      case "read": {
        const result = new TerminalResult({
          ID: req.ID,
          Data: Buffer.from(s.output),
          Exited: s.exited,
        });
        s.output = Buffer.alloc(0);
        if (result.Exited) {
          if (s.doneClosed) {
            delete this.sessions[req.ID];
            clearTimeout(s.timer);
          } else {
            result.Exited = false;
          }
        }
        return result;
      }
      case "input": {
        if (Buffer.byteLength(req.Data || "", "utf8") > 32768) {
          throw new Error("终端输入过长");
        }
        // 对应 Go 的 select { case err := <-written: ... case <-time.After(2 * time.Second): ... }
        const writeTask = Promise.resolve()
          .then(() => s.file.Write(Buffer.from(req.Data || "", "utf8")))
          .then(() => ({ timedOut: false, err: null }))
          .catch((err) => ({ timedOut: false, err }));
        let timeoutId;
        const timeoutTask = new Promise((resolve) => {
          timeoutId = setTimeout(() => resolve({ timedOut: true, err: null }), 2000);
        });
        const outcome = await Promise.race([writeTask, timeoutTask]);
        clearTimeout(timeoutId);
        if (outcome.timedOut) {
          s.stop();
          throw new Error("终端输入超时，连接已关闭");
        }
        if (outcome.err !== null) {
          throw outcome.err;
        }
        break;
      }
      case "resize":
        pty.Setsize(s.file, terminalSize(req));
        break;
      case "close":
        delete this.sessions[req.ID];
        clearTimeout(s.timer);
        s.stop();
        break;
      default:
        throw new Error("未知终端操作");
    }
    return new TerminalResult({ ID: req.ID });
  }

  /**
   * 按会话标识关闭并移除单个终端会话（供超时定时器回调调用）。
   *
   * @param {string} id 终端会话标识。
   * @returns {void} 无返回值。
   */
  close(id) {
    const s = this.sessions[id];
    if (s) {
      delete this.sessions[id];
      s.stop();
    }
  }

  /**
   * 关闭并移除指定作用域下的全部终端会话。
   *
   * @param {string} scope 终端所属作用域标识。
   * @returns {void} 无返回值。
   */
  CloseScope(scope) {
    for (const [id, s] of Object.entries(this.sessions || {})) {
      if (s.scope === scope) {
        delete this.sessions[id];
        clearTimeout(s.timer);
        s.stop();
      }
    }
  }

  /**
   * 判断当前会话池中是否存在任意活跃终端会话。
   *
   * @returns {boolean} 存在活跃终端时返回 `true`，否则返回 `false`。
   */
  Active() {
    return Object.keys(this.sessions || {}).length !== 0;
  }

  /**
   * 判断指定作用域下是否存在活跃终端会话。
   *
   * @param {string} scope 终端所属作用域标识。
   * @returns {boolean} 存在匹配作用域的终端时返回 `true`，否则返回 `false`。
   */
  HasScope(scope) {
    for (const s of Object.values(this.sessions || {})) {
      if (s.scope === scope) {
        return true;
      }
    }
    return false;
  }

  /**
   * 判断指定运行标识（`runID:` 前缀）下是否存在任意活跃终端会话，
   * 用于在快照或工作区回收前保护协作组终端。
   *
   * @param {string} runID 运行实例标识。
   * @returns {boolean} 存在该运行下活跃终端时返回 `true`，否则返回 `false`。
   */
  HasRunScope(runID) {
    for (const s of Object.values(this.sessions || {})) {
      if (s.scope.startsWith(runID + ":")) {
        return true;
      }
    }
    return false;
  }
}

/**
 * 单个活跃 PTY 终端会话的运行时状态对象。
 */
class workspaceTerminal {
  /**
   * 创建单个终端会话状态对象，按 Go 零值初始化字段。
   *
   * @param {Partial<workspaceTerminal>} [init={}] 可选初始字段值。
   * @returns {workspaceTerminal} 新的 `workspaceTerminal` 实例。
   */
  constructor(init = {}) {
    this.scope = init.scope ?? "";
    this.file = init.file ?? null;
    this.cmd = init.cmd ?? null;
    this.home = init.home ?? "";
    this.output = init.output ?? Buffer.alloc(0);
    this.exited = init.exited ?? false;
    this.timer = init.timer ?? null;
    this.done = init.done ?? null;
    this.doneClosed = init.doneClosed ?? false;
    this.release = init.release ?? null;
    this.stopped = init.stopped ?? false;
  }

  /**
   * 幂等停止当前终端进程组：先发送 `SIGHUP` 并关闭 PTY，短暂等待后对前台与会话进程组发送 `SIGKILL`，
   * 随后触发外部 `release` 回调并清理终端临时家目录。
   *
   * @returns {void} 无返回值。
   */
  stop() {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    let fg = 0;
    try {
      fg = unix.IoctlGetInt(this.file.Fd(), unix.TIOCGPGRP);
    } catch (_) {
      fg = 0;
    }
    // 关闭控制终端 PTY 也会挂断前台进程组。
    try {
      syscall.Kill(-this.cmd.Process.Pid, syscall.SIGHUP);
    } catch (_) {
      // 忽略进程已退出时的信号错误
    }
    try {
      this.file.Close();
    } catch (_) {
      // 忽略关闭错误
    }
    setTimeout(() => {
      if (fg > 0) {
        try {
          syscall.Kill(-fg, syscall.SIGKILL);
        } catch (_) {
          // 忽略已退出进程组错误
        }
      }
      try {
        syscall.Kill(-this.cmd.Process.Pid, syscall.SIGKILL);
      } catch (_) {
        // 忽略已退出进程组错误
      }
      if (this.release !== null && this.release !== undefined) {
        this.release();
      }
      try {
        removeTerminalHome(this.home);
      } catch (_) {
        // 忽略临时家目录清理错误
      }
    }, 100);
  }
}

/**
 * 终端单次操作返回给调用方的结果对象。
 */
class TerminalResult {
  /**
   * 创建终端操作结果对象，按 Go 零值初始化字段。
   *
   * @param {Partial<TerminalResult>} [init={}] 可选初始字段值。
   * @returns {TerminalResult} 新的 `TerminalResult` 实例。
   */
  constructor(init = {}) {
    this.ID = init.ID ?? "";
    this.Data = init.Data ?? Buffer.alloc(0);
    this.Exited = init.Exited ?? false;
  }
}

/**
 * 终端调用方专属的 Git 凭证集合，仅包含 HTTPS 凭证映射与 SSH 私钥映射。
 */
class TerminalGitCredentials {
  /**
   * 创建终端 Git 凭证对象，按 Go 零值初始化字段。
   *
   * @param {Partial<TerminalGitCredentials>} [init={}] 可选初始字段值。
   * @returns {TerminalGitCredentials} 新的 `TerminalGitCredentials` 实例。
   */
  constructor(init = {}) {
    this.HTTPS = init.HTTPS ?? {};
    this.SSHKeys = init.SSHKeys ?? {};
  }
}

/**
 * 计算本次终端请求允许的空闲超时毫秒数（默认 15 秒，受编辑会话 `ExpiresAt` 上限约束）。
 *
 * @param {Object} req 终端操作请求（`domain.WorkspaceTerminalRequest`）。
 * @returns {number} 有效空闲超时时间（毫秒）；若编辑会话已过期则抛出 `Error`。
 */
function terminalTTL(req) {
  let ttl = 15 * 1000;
  if (req.ExpiresAt !== null && req.ExpiresAt !== undefined) {
    const expiresMs = req.ExpiresAt instanceof Date ? req.ExpiresAt.getTime() : new Date(req.ExpiresAt).getTime();
    if (!Number.isNaN(expiresMs) && expiresMs !== 0) {
      const left = expiresMs - Date.now() - 1000;
      if (left <= 0) {
        throw new Error("工作区编辑会话已过期，请重新打开终端");
      }
      if (left < ttl) {
        ttl = left;
      }
    }
  }
  return ttl;
}

/**
 * 校验并规范化终端窗口尺寸（列数 20–500 默认 100，行数 5–200 默认 30）。
 *
 * @param {Object} req 终端操作请求（`domain.WorkspaceTerminalRequest`）。
 * @returns {{ Cols: number, Rows: number }} 规范化后的 PTY 窗口尺寸对象。
 */
function terminalSize(req) {
  let cols = req.Cols;
  let rows = req.Rows;
  if (cols < 20 || cols > 500) {
    cols = 100;
  }
  if (rows < 5 || rows > 200) {
    rows = 30;
  }
  return { Cols: cols, Rows: rows };
}

module.exports = {
  TerminalPool,
  workspaceTerminal,
  TerminalResult,
  TerminalGitCredentials,
  terminalTTL,
  terminalSize,
};
