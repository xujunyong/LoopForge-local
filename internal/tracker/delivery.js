// delivery.js —— 对应 Go 文件：internal/tracker/delivery.go
//
// 文件作用与职责边界：
// 保留兼容方法 `Service.prototype.EnrichDeliveryMRStates`（MR 状态已持久化在 `mr_delivery_states`
// 并由 `StartMRStateSync` 刷新，此处仅对每条交付分析记录执行最终规范化）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(s *Service)` 跨文件方法挂载在 `Service.prototype` 上。

"use strict";

const { FinalizeAnalyticsDelivery } = require("../domain/mr.js");
const { Service } = require("./service.js");

/**
 * 兼容旧调用方：对交付分析列表逐项执行 `FinalizeAnalyticsDelivery` 收尾规范化。
 * 使用场景：分析视图补齐交付记录衍生状态时调用。
 *
 * @param {Array<Object>} items 交付分析记录数组（`[]domain.AnalyticsDelivery`）。
 * @returns {void} 无返回值。
 */
Service.prototype.EnrichDeliveryMRStates = function EnrichDeliveryMRStates(items) {
  for (let i = 0; i < (items ?? []).length; i++) {
    FinalizeAnalyticsDelivery(items[i]);
  }
};

module.exports = {};
