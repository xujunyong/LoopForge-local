// provider.js —— 对应 Go 文件：internal/notification/provider.go
//
// 文件作用与职责边界：
// 定义企业微信机器人通知通道接口（`Provider`）、错误类型（`ProviderError`）与基于官方 CLI 的实现（`CLIProvider`）：
// 负责平台侧签名换取短期访问令牌、在隔离环境变量下调用 `wecom-cli` 拉取可发送会话列表与发送 Markdown 通知，
// 并在令牌失效（853004）时自动重试一次。
//
// Go 与 JS 语法差异说明：
// - Go 的 `Provider` 接口以 JSDoc `@typedef` 保留；
// - Go 的 `ProviderError` 继承 `Error`，同时保留 `Error()` 方法与 `Code`/`Message` 字段；
// - Go 的 `boundedBuffer` 嵌入 `bytes.Buffer` 译为内部持有 `Buffer[]` 并在写入时做 2MB 上限检查；
// - Go 的 `(值, error)` 译为成功返回值、失败 `throw Error`。

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { BotChat } = require("../domain/notification.js");

/**
 * 通知通道抽象接口（对应 Go `Provider` 接口）。
 *
 * @typedef {Object} Provider
 * @property {function(AbortSignal, string, string): BotChat[]} Sessions 拉取可用会话列表。
 * @property {function(AbortSignal, string, string, string, string): void} Send 发送通知消息。
 */

/**
 * 企业微信通知通道业务错误（对应 Go `ProviderError` 结构体）。
 */
class ProviderError extends Error {
  /**
   * 创建企业微信错误对象，按 Go 零值初始化字段。
   *
   * @param {Partial<ProviderError>} [init={}] 可选初始字段值。
   * @returns {ProviderError} 新的 `ProviderError` 实例。
   */
  constructor(init = {}) {
    const code = init.Code ?? 0;
    const message = init.Message ?? "";
    super(`企业微信错误 ${code}：${message}`);
    this.name = "ProviderError";
    this.Code = code;
    this.Message = message;
  }

  /**
   * 返回格式化后的错误描述文本（对应 Go `Error()` 方法）。
   *
   * @returns {string} 错误描述字符串。
   */
  Error() {
    return `企业微信错误 ${this.Code}：${this.Message}`;
  }
}

/**
 * 根据企业微信错误码构造带有中文提示的 `ProviderError`。
 *
 * @param {number} code 企业微信错误码。
 * @returns {ProviderError} 对应的 `ProviderError` 实例。
 */
function failure(code) {
  let message = "请求失败，请检查机器人授权或稍后重试";
  switch (code) {
    case 850003:
      message = "消息使用权限已过期，请机器人创建者重新授权";
      break;
    case 853004:
      message = "机器人凭据或访问令牌失效，请重新验证";
      break;
  }
  return new ProviderError({ Code: code, Message: message });
}

/**
 * 基于官方 `wecom-cli` 的企业微信通知通道实现（对应 Go `CLIProvider` 结构体）。
 * 仅在平台侧实现签名换取短期令牌以支持无 TTY 的凭据配置，服务发现与消息编码由官方 CLI 完成。
 */
class CLIProvider {
  /**
   * 创建 `CLIProvider` 实例，按 Go 零值初始化字段。
   *
   * @param {Partial<CLIProvider>} [init={}] 可选初始字段值。
   * @returns {CLIProvider} 新的 `CLIProvider` 实例。
   */
  constructor(init = {}) {
    this.HTTP = init.HTTP ?? null;
    this.Binary = init.Binary ?? "";
    this.authURL = init.authURL ?? "";
  }

  /**
   * 向企业微信鉴权接口发起签名请求，换取短期 CLI 访问令牌。
   *
   * @param {AbortSignal} ctx 请求取消信号。
   * @param {string} botID 企业微信机器人 ID。
   * @param {string} secret 机器人密钥。
   * @returns {string} 鉴权返回的访问令牌。
   */
  token(ctx, botID, secret) {
    const random = crypto.randomBytes(12);
    const nonce = "cli_" + random.toString("hex");
    const timestamp = Math.floor(Date.now() / 1000);
    const digest = crypto
      .createHash("sha256")
      .update(secret + botID + String(timestamp) + nonce)
      .digest("hex");
    const body = JSON.stringify({
      bot_id: botID,
      time: timestamp,
      nonce,
      signature: digest,
      bind_source: 1,
    });
    let rsp;
    try {
      rsp = this.HTTP.Do({
        ctx,
        method: "POST",
        url: this.authURL,
        headers: { "Content-Type": "application/json" },
        body,
      });
    } catch (_err) {
      throw new Error("企业微信鉴权网络请求失败");
    }
    try {
      if (rsp.StatusCode !== 200) {
        throw new Error("企业微信鉴权服务暂不可用");
      }
      let result;
      try {
        const raw = typeof rsp.Body === "string" ? rsp.Body : String(rsp.Body ?? "");
        result = JSON.parse(raw.slice(0, 1 << 20));
      } catch (_err) {
        throw new Error("企业微信鉴权响应格式异常");
      }
      if ((result.errcode ?? 0) !== 0) {
        throw failure(result.errcode);
      }
      if (!result.token) {
        throw new Error("企业微信鉴权未返回令牌");
      }
      return result.token;
    } finally {
      if (rsp && rsp.Body && typeof rsp.Body.Close === "function") {
        rsp.Body.Close();
      }
    }
  }

  /**
   * 在临时配置目录与白名单环境变量中调用 `wecom-cli`，令牌失效时自动重试一次。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} botID 机器人 ID。
   * @param {string} secret 机器人密钥。
   * @param {...string} args 传递给 `wecom-cli` 的命令行参数。
   * @returns {Buffer} CLI 标准输出的原始 JSON 字节。
   */
  call(ctx, botID, secret, ...args) {
    let dir;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentflow-wecom-"));
    } catch (_err) {
      throw new Error("通知临时目录不可用");
    }
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = this.token(ctx, botID, secret);
        const envObj = {};
        for (const entry of wecomCLIEnv(token, dir)) {
          const idx = entry.indexOf("=");
          if (idx > 0) {
            envObj[entry.slice(0, idx)] = entry.slice(idx + 1);
          }
        }
        const res = spawnSync(this.Binary, args, {
          env: envObj,
          timeout: 50 * 1000,
          maxBuffer: 2 << 20,
          stdio: ["ignore", "pipe", "ignore"],
        });
        if ((ctx && ctx.aborted) || (res.error && res.error.code === "ETIMEDOUT")) {
          throw new Error("企业微信通知请求超时");
        }
        if (res.error && res.error.code === "ENOENT") {
          throw new Error("通知服务未安装 wecom-cli，请联系管理员");
        }
        const out = new boundedBuffer();
        if (res.stdout && res.stdout.length > 0) {
          out.Write(res.stdout);
        }
        const code = wecomResultCode(out.Bytes());
        if (code === 853004 && attempt === 0) {
          continue;
        }
        if (code !== 0) {
          throw failure(code);
        }
        if (res.error || res.status !== 0) {
          throw new Error("企业微信 CLI 调用失败");
        }
        return Buffer.from(out.Bytes());
      }
      throw failure(853004);
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_err) {
        // 清理临时目录失败忽略
      }
    }
  }

  /**
   * 拉取企业微信机器人当前可用的单聊与群聊会话列表。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} botID 机器人 ID。
   * @param {string} secret 机器人密钥。
   * @returns {BotChat[]} 过滤后的有效会话列表。
   */
  Sessions(ctx, botID, secret) {
    const raw = this.call(ctx, botID, secret, "message", "aibot", "sessions", "list");
    let rsp;
    try {
      rsp = JSON.parse(raw.toString("utf8"));
    } catch (_err) {
      throw new Error("企业微信会话列表格式异常");
    }
    const chats = [];
    for (const s of rsp.sessions ?? []) {
      if (s.chat_id && (s.chat_type === "single" || s.chat_type === "group")) {
        chats.push(
          new BotChat({
            ID: s.chat_id,
            Name: s.chat_name ?? "",
            Type: s.chat_type,
            LastMessageTime: s.last_msg_time ?? "",
          })
        );
      }
    }
    return chats;
  }

  /**
   * 通过 `wecom-cli` 向目标会话发送 Markdown 格式通知消息。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} botID 机器人 ID。
   * @param {string} secret 机器人密钥。
   * @param {string} target 目标会话 ID（`chat_id`）。
   * @param {string} content Markdown 通知正文（1 至 20480 字节）。
   * @returns {void} 无返回值；失败时抛出错误。
   */
  Send(ctx, botID, secret, target, content) {
    const byteLen = Buffer.byteLength(content ?? "", "utf8");
    if (byteLen === 0 || byteLen > 20480) {
      throw new Error("通知正文必须为 1 至 20480 字节");
    }
    const body = JSON.stringify({
      chat_id: target,
      msg_type: "markdown",
      markdown: { content },
    });
    const raw = this.call(ctx, botID, secret, "message", "aibot", "send", "--json", body);
    let result;
    try {
      result = JSON.parse(raw.toString("utf8"));
    } catch (_err) {
      throw new Error("企业微信未确认发送成功");
    }
    if (!result || !result.success) {
      throw new Error("企业微信未确认发送成功");
    }
  }
}

/**
 * 创建默认的 `CLIProvider` 实例（超时 15 秒，禁止重定向，默认命令 `wecom-cli`）。
 *
 * @returns {CLIProvider} 新的 `CLIProvider` 实例。
 */
function NewCLIProvider() {
  return new CLIProvider({
    HTTP: { Timeout: 15 * 1000 },
    Binary: "wecom-cli",
    authURL: "https://qyapi.weixin.qq.com/cgi-bin/aibot/cli/get_cli_config",
  });
}

/**
 * 构造隔离的 `wecom-cli` 环境变量列表：仅继承白名单宿主机变量，并注入本次访问令牌与临时配置目录。
 *
 * @param {string} token 本次调用的访问令牌。
 * @param {string} dir 临时配置目录路径。
 * @returns {string[]} `KEY=VALUE` 格式的环境变量数组。
 */
function wecomCLIEnv(token, dir) {
  const env = [];
  for (const name of [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ]) {
    if (Object.prototype.hasOwnProperty.call(process.env, name)) {
      env.push(name + "=" + process.env[name]);
    }
  }
  env.push("WECOM_CLI_ACCESS_TOKEN=" + token, "WECOM_CLI_CONFIG_DIR=" + dir);
  return env;
}

/**
 * 从 `wecom-cli` 输出 JSON 中提取错误码；嵌套的 `error.code` 优先于顶层 `errcode`。
 *
 * @param {Buffer} raw CLI 标准输出原始字节。
 * @returns {number} 提取出的错误码（0 表示成功）。
 */
function wecomResultCode(raw) {
  let result;
  try {
    result = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch (_err) {
    throw new Error("企业微信 CLI 响应格式异常");
  }
  if (result && result.error != null) {
    return result.error.code ?? 0;
  }
  return (result && result.errcode) ?? 0;
}

/**
 * 带 2MB 容量上限的字节缓冲区（对应 Go `boundedBuffer` 结构体）。
 */
class boundedBuffer {
  /**
   * 创建空的限容缓冲区。
   *
   * @returns {boundedBuffer} 新的 `boundedBuffer` 实例。
   */
  constructor() {
    this._chunks = [];
    this._len = 0;
  }

  /**
   * 追加写入字节块；超出 2MB 上限时抛出错误。
   *
   * @param {Buffer | Uint8Array | string} p 待写入数据。
   * @returns {number} 本次写入的字节数。
   */
  Write(p) {
    const buf = Buffer.isBuffer(p) ? p : Buffer.from(p);
    if (this._len + buf.length > 2 << 20) {
      throw new Error("notification response too large");
    }
    this._chunks.push(buf);
    this._len += buf.length;
    return buf.length;
  }

  /**
   * 返回已写入的全部字节。
   *
   * @returns {Buffer} 合并后的字节缓冲区。
   */
  Bytes() {
    return Buffer.concat(this._chunks, this._len);
  }
}

module.exports = {
  ProviderError,
  CLIProvider,
  NewCLIProvider,
};
