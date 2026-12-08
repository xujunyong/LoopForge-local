"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_schedule_assets.go
 * 职责边界：管理共享定时任务执行期间由调度器注入的受限资产授权上下文（scheduledAssets），
 * 校验跨项目引用授权有效性并放行版本声明的只读角色/SOP 查询。
 */

const { SharedScheduleVersion } = require("../domain/schedule.js");

const scheduledAssetsKey = Symbol("scheduledAssetsKey");

/**
 * 共享定时任务执行期间的资产授权上下文（仅由调度器注入）。
 */
class scheduledAssets {
  /**
   * 构造授权上下文对象。
   * @param {object} [init={}] 初始字段（ProjectID、Version）。
   */
  constructor(init = {}) {
    this.ProjectID = init.ProjectID || "";
    this.Version = init.Version || new SharedScheduleVersion();
  }
}

/**
 * 从上下文中提取共享定时任务资产授权对象，不存在时返回零值对象。
 * @param {object|null} ctx 上下文。
 * @returns {scheduledAssets} 资产授权对象。
 */
function scheduledAssetsFrom(ctx) {
  if (!ctx || !ctx[scheduledAssetsKey]) {
    return new scheduledAssets();
  }
  return ctx[scheduledAssetsKey];
}

/**
 * 判断两组定时任务引用列表是否按顺序包含完全相同的 Type 与 ID。
 * @param {object[]} a 引用列表 A。
 * @param {object[]} b 引用列表 B。
 * @returns {boolean} 是否完全一致。
 */
function sameScheduleReferenceIDs(a, b) {
  const listA = a || [];
  const listB = b || [];
  if (listA.length !== listB.length) {
    return false;
  }
  for (let i = 0; i < listA.length; i++) {
    if (listA[i].Type !== listB[i].Type || listA[i].ID !== listB[i].ID) {
      return false;
    }
  }
  return true;
}

/**
 * 校验当前上下文中携带的共享定时任务资产授权是否归属当前项目且所有引用资产仍有效。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object|null} ctx 上下文。
 * @param {string} projectID 当前项目 ID。
 * @returns {void} 无返回值；授权无效时抛出错误。
 */
function validateScheduledAssets(ctx, projectID) {
  const scope = scheduledAssetsFrom(ctx);
  if (!scope.Version || scope.Version.ID === "") {
    return;
  }
  if (scope.ProjectID !== projectID) {
    throw new Error("共享任务引用授权不属于当前项目");
  }
  this.repo.ValidateSharedScheduleAssets(scope.Version);
}

/**
 * 判断某次只读工具调用（agents_get / workflows_get）是否被当前共享定时任务版本授权放行。
 * @param {object|null} ctx 上下文。
 * @param {string} projectID 当前项目 ID。
 * @param {string} operation 平台操作名。
 * @param {string} id 目标资产 ID。
 * @returns {boolean} 是否放行。
 */
function scheduledAssetRead(ctx, projectID, operation, id) {
  const scope = scheduledAssetsFrom(ctx);
  if (scope.ProjectID !== projectID || !scope.Version || scope.Version.ID === "") {
    return false;
  }
  const map = { agents_get: "agent", workflows_get: "sop" };
  const typ = map[operation] || "";
  return typ !== "" && scope.Version.HasAsset(typ, id);
}

/**
 * 将共享定时任务资产校验方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantScheduleAssetsMethods(HandlersClass) {
  HandlersClass.prototype.validateScheduledAssets = validateScheduledAssets;
}

module.exports = {
  scheduledAssets,
  scheduledAssetsKey,
  scheduledAssetsFrom,
  sameScheduleReferenceIDs,
  scheduledAssetRead,
  attachAssistantScheduleAssetsMethods,
};
