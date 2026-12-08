// service.js —— 对应 Go 文件：internal/notification/service.go
//
// 文件作用与职责边界：
// 实现平台通知投递编排服务（`Service`）：负责后台每 2 秒轮询认领待发通知、校验机器人与来源有效性、
// 过期/取消判定、触发整体 AI 汇报生成、拼接平台详情链接、优先投递交互式企业微信卡片或回退 Markdown 发送，
// 并在发送失败时按指数退避加抖动排期重试。
//
// Go 与 JS 语法差异说明：
// - Go 的后台 `go func()` + `time.NewTicker(2 * time.Second)` 译为 `setInterval` 轮询；
// - Go 的 `errors.As(err, &pe)` 译为 `err instanceof ProviderError` 判定；
// - Go 的 `(bool, error)` 译为成功返回布尔值、失败 `throw Error`。

"use strict";

const crypto = require("node:crypto");

const botinteraction = require("../botinteraction/service.js");
const { ErrCardExpired } = require("../botinteraction/cards.js");
const { NotificationURLMarker } = require("../domain/notification_template.js");
const { TerminalRunStatus } = require("../domain/run_eval.js");
const { ProviderError, NewCLIProvider } = require("./provider.js");
const { attachReportMethods } = require("./report.js");

const errNotificationExpired = new Error("节点已无需人工处理");

/**
 * 通知投递服务（对应 Go `Service` 结构体）。
 */
class Service {
  /**
   * 创建通知服务实例，按 Go 零值初始化字段。
   *
   * @param {Partial<Service>} [init={}] 可选初始字段值。
   * @returns {Service} 新的 `Service` 实例。
   */
  constructor(init = {}) {
    this.Store = init.Store ?? null;
    this.Provider = init.Provider ?? null;
    this.GenerateReport = init.GenerateReport ?? null;
    this.Interactions = init.Interactions ?? null;
    this.PublicURL = init.PublicURL ?? "";
  }

  /**
   * 从存储中读取指定机器人的密钥凭据。
   *
   * @param {Object} bot 机器人定义（`domain.NotificationBot`）。
   * @returns {string} 机器人 Secret 字符串。
   */
  secret(bot) {
    let secret;
    try {
      secret = this.Store.BotCredential(bot.ID);
    } catch (_err) {
      throw new Error("机器人凭据不可用，请重新填写 Secret");
    }
    if (!secret) {
      throw new Error("机器人凭据不可用，请重新填写 Secret");
    }
    return secret;
  }

  /**
   * 拉取机器人的可用会话列表，并同步更新机器人的健康状态（`ready`/`awaiting_authorization`/`error`）。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {Object} bot 机器人定义（`domain.NotificationBot`）。
   * @returns {Array<Object>} 可用会话列表（`domain.BotChat[]`）。
   */
  Sessions(ctx, bot) {
    const secret = this.secret(bot);
    let chats = null;
    let err = null;
    try {
      chats = this.Provider.Sessions(ctx, bot.BotID, secret);
    } catch (e) {
      err = e;
    }
    let health = "ready";
    if (err != null) {
      health = "error";
      if (err instanceof ProviderError && (err.Code === 850003 || err.Code === 853004)) {
        health = "awaiting_authorization";
      }
    }
    let updateErr = null;
    try {
      this.Store.SetNotificationBotHealth(bot.ID, health);
    } catch (e) {
      updateErr = e;
    }
    if (updateErr != null && err == null) {
      throw updateErr;
    }
    if (err != null) {
      throw err;
    }
    return chats;
  }

  /**
   * 直接向指定机器人的目标会话发送一条 Markdown 通知消息。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {Object} bot 机器人定义（`domain.NotificationBot`）。
   * @param {string} targetID 目标会话 ID。
   * @param {string} content 通知正文。
   * @returns {void} 无返回值；失败时抛出错误。
   */
  Send(ctx, bot, targetID, content) {
    this.send(ctx, bot, targetID, content, null);
  }

  /**
   * 校验机器人启用状态与目标会话可用性后执行投递；若满足交互式卡片条件则转交 `Interactions` 队列发送。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @param {Object} bot 机器人定义（`domain.NotificationBot`）。
   * @param {string} targetID 目标会话 ID。
   * @param {string} content 通知正文。
   * @param {Function | null} beforeSend 发送前二次校验回调（返回异常则中止发送）。
   * @param {...Object} delivery 可选的通知投递记录（`domain.NotificationDelivery`）。
   * @returns {void} 无返回值；失败时抛出错误。
   */
  send(ctx, bot, targetID, content, beforeSend, ...delivery) {
    if (!bot.Enabled) {
      throw new Error("机器人已停用");
    }
    const chats = this.Sessions(ctx, bot);
    let found = false;
    for (const chat of chats ?? []) {
      if (chat.ID === targetID) {
        found = true;
      }
    }
    if (!found) {
      throw new ProviderError({ Code: 404, Message: "接收会话当前不可用，请与机器人互动后刷新列表" });
    }
    const secret = this.secret(bot);
    if (typeof beforeSend === "function") {
      beforeSend();
    }
    if (
      delivery.length > 0 &&
      bot.InteractionEnabled &&
      this.Interactions != null &&
      delivery[0].NodeID !== "" &&
      delivery[0].TargetType !== "" &&
      (delivery[0].EventType === "waiting" || delivery[0].EventType === "failed")
    ) {
      let detailURL = "";
      try {
        const base = new URL(this.PublicURL);
        if ((base.protocol === "https:" || base.protocol === "http:") && base.host !== "") {
          detailURL = this.PublicURL + "/#/runs/" + encodeURIComponent(delivery[0].RunID);
        }
      } catch (_err) {
        // 无效 PublicURL 时不附加详情链接
      }
      this.Interactions.QueueNotificationCard(ctx, bot, delivery[0], content, detailURL);
      return;
    }
    this.Provider.Send(ctx, bot.BotID, secret, targetID, content);
  }

  /**
   * 启动后台通知消费循环（每 2 秒最多连续处理 10 条）及关联的机器人交互服务。
   *
   * @param {AbortSignal} ctx 服务停止信号。
   * @returns {void} 无返回值。
   */
  Start(ctx) {
    if (this.Interactions != null) {
      this.Interactions.Start(ctx);
    }
    const timer = setInterval(() => {
      if (ctx && ctx.aborted) {
        clearInterval(timer);
        return;
      }
      for (let i = 0; i < 10; i++) {
        try {
          const processed = this.ProcessOne(ctx);
          if (!processed) {
            break;
          }
        } catch (_err) {
          break;
        }
      }
    }, 2000);
    if (ctx && typeof ctx.addEventListener === "function") {
      ctx.addEventListener("abort", () => clearInterval(timer), { once: true });
    }
  }

  /**
   * 认领并处理一条待发送通知：校验时效与实体状态、按需生成 AI 汇报、替换跳转链接并投递或排期重试。
   *
   * @param {AbortSignal} ctx 调用取消信号。
   * @returns {boolean} 是否实际认领并处理了一条通知。
   */
  ProcessOne(ctx) {
    const token = crypto.randomBytes(16).toString("hex");
    const now = new Date();
    const item = this.Store.ClaimNotification(now, token);
    if (item == null) {
      return false;
    }
    const finish = (status, detail) => {
      this.Store.FinishNotification(item, status, detail, now);
      return true;
    };
    if (now.getTime() - new Date(item.CreatedAt).getTime() > 24 * 60 * 60 * 1000) {
      return finish("expired", "通知已超过有效期");
    }
    let bot;
    try {
      bot = this.Store.NotificationBot(item.BotID);
    } catch (_err) {
      return finish("cancelled", "机器人已删除");
    }
    if (!bot.Enabled) {
      return finish("cancelled", "机器人已停用");
    }
    if (bot.ProjectID !== item.ProjectID) {
      return finish("cancelled", "通知项目不匹配");
    }
    if (item.SourceType === "schedule_job") {
      const [job, ok] = this.Store.ScheduleJob(item.SourceID);
      if (!ok || job.ProjectID !== item.ProjectID) {
        return finish("cancelled", "定时任务已删除或项目已变更");
      }
    }
    if (item.SourceType === "assistant_task" && !this.Store.AssistantTaskExists(item.ProjectID, item.SourceID)) {
      return finish("cancelled", "AI 助手任务已删除或项目已变更");
    }
    if (item.RunID !== "") {
      const [run, ok] = this.Store.RunState(item.RunID);
      if (!ok) {
        return finish("expired", "运行已删除");
      }
      if (item.EventType === "waiting" && item.WaitingPolicy !== "event" && waitingNodeStale(run, item)) {
        return finish("expired", "节点已无需人工处理");
      }
    }
    if (item.EventType === "waiting" && item.WaitingPolicy === "event") {
      const [run] = this.Store.RunState(item.RunID);
      if (waitingNodeStale(run, item)) {
        item.Content += "\n\n此消息记录进入等待的状态；当前该次等待已结束，无需按旧提醒操作。";
      }
    }
    if (item.ReportState === "pending") {
      this.generateReport(ctx, item);
      const frozen = this.Store.FreezeNotificationReport(item);
      if (!frozen) {
        return true;
      }
    }
    let content = item.Content;
    let link = "请在平台运行记录中查看";
    try {
      const base = new URL(this.PublicURL);
      if ((base.protocol === "https:" || base.protocol === "http:") && base.host !== "") {
        if (item.SourceType === "schedule_job") {
          link = this.PublicURL + "/#/issues";
        } else if (item.SourceType === "assistant_task") {
          link = this.PublicURL + "/#/dashboard";
        } else {
          link = this.PublicURL + "/#/runs/" + encodeURIComponent(item.RunID);
        }
      }
    } catch (_err) {
      // 无效 PublicURL 时保留默认文案
    }
    content = (content ?? "").replaceAll(NotificationURLMarker, link);
    if (item.ContentSource === "") {
      content = content.replaceAll("{{url}}", link);
    }
    let err = null;
    try {
      this.send(
        ctx,
        bot,
        item.TargetID,
        content,
        () => {
          if (item.EventType !== "waiting" || item.WaitingPolicy === "event") {
            return;
          }
          const [run, ok] = this.Store.RunState(item.RunID);
          if (!ok) {
            throw errNotificationExpired;
          }
          if (waitingNodeStale(run, item)) {
            throw errNotificationExpired;
          }
        },
        item
      );
    } catch (e) {
      err = e;
    }
    if (err === errNotificationExpired || err === ErrCardExpired) {
      return finish("expired", err.message);
    }
    if (err == null) {
      return finish("sent", "");
    }
    let status = "pending";
    let detail = "发送失败，等待重试";
    if (err instanceof ProviderError) {
      detail = err.Error();
      switch (err.Code) {
        case 850003:
        case 853004:
          status = "awaiting_authorization";
          break;
        case 404:
          status = "target_unavailable";
          break;
      }
    }
    if (item.Attempts >= 5 && status === "pending") {
      status = "failed";
      detail = "多次发送失败，请检查通知通道后重试";
    }
    const shift = Math.min(item.Attempts, 6);
    let delayMs = (1 << shift) * 10 * 1000;
    const jitter = crypto.randomBytes(1)[0] % 10;
    delayMs += jitter * 1000;
    this.Store.FinishNotification(item, status, detail, new Date(now.getTime() + delayMs));
    return true;
  }
}

attachReportMethods(Service);

/**
 * 创建通知投递服务实例，读取 `AGENTFLOW_PUBLIC_URL` 并装配 `CLIProvider` 与 `botinteraction.Service`。
 *
 * @param {Object} s 仓库存储实例（`repo.Store`）。
 * @returns {Service} 新的 `Service` 实例。
 */
function New(s) {
  const base = (process.env.AGENTFLOW_PUBLIC_URL ?? "").replace(/\/+$/, "");
  return new Service({
    Store: s,
    Provider: NewCLIProvider(),
    PublicURL: base,
    Interactions: botinteraction.New(s),
  });
}

/**
 * 判断等待人工处理通知对应的节点是否已失效（运行结束、节点缺失、状态不再等待审批或尝试/返工轮次已变化）。
 *
 * @param {Object} run 运行状态对象（`domain.Run`）。
 * @param {Object} item 通知投递记录（`domain.NotificationDelivery`）。
 * @returns {boolean} 节点等待状态是否已失效。
 */
function waitingNodeStale(run, item) {
  const node = run && run.Nodes ? run.Nodes[item.NodeID] : null;
  return (
    TerminalRunStatus(run ? run.Status : "") ||
    node == null ||
    node.Status !== "waiting_approval" ||
    node.Attempt !== item.Attempt ||
    node.ReworkCount !== item.ReworkCount
  );
}

module.exports = {
  Service,
  New,
};
