// git.js —— 对应 Go 文件：internal/gitwork/git.go
//
// 文件作用与职责边界：
// 提供受控执行 Git 命令的核心入口（`Run`、`Watch`、`C`、`RevParse`），
// 自动装配按主机隔离的 HTTPS 凭据助手或 SSH 临时环境、隔离宿主机 Git 全局/系统配置、
// 防止向上穿透发现平台自身 `.git` 目录，并对所有输出与错误执行令牌脱敏。
//
// Go 与 JS 语法差异说明：
// - Go 的 `defer cleanup()` / `defer closeHome()` 译为嵌套 `try ... finally`；
// - Go 的 `(string, error)` 译为成功返回脱敏输出字符串、失败 `throw Error`（保留输出文本在错误消息中）；
// - Go 的 `(string, bool)`（`RevParse`）译为 `[sha, ok]` 二元组；
// - `internal/procwatch/procwatch.js` 尚未转写，保留指向未来文件路径的 `require` 并标注。

"use strict";

const { spawnSync } = require("node:child_process");
const path = require("node:path");

const procwatch = require("../procwatch/procwatch.js"); // 待翻译
const {
  TokenFrom,
  Env,
  CommandDir,
  WithEnvValue,
  Redact,
  gitHTTPUserEnv,
  gitHTTPPassEnv,
} = require("./auth.js");
const {
  httpCredentialForCommand,
  scopedHTTPAuthArgs,
  privateHTTPHome,
  redactContextGitSecrets,
  gitHTTPHostEnv,
  gitHTTPURLHostEnv,
} = require("./http_credentials.js");
const { sshCommandEnvironment } = require("./ssh.js");

const CloneStallEnv = "AGENTFLOW_GIT_CLONE_STALL_TIMEOUT";
const CloneTimeoutEnv = "AGENTFLOW_GIT_CLONE_TIMEOUT";

/**
 * 使用上下文绑定的主机作用域 HTTPS 凭据助手或 SSH 密钥执行 Git 命令，并对输出与错误执行脱敏。
 * 使用场景：平台控制面与 Runner 执行各类短耗时 Git 操作（fetch、push、branch、merge 等）。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号与凭据载体（`context.Context`）。
 * @param {string} workspace 工作区目录路径。
 * @param {...string} args 传递给 `git` 的参数列表。
 * @returns {string} 去首尾空白并脱敏后的合并输出文本。
 */
function Run(ctx, workspace, ...args) {
  const token = TokenFrom(ctx);
  const [sshEnv, cleanup] = sshCommandEnvironment(ctx, args);
  try {
    const [home, closeHome] = privateHTTPHome(ctx);
    try {
      const spec = command(ctx, workspace, sshEnv, args);
      if (home !== "") {
        spec.env = WithEnvValue(spec.env, "HOME", home);
      }
      const envObj = {};
      for (const kv of spec.env) {
        const idx = kv.indexOf("=");
        if (idx >= 0) {
          envObj[kv.slice(0, idx)] = kv.slice(idx + 1);
        }
      }
      const res = spawnSync(spec.binary, spec.args, { cwd: spec.dir, env: envObj });
      const rawOut = Buffer.concat([res.stdout ?? Buffer.alloc(0), res.stderr ?? Buffer.alloc(0)]).toString("utf8");
      const text = redactContextGitSecrets(ctx, Redact(rawOut.trim(), token));
      if (res.error || res.status !== 0) {
        const err = res.error ?? new Error(`exit status ${res.status}`);
        if (text !== "") {
          const wrapped = new Error(`${err.message}: ${text}`, { cause: err });
          wrapped.output = text;
          throw wrapped;
        }
        throw err;
      }
      return text;
    } finally {
      closeHome();
    }
  } finally {
    cleanup();
  }
}

/**
 * 通过 `procwatch` 运行耗时较长的 Git 命令（如 clone）：流式转发输出、检测无输出卡死并仅在错误中携带尾部输出。
 * 使用场景：克隆大型仓库或需要卡死保护与实时进度的 Git 传输操作。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号与凭据载体。
 * @param {string} workspace 工作区目录路径。
 * @param {Object} opts `procwatch.Options` 监控选项。
 * @param {...string} args 传递给 `git` 的参数列表。
 * @returns {string} 脱敏后的命令输出文本。
 */
function Watch(ctx, workspace, opts, ...args) {
  const token = TokenFrom(ctx);
  const [sshEnv, cleanup] = sshCommandEnvironment(ctx, args);
  try {
    const [home, closeHome] = privateHTTPHome(ctx);
    try {
      const watchOpts = {
        ...(opts ?? {}),
        Redact: (line) => redactContextGitSecrets(ctx, Redact(line, token)),
      };
      try {
        return procwatch.Run(
          ctx,
          (runCtx) => {
            const spec = command(runCtx, workspace, sshEnv, args);
            if (home !== "") {
              spec.env = WithEnvValue(spec.env, "HOME", home);
            }
            return spec;
          },
          watchOpts
        );
      } catch (err) {
        const text = err?.output ?? "";
        if (text !== "") {
          throw new Error(`${err.message}: ${text}`, { cause: err });
        }
        throw err;
      }
    } finally {
      closeHome();
    }
  } finally {
    cleanup();
  }
}

/**
 * 组装隔离的 Git 命令规格对象（含受限认证参数、禁用全局/系统配置、`GIT_CEILING_DIRECTORIES` 边界隔离）。
 * 使用场景：`Run` 与 `Watch` 内部构建子进程启动参数。
 *
 * @param {AbortSignal | null} ctx 上下文对象。
 * @param {string} workspace 工作区目录路径。
 * @param {Object.<string, string>} sshEnv SSH 隔离环境变量映射（非空表示走 SSH 模式）。
 * @param {string[]} args 原始 Git 参数数组。
 * @returns {{ binary: string, args: string[], dir: string, env: string[], ctx: AbortSignal | null }} 子进程命令规格。
 */
function command(ctx, workspace, sshEnv, args) {
  const dir = CommandDir(workspace);
  const [credential, host, urlHost] = httpCredentialForCommand(ctx, args);
  const authArgs = scopedHTTPAuthArgs(credential);
  const devNull = process.platform === "win32" ? "NUL" : "/dev/null";
  let env = WithEnvValue(Env(""), "PWD", dir);
  const sshEntries = Object.entries(sshEnv ?? {});
  if (sshEntries.length === 0) {
    env = WithEnvValue(env, "GIT_CONFIG_GLOBAL", devNull);
    env = WithEnvValue(env, "GIT_CONFIG_NOSYSTEM", "1");
    env = WithEnvValue(env, "GIT_CONFIG_PARAMETERS", "");
    env = WithEnvValue(env, gitHTTPHostEnv, host);
    env = WithEnvValue(env, gitHTTPURLHostEnv, urlHost);
    env = WithEnvValue(env, gitHTTPUserEnv, credential.Username);
    env = WithEnvValue(env, gitHTTPPassEnv, credential.Token);
  }
  if (sshEntries.length > 0) {
    // 禁止 URL 重写将受管 SSH 操作切换到其他传输协议；SSH 仅连接已固定信任的目标主机。
    env = WithEnvValue(env, "GIT_ALLOW_PROTOCOL", "ssh");
    env = WithEnvValue(env, "GIT_CONFIG_GLOBAL", devNull);
    env = WithEnvValue(env, "GIT_CONFIG_NOSYSTEM", "1");
    env = WithEnvValue(env, "GIT_CONFIG_PARAMETERS", "");
    for (const [k, v] of sshEntries) {
      env = WithEnvValue(env, k, v);
    }
  }
  // 防止无检出目录的运行向上穿透发现平台自身的 `.git` 仓库。
  const absolute = path.resolve(dir);
  if (absolute !== "") {
    env = WithEnvValue(env, "GIT_CEILING_DIRECTORIES", path.dirname(absolute));
  }
  return {
    binary: "git",
    args: [...authArgs, ...args],
    dir,
    env,
    ctx,
  };
}

/**
 * 以 `git -C workspace args...` 形式执行受控 Git 命令。
 * 使用场景：在明确工作区目录下运行任意 Git 子命令的便捷入口。
 *
 * @param {AbortSignal | null} ctx 上下文对象。
 * @param {string} workspace 工作区目录路径。
 * @param {...string} args Git 子命令及参数。
 * @returns {string} 脱敏后的命令输出文本。
 */
function C(ctx, workspace, ...args) {
  return Run(ctx, workspace, "-C", workspace, ...args);
}

/**
 * 将 Git 引用（分支、标签、HEAD 等）解析为对应的完整提交 SHA。
 * 使用场景：判断引用是否存在并获取精确提交哈希。
 *
 * @param {AbortSignal | null} ctx 上下文对象。
 * @param {string} workspace 工作区目录路径。
 * @param {string} ref 待解析的 Git 引用名。
 * @returns {[string, boolean]} 二元组 `[sha, ok]`；解析失败时返回 `["", false]`。
 */
function RevParse(ctx, workspace, ref) {
  try {
    const out = C(ctx, workspace, "rev-parse", "--verify", ref + "^{commit}");
    return [out.trim(), true];
  } catch {
    return ["", false];
  }
}

module.exports = {
  CloneStallEnv,
  CloneTimeoutEnv,
  Run,
  Watch,
  C,
  RevParse,
};
