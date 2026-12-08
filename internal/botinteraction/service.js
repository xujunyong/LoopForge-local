// service.js —— 对应 Go 文件：internal/botinteraction/service.go
//
// 文件作用与职责边界：
// 实现企业微信 AI Bot 长连接交互编排服务（`Service`）：负责后台周期对账已启用交互的机器人列表、
// 抢占与独立续租分布式连接租约、指数退避自动重连、入站消息/卡片回调规范化入队、
// 以及出站通知卡片、详情消息、会话回复与卡片动作回调的串行消费处理。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Mutex`/`sync.Once` 在单线程 JS 中分别略去或以布尔标志替代；
// - Go 的 `chan struct{}` 译为完成标志或停止回调；后台 goroutine 以异步微任务 / `setInterval` 表达；
// - 同包跨文件方法（`cards.js`/`persistence.js`/`progress.js`）在此统一装配到 `Service.prototype` 与 `socket.prototype`。

"use strict";

const crypto = require("node:crypto");

const { BotInteraction } = require("../domain/bot_interaction.js");
const { NotificationText } = require("../domain/notification_template.js");
const { BotMessageID } = require("../repo/bot_interactions.js");
const { ActionsForDelivery, attachCardMethods } = require("./cards.js");
const { attachPersistenceMethods } = require("./persistence.js");
const { attachProgressMethods } = require("./progress.js");
const { ReplyError, socket, dial } = require("./socket.js");

const ErrCardActionDeferred = new Error("等待账号确认或项目授权");

/**
 * 单个机器人的活动连接句柄（对应 Go `connection` 结构体）。
 */
class connection {
  /**
   * 创建活动连接句柄，按 Go 零值初始化字段。
   *
   * @param {Partial<connection>} [init={}] 可选初始字段值。
   * @returns {connection} 新的 `connection` 实例。
   */
  constructor(init = {}) {
    this.bot = init.bot ?? null;
    this.cancel = init.cancel ?? null;
    this.done = init.done ?? false;
    this.socket = init.socket ?? null;
  }
}

/**
 * 生成 16 字节随机十六进制标识符。
 *
 * @returns {string} 32 位十六进制随机字符串。
 */
function randomID() {
  return crypto.randomBytes(16).toString("hex");
}

/**
 * 企业微信机器人长连接交互服务（对应 Go `Service` 结构体）。
 */
class Service {
  /**
   * 创建机器人交互服务实例，按 Go 零值初始化字段。
   *
   * @param {Partial<Service>} [init={}] 可选初始字段值。
   * @returns {Service} 新的 `Service` 实例。
   */
  constructor(init = {}) {
    this.Store = init.Store ?? null;
    this.Generate = init.Generate ?? null;
    this.Action = init.Action ?? null;
    this.URL = init.URL ?? "";
    this.running = init.running ?? {};
    this.Done = init.Done ?? false;
    this._started = false;
  }

  /**
   * 启动后台对账循环（每 3 秒扫描启用的交互式机器人并清理过期绑定挑战），仅生效一次。
   *
   * @param {AbortSignal} ctx 服务停止信号。
   * @returns {void} 无返回值。
   */
  Start(ctx) {
    if (this._started) {
      return;
    }
    this._started = true;
    let nextCleanup = new Date(0);
    const tick = () => {
      if (ctx && ctx.aborted) {
        clearInterval(timer);
        for (const c of Object.values(this.running)) {
          if (typeof c.cancel === "function") {
            c.cancel();
          }
        }
        this.Done = true;
        return;
      }
      const now = new Date();
      if (now.getTime() >= nextCleanup.getTime()) {
        try {
          this.Store.DeleteExpiredBotBindingChallenges(ctx, now);
          nextCleanup = new Date(now.getTime() + 60 * 60 * 1000);
        } catch (err) {
          console.log(`bot bindings: expired request cleanup failed: ${err}`);
          nextCleanup = new Date(now.getTime() + 60 * 1000);
        }
      }
      this.reconcile(ctx);
    };
    const timer = setInterval(tick, 3000);
    if (ctx && typeof ctx.addEventListener === "function") {
      ctx.addEventListener("abort", tick, { once: true });
    }
    Promise.resolve().then(tick);
  }

  /**
   * 对比数据库中应运行的交互式机器人与当前活动连接，取消已停用/已变更的连接并为新增机器人启动连接。
   *
   * @param {AbortSignal} ctx 父取消信号。
   * @returns {void} 无返回值。
   */
  reconcile(ctx) {
    let bots;
    try {
      bots = this.Store.InteractiveNotificationBots();
    } catch (_err) {
      console.log("bot interactions: list unavailable");
      return;
    }
    const wanted = {};
    for (const b of bots ?? []) {
      wanted[b.ID] = b;
    }
    for (const [id, c] of Object.entries(this.running)) {
      const b = wanted[id];
      const sameUpdated =
        b != null && new Date(b.UpdatedAt).getTime() === new Date(c.bot.UpdatedAt).getTime();
      if (!b || !sameUpdated) {
        if (typeof c.cancel === "function") {
          c.cancel();
        }
      }
      if (c.done) {
        delete this.running[id];
      }
    }
    for (const [id, b] of Object.entries(wanted)) {
      if (this.running[id]) {
        continue;
      }
      const controller = new AbortController();
      if (ctx && typeof ctx.addEventListener === "function") {
        ctx.addEventListener("abort", () => controller.abort(ctx.reason), { once: true });
      }
      const c = new connection({ bot: b, cancel: () => controller.abort(), done: false });
      this.running[id] = c;
      Promise.resolve().then(() => {
        try {
          this.run(controller.signal, c);
        } finally {
          c.done = true;
        }
      });
    }
  }

  /**
   * 抢占单个机器人的分布式连接租约、启动独立续租定时器，并在连接断开时按指数退避（1s 至 30s）自动重连。
   *
   * @param {AbortSignal} ctx 连接取消信号。
   * @param {connection} c 活动连接句柄。
   * @returns {void} 无返回值。
   */
  run(ctx, c) {
    const owner = randomID();
    let claimed = false;
    try {
      claimed = this.Store.ClaimBotConnection(c.bot.BotID, owner, new Date());
    } catch (_err) {
      return;
    }
    if (!claimed) {
      return;
    }
    const runController = new AbortController();
    if (ctx && typeof ctx.addEventListener === "function") {
      ctx.addEventListener("abort", () => runController.abort(ctx.reason), { once: true });
    }
    try {
      try {
        this.Store.RecoverBotInteractions(c.bot.ID);
      } catch (_err) {
        return;
      }
      // 独立续租定时器，避免慢模型阻塞租约；租约丢失即取消本地所有动作
      const renewTimer = setInterval(() => {
        if (runController.signal.aborted) {
          clearInterval(renewTimer);
          return;
        }
        try {
          const ok = this.Store.RenewBotConnection(c.bot.BotID, owner, "", "", new Date());
          if (!ok) {
            runController.abort();
            clearInterval(renewTimer);
          }
        } catch (_err) {
          runController.abort();
          clearInterval(renewTimer);
        }
      }, 10 * 1000);
      try {
        let backoffMs = 1000;
        while (!runController.signal.aborted) {
          let secret;
          try {
            secret = this.Store.BotCredential(c.bot.ID);
          } catch (_err) {
            this.state(c.bot, owner, "error", "机器人凭据不可用");
            return;
          }
          let ws = null;
          let err = null;
          try {
            ws = dial(runController.signal, this.URL, c.bot.BotID, secret, (received, f) => {
              this.receive(runController.signal, c.bot, f, received);
            });
          } catch (e) {
            err = e;
          }
          if (err == null) {
            c.socket = ws;
            this.state(c.bot, owner, "connected", "");
            try {
              this.process(runController.signal, c.bot, owner, ws);
            } catch (_e) {
              // 连接处理退出后进入重连流程
            }
            ws.close();
            c.socket = null;
            backoffMs = 1000;
          }
          if (runController.signal.aborted) {
            return;
          }
          this.state(c.bot, owner, "reconnecting", "连接中断，正在重连");
          if (backoffMs < 30 * 1000) {
            backoffMs *= 2;
          }
        }
      } finally {
        clearInterval(renewTimer);
      }
    } finally {
      runController.abort();
      this.Store.ReleaseBotConnection(c.bot.BotID, owner);
    }
  }

  /**
   * 刷新数据库中的机器人长连接状态与描述信息。
   *
   * @param {Object} bot 机器人配置（`domain.NotificationBot`）。
   * @param {string} owner 当前连接租约持有者 ID。
   * @param {string} state 连接状态（如 `connected`/`reconnecting`/`error`）。
   * @param {string} detail 状态描述。
   * @returns {void} 无返回值。
   */
  state(bot, owner, state, detail) {
    try {
      this.Store.RenewBotConnection(bot.BotID, owner, state, detail, new Date());
    } catch (_err) {
      // 状态上报失败忽略
    }
  }

  /**
   * 接收企业微信长连接回调帧：规范化校验、单聊卡片回溯真实接收人、入队并异步发送普通消息回执。
   *
   * @param {AbortSignal} ctx 运行取消信号。
   * @param {Object} bot 机器人配置（`domain.NotificationBot`）。
   * @param {Object} f 收到的协议帧（`Frame`）。
   * @param {socket} ws 当前长连接实例。
   * @returns {void} 无返回值。
   */
  receive(ctx, bot, f, ws) {
    let [item, kind, chat, ok] = normalizeIncoming(bot, f);
    if (!ok) {
      if (f.Cmd === "aibot_event_callback") {
        let event = {};
        try {
          event = JSON.parse(Buffer.isBuffer(f.Body) ? f.Body.toString("utf8") : String(f.Body ?? "{}"));
        } catch (_err) {
          event = {};
        }
        const ev = event.event ?? {};
        console.log(
          `wecom ignored event type=${ev.eventtype ?? ""} bot_matches=${event.aibotid === bot.BotID} message_id=${Boolean(event.msgid)} sender=${Boolean(event.from && event.from.userid)} chat_type=${event.chattype ?? ""} action=${ev.event_key ?? ""} task_id=${Boolean(ev.task_id)}`
        );
      }
      return;
    }
    if (item.Action !== "" && kind === "single") {
      try {
        const delivery = this.Store.NotificationDelivery(item.DeliveryID);
        const card = this.Store.BotInteraction(BotMessageID(bot.ID, "notification:" + item.DeliveryID));
        if (
          delivery.BotID === bot.ID &&
          delivery.ProjectID === bot.ProjectID &&
          delivery.TargetType === "single" &&
          card.CardTaskID === item.CardTaskID
        ) {
          chat = delivery.TargetID;
        }
      } catch (_err) {
        // 未匹配到原始单聊卡片时保留原 chat
      }
    }
    let inserted = false;
    try {
      [inserted] = this.Store.EnqueueBotInteraction(item, kind, chat);
    } catch (_err) {
      console.log(`wecom event enqueue failed action=${item.Action}`);
      return;
    }
    if (!inserted) {
      return;
    }
    if (item.Action === "") {
      const state = ws.streamState(item.ID);
      Promise.resolve().then(() => {
        try {
          ws.streamWithState(ctx, item, "已收到，正在处理…", false, state);
        } catch (_err) {
          // 初始回执失败忽略
        }
      });
    }
  }

  /**
   * 持续认领并消费该机器人待处理的交互记录：包括出站通知卡片、配套详情、普通聊天回复与卡片动作回调。
   *
   * @param {AbortSignal} ctx 运行取消信号。
   * @param {Object} bot 机器人配置（`domain.NotificationBot`）。
   * @param {string} owner 当前连接租约持有者 ID。
   * @param {socket} ws 活动长连接实例。
   * @returns {void} 无返回值；连接中断、取消或不可恢复错误时抛出错误。
   */
  process(ctx, bot, owner, ws) {
    while (true) {
      if (ctx && ctx.aborted) {
        throw ctx.reason ?? new Error("context canceled");
      }
      if (ws.done) {
        throw new Error("连接中断");
      }
      const item = this.Store.ClaimBotInteraction(bot.ID, bot.BotID, owner);
      if (item == null) {
        continue;
      }
      const conv = this.Store.BotConversation(item.ConversationID);
      if (item.Action === "notification") {
        let valid = false;
        try {
          const delivery = this.Store.NotificationDelivery(item.DeliveryID);
          const acts = ActionsForDelivery(this.Store, delivery);
          valid = Array.isArray(acts) && acts.length > 0;
        } catch (_err) {
          valid = false;
        }
        if (!valid) {
          this.Store.ExpireBotCard(item.ID);
          continue;
        }
        let card;
        try {
          card = JSON.parse(item.Quote ?? "");
        } catch (_err) {
          throw new Error("通知卡片无效");
        }
        if (item.Status !== "ready") {
          this.Store.SaveBotReply(item, "", "");
        }
        const taskID = item.DeliveryID + "_" + randomID().slice(0, 12);
        card.task_id = taskID;
        this.Store.SetBotCardTaskID(item.ID, taskID);
        try {
          ws.request(ctx, "aibot_send_msg", "", {
            chatid: conv.ChatID,
            msgtype: "template_card",
            template_card: card,
          });
        } catch (err) {
          if (err instanceof ReplyError) {
            this.Store.FailBotReply(item.ID, err.Error());
            continue;
          }
          throw err;
        }
        this.Store.MarkBotReplySent(item.ID);
        continue;
      }
      if (item.Action === "notification_details") {
        let valid = false;
        try {
          const delivery = this.Store.NotificationDelivery(item.DeliveryID);
          const acts = ActionsForDelivery(this.Store, delivery);
          valid = Array.isArray(acts) && acts.length > 0;
        } catch (_err) {
          valid = false;
        }
        if (!valid) {
          this.Store.ExpireBotCard(item.ID);
          continue;
        }
      }
      if (item.Status !== "ready") {
        let reply = "";
        let detail = "";
        let err = null;
        if (item.Action === "notification_details") {
          reply = item.Content;
        } else if (Date.now() - new Date(item.CreatedAt).getTime() > 10 * 60 * 1000) {
          reply = "这条消息等待处理的时间较长，已停止自动执行。请重新发送当前请求。";
        } else if (newConversationCommand(item.Content)) {
          try {
            this.Store.NewBotConversation(item);
          } catch (e) {
            err = e;
          }
          reply = "已开启新会话。当前聊天将从新的上下文开始，历史记录保留。";
        } else if (item.Content === "[不支持的消息类型，请发送文字]") {
          reply = item.Content;
        } else {
          let turnCtx = ctx;
          let stopProgress = null;
          if (item.Action === "") {
            [turnCtx, stopProgress] = ws.progressTurn(turnCtx, item);
          }
          try {
            if (item.Action !== "") {
              if (typeof this.Action !== "function") {
                err = new Error("操作服务未就绪");
              } else {
                reply = this.Action(turnCtx, bot, item, conv);
              }
            } else {
              const history = this.Store.BotHistory(conv.SessionID);
              if (typeof this.Generate !== "function") {
                err = new Error("助手服务未就绪");
              } else {
                reply = this.Generate(turnCtx, bot, conv, history, item);
              }
            }
          } catch (e) {
            err = e;
          } finally {
            if (typeof stopProgress === "function") {
              stopProgress();
            }
          }
        }
        if (err === ErrCardActionDeferred) {
          detail = ErrCardActionDeferred.message;
        } else if (err != null) {
          detail = "本次处理失败";
          reply = "本次处理未完成，请稍后重试或到平台查看状态。";
          if (err.name === "AbortError" || err.code === "DEADLINE_EXCEEDED" || /deadline exceeded/i.test(err.message ?? "")) {
            detail = "模型回复提交超时";
            reply =
              "本次处理已超时，未能提交最终回复。请重新发送请求；若涉及修改操作，请先在平台核对状态，避免重复执行。";
          }
        }
        if ((reply ?? "").trim() === "") {
          detail = "助手未提交回复";
          reply = "本次没有得到有效回复，请稍后重试。";
        }
        reply = NotificationText(reply, 16000);
        [reply, detail] = this.saveReply(item, reply, detail);
        item.Reply = reply;
        item.LastError = detail;
      }
      if (
        item.Action !== "" &&
        item.Action !== "notification_details" &&
        item.CardTaskID !== "" &&
        item.LastError !== ErrCardActionDeferred.message
      ) {
        try {
          ws.updateActionCard(ctx, item, item.Reply, true);
        } catch (updateErr) {
          const code = updateErr instanceof ReplyError ? updateErr.Code : 0;
          console.log(`wecom action card update failed action=${item.Action} code=${code}`);
        }
      }
      let sendErr = null;
      if (item.Action === "") {
        try {
          ws.stream(ctx, item, item.Reply, true);
        } catch (_err) {
          try {
            ws.send(ctx, conv.ChatID, item.Reply);
          } catch (e) {
            sendErr = e;
          }
        }
      } else {
        try {
          ws.send(ctx, conv.ChatID, item.Reply);
        } catch (e) {
          sendErr = e;
        }
      }
      ws.streams.delete(item.ID);
      if (sendErr != null) {
        if (sendErr instanceof ReplyError) {
          this.Store.FailBotReply(item.ID, sendErr.Error());
          continue;
        }
        throw sendErr;
      }
      this.Store.MarkBotReplySent(item.ID);
    }
  }
}

attachCardMethods(Service, socket);
attachPersistenceMethods(Service);
attachProgressMethods(socket);

/**
 * 创建企业微信机器人交互服务实例，读取 `AGENTFLOW_WECOM_WS_URL`（默认官方 WSS 地址）。
 *
 * @param {Object} store 仓库存储实例（`repo.Store`）。
 * @returns {Service} 新的 `Service` 实例。
 */
function New(store) {
  let endpoint = (process.env.AGENTFLOW_WECOM_WS_URL ?? "").trim();
  if (endpoint === "") {
    endpoint = "wss://openws.work.weixin.qq.com";
  }
  return new Service({ Store: store, URL: endpoint, running: {}, Done: false });
}

/**
 * 解析并规范化企业微信入站消息/卡片事件帧，返回交互记录、会话类型、会话 ID 与是否有效。
 *
 * @param {Object} bot 机器人配置（`domain.NotificationBot`）。
 * @param {Object} f 收到的协议帧（`Frame`）。
 * @returns {[BotInteraction, string, string, boolean]} `[item, kind, chat, ok]` 元组。
 */
function normalizeIncoming(bot, f) {
  let incoming;
  try {
    incoming = JSON.parse(Buffer.isBuffer(f.Body) ? f.Body.toString("utf8") : String(f.Body ?? ""));
  } catch (_err) {
    return [new BotInteraction(), "", "", false];
  }
  const fromUser = incoming && incoming.from ? incoming.from.userid ?? "" : "";
  if (!incoming || incoming.aibotid !== bot.BotID || !incoming.msgid || !fromUser) {
    return [new BotInteraction(), "", "", false];
  }
  const ev = incoming.event ?? {};
  const tce = ev.template_card_event ?? {};
  let evKey = ev.event_key ?? "";
  let evTaskID = ev.task_id ?? "";
  if (tce.event_key) {
    evKey = tce.event_key;
  }
  if (tce.task_id) {
    evTaskID = tce.task_id;
  }
  let chat = incoming.chatid ?? "";
  let kind = incoming.chattype ?? "";
  if (kind === "" && f.Cmd === "aibot_event_callback") {
    kind = chat !== "" ? "group" : "single";
  }
  if (kind === "single") {
    chat = fromUser;
  }
  if (chat === "" || (kind !== "single" && kind !== "group") || chat.length > 191 || fromUser.length > 191) {
    return [new BotInteraction(), "", "", false];
  }
  let text = incoming.text ? incoming.text.content ?? "" : "";
  if (incoming.msgtype === "voice") {
    text = incoming.voice ? incoming.voice.content ?? "" : "";
  }
  let action = "";
  let delivery = "";
  if (f.Cmd === "aibot_event_callback") {
    if (ev.eventtype !== "template_card_event") {
      return [new BotInteraction(), "", "", false];
    }
    action = evKey;
    delivery = evTaskID;
    const underscoreIdx = delivery.indexOf("_");
    if (underscoreIdx >= 0) {
      delivery = delivery.slice(0, underscoreIdx);
    }
    if (action === "" || action === "handled" || delivery === "") {
      return [new BotInteraction(), "", "", false];
    }
  } else if (incoming.msgtype !== "text" && incoming.msgtype !== "voice") {
    text = "[不支持的消息类型，请发送文字]";
  }
  text = NotificationText(text, 16000);
  if (text.trim() === "" && action === "") {
    return [new BotInteraction(), "", "", false];
  }
  const quoteText = incoming.quote && incoming.quote.text ? incoming.quote.text.content ?? "" : "";
  return [
    new BotInteraction({
      ID: BotMessageID(bot.BotID, incoming.msgid),
      BotID: bot.ID,
      SenderID: fromUser,
      RequestID: f.Headers ? f.Headers.RequestID ?? "" : "",
      Content: text,
      Quote: NotificationText(quoteText, 8000),
      Action: action,
      DeliveryID: delivery,
      CardTaskID: evTaskID,
    }),
    kind,
    chat,
    true,
  ];
}

/**
 * 判断用户消息内容是否为开启新会话指令（支持群聊 `@机器人` 前缀剥离）。
 *
 * @param {string} content 消息文本。
 * @returns {boolean} 是否命中新会话指令。
 */
function newConversationCommand(content) {
  let text = (content ?? "").trim();
  if (text.startsWith("@")) {
    const spaceIdx = text.indexOf(" ");
    if (spaceIdx >= 0) {
      text = text.slice(spaceIdx + 1).trim();
    }
    const nlIdx = text.indexOf("\n");
    if (nlIdx >= 0) {
      text = text.slice(nlIdx + 1).trim();
    }
  }
  return text === "/new" || text === "开启新会话" || text === "新会话";
}

module.exports = {
  Service,
  New,
  ErrCardActionDeferred,
  randomID,
};
