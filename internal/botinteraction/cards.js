// cards.js —— 对应 Go 文件：internal/botinteraction/cards.go
//
// 文件作用与职责边界：
// 负责企业微信交互式模板卡片的构造、动作按钮计算与状态回写：
// 根据节点当前等待/失败状态计算可执行操作（`ActionsForDelivery`），将通知入队为交互卡片并轮询等待投递结果
// （`QueueNotificationCard`），校验卡片回调任务有效性（`NotificationCardTask`），以及更新已处理卡片展示。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(s *Service)` 与 `(s *socket)` 跨文件方法挂载到对应类的 `prototype` 上（通过 `attachCardMethods` 规避循环依赖）；
// - Go 的 `select { case <-ctx.Done(): ... case <-ticker.C: }` 轮询在同步直译下以短周期循环检查模拟，并在注释说明。

"use strict";

const { BotInteraction } = require("../domain/bot_interaction.js");
const { NotificationText } = require("../domain/notification_template.js");
const { TerminalRunStatus } = require("../domain/run_eval.js");
const { WorkflowNode } = require("../domain/workflow.js");
const { BotMessageID } = require("../repo/bot_interactions.js");

const ErrCardExpired = new Error("该节点已不再等待本次操作");

/**
 * 根据运行快照与节点当前状态，计算指定通知投递记录允许在企业微信卡片上展示的操作按钮列表。
 * 使用场景：构造交互卡片及校验用户点击卡片按钮回调时调用。
 *
 * @param {Object} store 仓库存储实例（`repo.Store`）。
 * @param {Object} item 通知投递记录（`domain.NotificationDelivery`）。
 * @returns {Array<Record<string, any>> | null} 按钮定义数组；节点已不再等待该次操作时返回 `null`。
 */
function ActionsForDelivery(store, item) {
  const [run, ok] = store.RunState(item.RunID);
  if (!ok) {
    return null;
  }
  const node = run.Nodes ? run.Nodes[item.NodeID] : null;
  if (
    node == null ||
    node.Attempt !== item.Attempt ||
    node.ReworkCount !== item.ReworkCount ||
    (item.EventType === "waiting" && node.Status !== "waiting_approval") ||
    (item.EventType === "failed" && node.Status !== "failed")
  ) {
    return null;
  }
  const actions = [];
  const button = (text, key) => {
    let style = 1;
    if (key === "pass" || key === "decline" || key === "reject" || (key === "retry" && node.Status === "waiting_approval")) {
      style = 4;
    }
    actions.push({ text, key, style });
  };
  switch (node.Status) {
    case "waiting_approval": {
      if (TerminalRunStatus(run.Status)) {
        return null;
      }
      if ((node.Activity ?? "").includes("用户暂停")) {
        button("继续", "resume");
      } else if (
        (node.Activity ?? "").includes("轮次用尽") ||
        (node.Activity ?? "").includes("是否重试") ||
        (node.Error ?? "").toLowerCase().includes("max turns")
      ) {
        button("重试", "retry");
        button("不重试", "decline");
      } else {
        button("通过", "approve");
        if (run.Status !== "running") {
          button("重试", "retry");
        }
        const [n, found] = snapshotNode(run, item.NodeID);
        if (found && n.RejectTo !== "") {
          button("退回", "reject");
        }
      }
      break;
    }
    case "failed": {
      button("重试", "retry");
      const [n, found] = snapshotNode(run, item.NodeID);
      if (found && n.Type === "script") {
        button("手动通过", "pass");
      }
      break;
    }
    default:
      return null;
  }
  return actions;
}

/**
 * 构造已受理/处理中的占位模板卡片载荷。
 *
 * @param {string} id 卡片 `task_id`。
 * @param {string} text 主标题提示文本。
 * @returns {Record<string, any>} 企业微信 `button_interaction` 卡片对象。
 */
function handledCard(id, text) {
  return {
    card_type: "button_interaction",
    task_id: id,
    main_title: { title: text },
    button_list: [{ text: "已收到", key: "handled", style: 3 }],
  };
}

/**
 * 将通知事件入队为企业微信交互卡片（必要时先入队配套长文本详情消息），并等待长连接发送完成。
 * 使用场景：`notification.Service` 发送支持卡片交互的等待/失败通知时调用。
 *
 * @param {AbortSignal} ctx 调用取消信号。
 * @param {Object} bot 机器人配置（`domain.NotificationBot`）。
 * @param {Object} item 通知投递记录（`domain.NotificationDelivery`）。
 * @param {string} content 原始通知文本。
 * @param {...string} detailsURL 可选的平台运行详情页链接。
 * @returns {void} 无返回值；过期、失败或取消时抛出错误。
 */
function QueueNotificationCard(ctx, bot, item, content, ...detailsURL) {
  const actions = ActionsForDelivery(this.Store, item);
  if (!actions || actions.length === 0) {
    throw ErrCardExpired;
  }
  const [run, ok] = this.Store.RunState(item.RunID);
  if (!ok) {
    throw ErrCardExpired;
  }
  const card = notificationCard(run, item, actions, content);
  const detail = notificationCardDetails(run, item, content, ...detailsURL);
  if (detail !== "") {
    this.Store.EnqueueBotInteraction(
      new BotInteraction({
        ID: BotMessageID(bot.ID, "notification-details:" + item.ID),
        BotID: bot.ID,
        Action: "notification_details",
        DeliveryID: item.ID,
        Content: detail,
      }),
      item.TargetType,
      item.TargetID
    );
  }
  if (detailsURL.length > 0 && detailsURL[0] !== "") {
    card.jump_list = [{ type: 1, title: "查看详情", url: detailsURL[0] }];
  }
  const data = JSON.stringify(card);
  const id = BotMessageID(bot.ID, "notification:" + item.ID);
  this.Store.EnqueueBotInteraction(
    new BotInteraction({
      ID: id,
      BotID: bot.ID,
      Action: "notification",
      DeliveryID: item.ID,
      Content: content,
      Quote: data,
    }),
    item.TargetType,
    item.TargetID
  );
  this.Store.RequeueBotCard(id);
  // 对应 Go 300ms ticker 轮询等待卡片记录达到 reply_failed 或 replied 状态
  while (true) {
    const record = this.Store.BotInteraction(id);
    if (record.Status === "reply_failed") {
      throw new Error("企业微信卡片发送失败，请检查会话和 Bot 授权");
    }
    if (record.Status === "replied") {
      if (record.LastError !== "") {
        throw ErrCardExpired;
      }
      return;
    }
    if (ctx && ctx.aborted) {
      throw ctx.reason ?? new Error("context canceled");
    }
  }
}

/**
 * 校验用户点击企业微信交互卡片回调对应的通知任务是否仍然有效且允许执行该动作。
 * 使用场景：执行卡片按钮回调前校验归属、会话、时效与允许动作。
 *
 * @param {Object} bot 机器人配置（`domain.NotificationBot`）。
 * @param {Object} item 收到的交互事件（`domain.BotInteraction`）。
 * @param {Object} conv 所属会话记录（`domain.BotConversation`）。
 * @returns {Object} 校验通过的通知投递记录（`domain.NotificationDelivery`）。
 */
function NotificationCardTask(bot, item, conv) {
  let delivery;
  try {
    delivery = this.Store.NotificationDelivery(item.DeliveryID);
  } catch (_err) {
    throw ErrCardExpired;
  }
  if (delivery.BotID !== bot.ID || delivery.ProjectID !== bot.ProjectID) {
    throw ErrCardExpired;
  }
  if (item.CardTaskID !== "") {
    let card;
    try {
      card = this.Store.BotInteraction(BotMessageID(bot.ID, "notification:" + delivery.ID));
    } catch (_err) {
      throw ErrCardExpired;
    }
    if (card.CardTaskID !== item.CardTaskID) {
      throw ErrCardExpired;
    }
  }
  if (
    delivery.TargetID !== conv.ChatID ||
    delivery.TargetType !== conv.ChatType ||
    Date.now() - new Date(delivery.CreatedAt).getTime() > 24 * 60 * 60 * 1000
  ) {
    throw ErrCardExpired;
  }
  if (delivery.Status !== "sent" && delivery.Status !== "sending" && delivery.Status !== "pending") {
    throw ErrCardExpired;
  }
  const allowed = ActionsForDelivery(this.Store, delivery);
  for (const a of allowed ?? []) {
    if (a.key === item.Action) {
      return delivery;
    }
  }
  throw ErrCardExpired;
}

/**
 * 将内部动作标识映射为中文展示名称。
 *
 * @param {string} action 动作标识（如 `approve`/`retry`/`pass`）。
 * @returns {string} 中文动作名称或空字符串。
 */
function actionLabel(action) {
  return { approve: "通过并继续", retry: "重试节点", pass: "手动通过" }[(action ?? "").trim()] ?? "";
}

/**
 * 组装企业微信 `button_interaction` 模板卡片载荷（纯文本字段按长度截断，将原因置顶）。
 *
 * @param {Object} run 运行状态对象（`domain.Run`）。
 * @param {Object} item 通知投递记录（`domain.NotificationDelivery`）。
 * @param {Array<Record<string, any>>} actions 可用按钮列表。
 * @param {string} content 原始通知文本。
 * @returns {Record<string, any>} 完整的模板卡片对象。
 */
function notificationCard(run, item, actions, content) {
  let reason = "";
  let required = "";
  const node = run.Nodes ? run.Nodes[item.NodeID] : null;
  if (node != null) {
    if (node.GateResult != null) {
      reason = node.GateResult.Summary ?? "";
      if (reason.trim() === "") {
        reason = node.GateResult.Reason ?? "";
      }
      required = node.GateResult.ActionRequired ?? "";
    }
    if (reason.trim() === "") {
      reason = node.Error ?? "";
    }
  }
  if (reason.trim() === "") {
    for (const rawLine of (content ?? "").split("\n")) {
      const line = rawLine.trim();
      if (
        line === "" ||
        line.startsWith("#") ||
        line.startsWith("需求：") ||
        line.startsWith("SOP：") ||
        line.startsWith("节点：") ||
        line.startsWith("查看详情：")
      ) {
        continue;
      }
      reason = line;
      break;
    }
  }
  if (reason.trim() === "") {
    if (item.EventType === "waiting") {
      reason = "流程在此设置了人工确认，请确认后继续。";
    } else {
      reason = "节点执行失败，请查看运行详情。";
    }
  }
  let body = "原因：" + cardText(reason, 76);
  if (required !== "") {
    body += "\n待处理：" + cardText(required, 27);
  }
  const issue = notificationCardIssue(content);
  let title = issue;
  if (title === "未关联需求") {
    title = run.WorkflowSnapshot.Name;
  }
  const rows = [
    { keyname: "需求", value: cardText(issue, 26) },
    { keyname: "节点", value: cardText(item.SourceName, 26) },
    { keyname: "SOP", value: cardText(run.WorkflowSnapshot.Name, 26) },
  ];
  for (const action of actions) {
    if (action.key === "reject") {
      const target = cardReworkTarget(run, item.NodeID);
      if (target !== "") {
        rows.push({ keyname: "返工到", value: cardText(target, 26) });
      }
      break;
    }
  }
  const [buttons, menu] = notificationCardActions(actions);
  const card = {
    card_type: "button_interaction",
    task_id: item.ID,
    source: { desc: { waiting: "待人工确认", failed: "执行失败" }[item.EventType] ?? "", desc_color: 2 },
    main_title: { title: cardText(title, 26), desc: "节点：" + cardText(item.SourceName, 26) },
    sub_title_text: body,
    horizontal_content_list: rows,
    button_list: buttons,
  };
  if (menu != null) {
    card.action_menu = menu;
  }
  return card;
}

/**
 * 从通知正文中提取以 `需求：` 开头的标题行；未找到时返回 `未关联需求`。
 *
 * @param {string} content 通知正文。
 * @returns {string} 需求标题。
 */
function notificationCardIssue(content) {
  for (const rawLine of (content ?? "").split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("需求：")) {
      const issue = trimmed.slice("需求：".length).trim();
      if (issue !== "") {
        return issue;
      }
    }
  }
  return "未关联需求";
}

/**
 * 当门禁发现或失败原因过长、卡片短字段无法完整展示时，构造配套发送的 Markdown 详情文本。
 *
 * @param {Object} run 运行状态对象（`domain.Run`）。
 * @param {Object} item 通知投递记录（`domain.NotificationDelivery`）。
 * @param {string} content 原始通知文本。
 * @param {...string} detailsURL 可选的平台运行详情页链接。
 * @returns {string} 配套 Markdown 详情文本；内容较短无需单独发送时返回空字符串。
 */
function notificationCardDetails(run, item, content, ...detailsURL) {
  const node = run.Nodes ? run.Nodes[item.NodeID] : null;
  if (node == null) {
    return "";
  }
  let reason = node.Error ?? "";
  let required = "";
  let findings = [];
  if (node.GateResult != null) {
    if ((node.GateResult.Reason ?? "").trim() !== "") {
      reason = node.GateResult.Reason;
    }
    required = node.GateResult.ActionRequired ?? "";
    findings = node.GateResult.Findings ?? [];
  }
  if (Array.from(reason).length <= 76 && Array.from(required).length <= 28 && findings.length === 0) {
    return "";
  }
  let text =
    "### " +
    notificationCardIssue(content) +
    "\n节点：" +
    item.SourceName +
    "\nSOP：" +
    run.WorkflowSnapshot.Name +
    "\n\n**原因**\n" +
    reason;
  if (required !== "") {
    text += "\n\n**需要处理**\n" + required;
  }
  for (const finding of findings) {
    text += "\n\n- " + finding.Title + "\n" + finding.Evidence;
  }
  text += "\n\n请使用随后发送的操作卡片处理。";
  let footer = "";
  if (detailsURL.length > 0) {
    try {
      const link = new URL(detailsURL[0]);
      if ((link.protocol === "http:" || link.protocol === "https:") && link.host !== "") {
        footer = "\n\n[查看运行详情](" + link.toString() + ")";
      }
    } catch (_err) {
      // 无效链接时忽略页脚
    }
  }
  return NotificationText(text, 16000 - footer.length) + footer;
}

/**
 * 折叠空白、去除 Markdown 强调/行内代码符号并按字符上限截断为卡片纯文本。
 *
 * @param {string} text 原始文本。
 * @param {number} limit 最大字符数。
 * @returns {string} 清洗并截断后的文本。
 */
function cardText(text, limit) {
  let cleaned = (text ?? "").trim().split(/\s+/).filter(Boolean).join(" ");
  cleaned = cleaned.replaceAll("**", "").replaceAll("`", "");
  const runes = Array.from(cleaned);
  if (runes.length > limit) {
    return runes.slice(0, limit - 1).join("") + "…";
  }
  return cleaned;
}

/**
 * 向企业微信发送 `aibot_respond_update_msg` 指令，将交互卡片更新为“正在处理”或最终完成态。
 *
 * @param {AbortSignal} ctx 调用取消信号。
 * @param {Object} item 交互事件对象（`domain.BotInteraction`）。
 * @param {string} result 处理结果文本。
 * @param {boolean} finish 是否为终态更新。
 * @returns {void} 无返回值；请求失败时抛出错误。
 */
function updateActionCard(ctx, item, result, finish) {
  const state = this.streamState(item.ID);
  if (state.finished) {
    return;
  }
  const card = handledCard(item.CardTaskID, "正在处理，请稍候");
  if (finish) {
    let title = "操作未完成";
    if ((result ?? "").includes("操作已完成")) {
      title = "操作已完成";
    } else if ((result ?? "").includes("过期")) {
      title = "提醒已失效";
    }
    card.main_title = { title, desc: cardText(result, 30) };
    card.sub_title_text = cardText(result, 112);
    card.button_list = [{ text: title, key: "handled", style: 4 }];
  }
  this.request(ctx, "aibot_respond_update_msg", item.RequestID, {
    response_type: "update_template_card",
    template_card: card,
  });
  state.finished = finish;
}

/**
 * 根据按钮数量生成合适长度的中文标签（超过 2 个按钮时使用短标签以适配三列布局）。
 *
 * @param {Array<Record<string, any>>} actions 原始动作数组。
 * @returns {[Array<Record<string, any>>, null]} `[buttons, menu]` 元组。
 */
function notificationCardActions(actions) {
  let labels = {
    approve: "通过并继续",
    retry: "重新执行",
    reject: "返工",
    pass: "手动通过",
    resume: "继续运行",
    decline: "不再重试",
  };
  if (actions.length > 2) {
    labels = {
      approve: "通过",
      retry: "重试",
      reject: "返工",
      pass: "放行",
      resume: "继续",
      decline: "不重试",
    };
  }
  const buttons = [];
  for (const action of actions) {
    const key = typeof action.key === "string" ? action.key : "";
    let text = labels[key] ?? "";
    if (text === "") {
      text = typeof action.text === "string" ? action.text : "";
    }
    const button = Object.assign({}, action, { text });
    buttons.push(button);
  }
  return [buttons, null];
}

/**
 * 查找指定节点配置的返工目标节点名称。
 *
 * @param {Object} run 运行状态对象（`domain.Run`）。
 * @param {string} nodeID 当前节点 ID。
 * @returns {string} 返工目标节点名称；未配置时返回空字符串。
 */
function cardReworkTarget(run, nodeID) {
  const [node, ok] = snapshotNode(run, nodeID);
  if (!ok || node.RejectTo === "") {
    return "";
  }
  const [target, targetOK] = snapshotNode(run, node.RejectTo);
  if (targetOK) {
    return target.Name;
  }
  return "";
}

/**
 * 从运行冻结的工作流快照中按 ID 查找节点定义。
 *
 * @param {Object} run 运行状态对象（`domain.Run`）。
 * @param {string} id 节点 ID。
 * @returns {[WorkflowNode, boolean]} `[node, found]` 元组。
 */
function snapshotNode(run, id) {
  for (const node of (run.WorkflowSnapshot && run.WorkflowSnapshot.Nodes) ?? []) {
    if (node.ID === id) {
      return [node, true];
    }
  }
  return [new WorkflowNode(), false];
}

/**
 * 将本文件的跨文件方法挂载到 `Service.prototype` 与 `socket.prototype`。
 *
 * @param {Function} ServiceClass `botinteraction.Service` 构造函数。
 * @param {Function} SocketClass `botinteraction.socket` 构造函数。
 * @returns {void} 无返回值。
 */
function attachCardMethods(ServiceClass, SocketClass) {
  ServiceClass.prototype.QueueNotificationCard = QueueNotificationCard;
  ServiceClass.prototype.NotificationCardTask = NotificationCardTask;
  SocketClass.prototype.updateActionCard = updateActionCard;
}

module.exports = {
  ErrCardExpired,
  ActionsForDelivery,
  attachCardMethods,
};
