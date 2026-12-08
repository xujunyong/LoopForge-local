// socket.js —— 对应 Go 文件：internal/botinteraction/socket.go
//
// 文件作用与职责边界：
// 实现企业微信官方 AI Bot WebSocket 长连接协议客户端（`socket`、`dial`）：
// 定义协议帧（`Frame`）、入站消息结构（`Incoming`）与业务拒绝错误（`ReplyError`），
// 负责建连订阅鉴权（`aibot_subscribe`）、25 秒周期心跳（`ping`）、请求-回执关联（`request`）及 Markdown 主动发送（`send`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Map`（`streams`）译为原生 `Map`；`sync.Mutex` 在单线程 JS 中直接略去；
// - Go 的 `github.com/gorilla/websocket` 为第三方依赖，按规则直接 `require("github.com/gorilla/websocket")`；
// - Go 的 `randomID` 通过函数内延迟 `require("./service.js")` 规避循环依赖。

"use strict";

const websocket = require("github.com/gorilla/websocket");

/**
 * 企业微信拒绝回复的业务错误（对应 Go `ReplyError` 结构体）。
 */
class ReplyError extends Error {
  /**
   * 创建回复拒绝错误对象，按 Go 零值初始化字段。
   *
   * @param {Partial<ReplyError>} [init={}] 可选初始字段值。
   * @returns {ReplyError} 新的 `ReplyError` 实例。
   */
  constructor(init = {}) {
    super("企业微信拒绝了这次回复，请检查接收会话和 Bot 授权");
    this.name = "ReplyError";
    this.Code = init.Code ?? 0;
  }

  /**
   * 返回固定中文错误文案（对应 Go `Error()` 方法）。
   *
   * @returns {string} 错误描述字符串。
   */
  Error() {
    return "企业微信拒绝了这次回复，请检查接收会话和 Bot 授权";
  }
}

/**
 * 企业微信长连接协议帧（对应 Go `Frame` 结构体）。
 */
class Frame {
  /**
   * 创建协议帧对象，按 Go 零值初始化字段。
   *
   * @param {Partial<Frame>} [init={}] 可选初始字段值。
   * @returns {Frame} 新的 `Frame` 实例。
   */
  constructor(init = {}) {
    this.Cmd = init.Cmd ?? "";
    this.Headers = init.Headers ?? { RequestID: "" };
    this.Body = init.Body ?? null;
    this.Code = init.Code ?? 0;
  }
}

/**
 * 企业微信回调入站消息体（对应 Go `Incoming` 结构体）。
 */
class Incoming {
  /**
   * 创建入站消息对象，按 Go 零值初始化字段。
   *
   * @param {Partial<Incoming>} [init={}] 可选初始字段值。
   * @returns {Incoming} 新的 `Incoming` 实例。
   */
  constructor(init = {}) {
    this.MessageID = init.MessageID ?? "";
    this.BotID = init.BotID ?? "";
    this.ChatID = init.ChatID ?? "";
    this.ChatType = init.ChatType ?? "";
    this.From = init.From ?? { UserID: "" };
    this.Type = init.Type ?? "";
    this.Text = init.Text ?? { Content: "" };
    this.Voice = init.Voice ?? { Content: "" };
    this.Quote = init.Quote ?? { Text: { Content: "" } };
    this.Event = init.Event ?? {
      Type: "",
      Key: "",
      TaskID: "",
      TemplateCardEvent: { Key: "", TaskID: "" },
    };
  }
}

/**
 * 单个企业微信 AI Bot WebSocket 长连接包装器（对应 Go `socket` 结构体）。
 */
class socket {
  /**
   * 创建长连接包装器实例，按 Go 零值初始化字段。
   *
   * @param {Partial<socket>} [init={}] 可选初始字段值。
   * @returns {socket} 新的 `socket` 实例。
   */
  constructor(init = {}) {
    // 对应 Go `sync.Map`，用于并发安全地记录每条交互的流式状态
    this.streams = init.streams ?? new Map();
    this.conn = init.conn ?? null;
    this.pending = init.pending ?? {};
    this.done = init.done ?? false;
    this.cancel = init.cancel ?? null;
  }

  /**
   * 取消内部上下文并关闭底层 WebSocket 连接。
   *
   * @returns {void} 无返回值。
   */
  close() {
    if (typeof this.cancel === "function") {
      this.cancel();
    }
    if (this.conn && typeof this.conn.Close === "function") {
      this.conn.Close();
    }
  }

  /**
   * 发送一条带 `req_id` 的协议请求帧并等待对端回执（10 秒超时）；回执错误码非 0 时抛出 `ReplyError`。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} cmd 指令名称（如 `aibot_subscribe`/`aibot_send_msg`/`ping`）。
   * @param {string} id 请求 ID；为空时自动生成随机 ID。
   * @param {any} body 可选请求体对象。
   * @returns {void} 无返回值；失败或超时时抛出错误。
   */
  request(ctx, cmd, id, body) {
    if (ctx && ctx.aborted) {
      throw ctx.reason ?? new Error("context canceled");
    }
    if (!id) {
      const { randomID } = require("./service.js");
      id = randomID();
    }
    if (Object.prototype.hasOwnProperty.call(this.pending, id)) {
      throw new Error("相同回复仍在等待回执");
    }
    const ack = { resolved: false, code: 0 };
    this.pending[id] = ack;
    try {
      const payload = { cmd, headers: { req_id: id } };
      if (body != null) {
        payload.body = body;
      }
      try {
        if (typeof this.conn.SetWriteDeadline === "function") {
          this.conn.SetWriteDeadline(new Date(Date.now() + 10 * 1000));
        }
        this.conn.WriteJSON(payload);
      } catch (_err) {
        throw new Error("企业微信回复连接中断");
      }
      if (ack.resolved) {
        if (ack.code !== 0) {
          throw new ReplyError({ Code: ack.code });
        }
        return;
      }
      if (ctx && ctx.aborted) {
        throw ctx.reason ?? new Error("context canceled");
      }
      if (this.done) {
        throw new Error("企业微信连接已关闭");
      }
    } finally {
      delete this.pending[id];
    }
  }

  /**
   * 向目标会话主动发送一条 Markdown 消息。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {string} chatID 目标会话 ID。
   * @param {string} text Markdown 正文内容。
   * @returns {void} 无返回值；发送失败时抛出错误。
   */
  send(ctx, chatID, text) {
    this.request(ctx, "aibot_send_msg", "", {
      chatid: chatID,
      msgtype: "markdown",
      markdown: { content: text },
    });
  }
}

/**
 * 打印协议帧 body、event 与 template_card_event 的排序键列表，辅助排查非预期帧结构。
 *
 * @param {Frame} f 收到的协议帧。
 * @returns {void} 无返回值。
 */
function logFrameKeys(f) {
  const [keys, body] = sortedJSONKeys(f.Body);
  const [eventKeys, event] = sortedJSONKeys(body ? body.event : null);
  const [cardKeys] = sortedJSONKeys(event ? event.template_card_event : null);
  console.log(
    `wecom frame cmd=${f.Cmd} body_keys=${JSON.stringify(keys)} event_keys=${JSON.stringify(eventKeys)} card_keys=${JSON.stringify(cardKeys)}`
  );
}

/**
 * 将原始 JSON 解码为对象并返回排序后的键名列表与字段映射；非法或空输入返回空数组与 `null`。
 *
 * @param {Buffer | string | null} raw 原始 JSON 数据。
 * @returns {[string[], Record<string, any> | null]} `[sortedKeys, fields]` 元组。
 */
function sortedJSONKeys(raw) {
  let fields = null;
  try {
    const str = Buffer.isBuffer(raw) ? raw.toString("utf8") : typeof raw === "string" ? raw : "";
    const parsed = str ? JSON.parse(str) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      fields = parsed;
    }
  } catch (_err) {
    fields = null;
  }
  const keys = fields ? Object.keys(fields).sort() : [];
  return [keys, fields];
}

/**
 * 建立企业微信 AI Bot WebSocket 长连接、完成订阅认证并启动读循环与 25 秒心跳保活。
 *
 * @param {AbortSignal} ctx 建连与生命周期取消信号。
 * @param {string} url WebSocket 服务端地址。
 * @param {string} botID 机器人 ID。
 * @param {string} secret 机器人密钥。
 * @param {function(socket, Frame): void} onFrame 入站消息/事件回调处理函数。
 * @returns {socket} 已完成认证的长连接实例。
 */
function dial(ctx, url, botID, secret, onFrame) {
  let conn;
  try {
    conn = websocket.DefaultDialer.DialContext(ctx, url, null);
  } catch (_err) {
    throw new Error("企业微信长连接建立失败");
  }
  const controller = new AbortController();
  if (ctx && typeof ctx.addEventListener === "function") {
    ctx.addEventListener("abort", () => controller.abort(ctx.reason), { once: true });
  }
  const s = new socket({
    conn,
    pending: {},
    done: false,
    cancel: () => controller.abort(),
  });
  if (typeof conn.SetReadLimit === "function") {
    conn.SetReadLimit(1 << 20);
  }
  // 后台读循环（对应 Go `go func()` 持续 ReadJSON 并分发回调或回执）
  Promise.resolve().then(() => {
    try {
      while (!controller.signal.aborted) {
        const f = conn.ReadJSON();
        if (!f) {
          break;
        }
        const reqID = f.Headers ? f.Headers.RequestID : "";
        const ack = s.pending[reqID];
        if (f.Cmd !== "" && f.Cmd !== "aibot_msg_callback") {
          logFrameKeys(f);
        }
        if (f.Cmd === "aibot_msg_callback" || f.Cmd === "aibot_event_callback") {
          onFrame(s, f);
        } else if (ack != null) {
          ack.code = f.Code ?? 0;
          ack.resolved = true;
        }
      }
    } catch (_err) {
      // 读失败退出循环并标记连接关闭
    } finally {
      s.done = true;
      controller.abort();
      if (typeof conn.Close === "function") {
        conn.Close();
      }
    }
  });
  controller.signal.addEventListener(
    "abort",
    () => {
      if (typeof conn.Close === "function") {
        conn.Close();
      }
    },
    { once: true }
  );
  try {
    s.request(ctx, "aibot_subscribe", "", { bot_id: botID, secret });
  } catch (_err) {
    s.close();
    throw new Error("企业微信长连接认证失败");
  }
  const pingTimer = setInterval(() => {
    if (controller.signal.aborted) {
      clearInterval(pingTimer);
      return;
    }
    try {
      s.request(controller.signal, "ping", "", null);
    } catch (_err) {
      s.close();
      clearInterval(pingTimer);
    }
  }, 25 * 1000);
  controller.signal.addEventListener("abort", () => clearInterval(pingTimer), { once: true });
  return s;
}

module.exports = {
  ReplyError,
  Frame,
  Incoming,
  socket,
  dial,
};
