"use strict";

/**
 * @file internal/runtime/provider_mock.js
 * @description 对应 Go 源文件 `internal/runtime/provider_mock.go`。
 * 实现本地模拟执行器 Provider（`mock`），用于在不调用真实模型的前提下分阶段推送进度遥测事件，
 * 并生成常规模拟输出或通知卡片模拟 JSON 输出。
 *
 * Go -> JS 语法与结构差异说明：
 * - `mockProvider` 单嵌入 `baseProvider`，按规范使用 ES 类继承 `extends baseProvider`。
 * - `RunBuiltin` 包含 Go `select` 监听 `ctx.Done()` 与 `time.After(240ms)`，按并发转换规范译为 `async` 方法并配合 `AbortSignal` 与定时器。
 * - Go 多返回值 `(string, bool, error)` 按规范译为成功返回 `[string, boolean]`、取消或失败时抛出 `Error`。
 */

const { TelemetryEvent } = require("../domain/run.js");
const { AINotificationContent } = require("../domain/notification_template.js");
const { baseProvider } = require("./provider.js");
const { makeProtocolAdapter, protocolGeneric } = require("./protocol.js");

/**
 * 本地模拟执行器 Provider。
 * 对应 Go `mockProvider`。
 */
class mockProvider extends baseProvider {
  /**
   * 构造模拟执行器 Provider 实例。
   *
   * @param {object} [init={}] - 透传给 `baseProvider` 的初始化字段。
   */
  constructor(init = {}) {
    super(init);
  }

  /**
   * 返回当前 Provider 的执行器类型标识 `"mock"`。
   *
   * @returns {string} 固定返回 `"mock"`。
   */
  Kind() {
    return "mock";
  }

  /**
   * 创建模拟执行器使用的通用 JSON 协议适配器。
   *
   * @param {object} ex - 执行器定义（`domain.ExecutorDefinition`）。
   * @param {((event: object) => void) | null} sink - 遥测事件接收回调。
   * @returns {object} 协议适配器实例（`protocolAdapter`）。
   */
  Protocol(ex, sink) {
    return makeProtocolAdapter(ex, sink, protocolGeneric, "generic-json-v1");
  }

  /**
   * 内置模拟执行：每隔 240ms 上报一次生命周期进度事件（可被 `signal` 中断），
   * 最后根据提示词内容返回通知块模拟结果或常规完成文本。
   *
   * @param {AbortSignal | null} signal - 取消信号（对应 Go `context.Context`）。
   * @param {object} agent - Agent 定义（`domain.AgentDefinition`）。
   * @param {string} prompt - 节点提示词正文。
   * @param {((event: object) => void) | null} sink - 遥测事件接收回调。
   * @returns {Promise<[string, boolean]>} 返回 `[模拟输出文本, true]`；取消时抛出 `Error`。
   */
  async RunBuiltin(signal, agent, prompt, sink) {
    const sessionID = "mock-" + agent.ID;
    for (const msg of ["读取 Agent 定义与技能清单", "分析任务和约束", "生成结果并提交验证"]) {
      await new Promise((resolve, reject) => {
        if (signal && signal.aborted) {
          reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "context canceled")));
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "context canceled")));
        };
        const timer = setTimeout(() => {
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
          resolve();
        }, 240);
        if (signal) {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      });
      if (sink != null) {
        sink(
          new TelemetryEvent({
            Category: "lifecycle",
            Name: "agent.progress",
            Phase: "progress",
            Provider: "mock",
            SessionID: sessionID,
            Message: msg,
          })
        );
      }
    }
    if ((prompt ?? "").includes("# 分享通知内容")) {
      const content = JSON.stringify(
        new AINotificationContent({
          Title: "本地通知模拟结果",
          Summary: "模拟节点已执行；未调用真实模型。",
          Body: "这是本地模拟执行结果，用于验证消息结构、人工确认和 Bot 通知联动。实际任务状态以平台显示为准。",
          Simulated: true,
        })
      );
      return [agent.Name + "已完成模拟执行。\n\n```notification\n" + content + "\n```", true];
    }
    return [`${agent.Name} 已完成任务：${prompt}`, true];
  }
}

module.exports = {
  mockProvider,
};
