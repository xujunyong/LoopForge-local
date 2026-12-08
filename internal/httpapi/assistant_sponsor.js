"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_sponsor.go
 * 职责边界：支持未配置个人 CodeBuddy API Key 的用户借用平台共享赞助 Key 进行对话，
 * 限定仅使用管理员允许的模型集合，并提供聊天/轮次模型目录的赞助裁剪与刷新逻辑。
 */

const { User } = require("../domain/user.js");
const {
  CodeBuddySponsorLoginEnv,
  SponsoredCodeBuddyModel,
  SharedCodeBuddyKey,
} = require("../repo/codebuddy_sponsor.js");
const {
  assistantModelCatalog,
  assistantChatCatalog,
  withCodeBuddyPersonalModels,
  refreshOfficialCodeBuddyModels,
  assistantListedModel,
} = require("./assistant_models.js");

const assistantSponsorLoginEnv = CodeBuddySponsorLoginEnv;
const assistantSponsoredModel = SponsoredCodeBuddyModel;

/**
 * 构造未配置个人 CodeBuddy API Key 时选择非允许模型的中文拒绝提示。
 * @param {string[]} models 平台管理员允许的模型列表。
 * @returns {string} 提示文案。
 */
function errAssistantSponsoredModel(models) {
  return `未配置个人 CodeBuddy API Key 时只能使用平台管理员允许的模型（${(models || []).join("、")}）。要使用其他模型，请先在个人配置中配置自己的 CodeBuddy API Key`;
}

/**
 * 读取平台配置的共享 CodeBuddy Key。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @returns {[SharedCodeBuddyKey, boolean]} [共享 Key 对象, 是否已配置]。
 */
function assistantSharedKey() {
  if (!this || !this.deps || !this.repo) {
    return [new SharedCodeBuddyKey(), false];
  }
  return this.repo.SharedCodeBuddyKey();
}

/**
 * 解析本轮对话实际使用的 CodeBuddy 身份：有个人 Key 原样返回，否则借用平台共享 Key 与环境。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} user 当前用户对象（domain.User）。
 * @returns {[User, string[]|null, boolean]} [生效用户对象, 允许的共享模型列表或 null, 是否可用]。
 */
function assistantChatUser(user) {
  if (user && (user.CodeBuddyAPIKey || "").trim() !== "") {
    return [user, null, true];
  }
  const [key, found] = this.assistantSharedKey();
  if (!found || (key.SponsorID !== 0 && key.SponsorID === user.ID)) {
    return [user, null, false];
  }
  const next = new User({
    ...user,
    CodeBuddyAPIKey: key.APIKey,
    CodeBuddyBaseURL: "",
    CodeBuddyInternetEnvironment: key.InternetEnvironment,
    CodeBuddyModels: null,
  });
  return [next, key.Models, true];
}

/**
 * 在共享 Key 允许的模型列表中校验并解析请求的模型（空值回退为首个允许模型）。
 * @param {string[]} shared 允许的模型列表。
 * @param {string} requested 请求的模型 ID。
 * @returns {[string, boolean]} [生效模型 ID, 是否允许]。
 */
function assistantSponsoredModelFor(shared, requested) {
  return new SharedCodeBuddyKey({ Models: shared }).Model(requested);
}

/**
 * 判断指定用户存储记录中是否未配置个人 CodeBuddy API Key（即使用共享 Key）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} user 用户对象。
 * @returns {boolean} 是否使用共享 Key。
 */
function usesSharedKey(user) {
  if (!this || !this.deps || !this.repo || !user || user.ID <= 0) {
    return false;
  }
  const [stored, ok] = this.repo.User(user.ID);
  return ok && (stored.CodeBuddyAPIKey || "").trim() === "";
}

/**
 * 返回指定用户当前对话可见的 CodeBuddy 模型目录（共享 Key 仅保留允许模型，个人 Key 保留个人环境目录）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} user 用户对象。
 * @returns {assistantModelCatalog} 模型目录。
 */
function chatCatalog(ctx, user) {
  const [key, shared] = this.assistantSharedKey();
  if (!shared || !this.usesSharedKey(user)) {
    return withCodeBuddyPersonalModels(ctx, assistantChatCatalog(user.CodeBuddyInternetEnvironment, user.CodeBuddyAPIKey, null), user);
  }
  return restrictAssistantCatalog(assistantChatCatalog(user.CodeBuddyInternetEnvironment, user.CodeBuddyAPIKey, key.Models), key.Models);
}

/**
 * 为单次请求获取模型目录；若目标模型未命中内存缓存，则触发一次官方模型列表刷新后再判定。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {AbortSignal|object} ctx 上下文。
 * @param {object} user 用户对象。
 * @param {string} model 目标模型 ID。
 * @returns {assistantModelCatalog} 模型目录。
 */
function turnCatalog(ctx, user, model) {
  let catalog = this.chatCatalog(ctx, user);
  model = (model || "").trim();
  if (model === "" || assistantCatalogLists(catalog, model)) {
    return catalog;
  }
  refreshOfficialCodeBuddyModels(ctx, user);
  catalog = this.chatCatalog(ctx, user);
  if (!assistantCatalogLists(catalog, model)) {
    console.log(`assistant model ${JSON.stringify(model)} is not offered to user ${user.ID} after catalog refresh`);
  }
  return catalog;
}

/**
 * 判断模型目录中是否包含指定 ID 的模型。
 * @param {assistantModelCatalog} catalog 模型目录。
 * @param {string} id 模型 ID。
 * @returns {boolean} 是否包含。
 */
function assistantCatalogLists(catalog, id) {
  return (catalog && catalog.Models || []).some((model) => model.ID === id);
}

/**
 * 按允许列表顺序裁剪模型目录，并将首个允许模型设为默认。
 * @param {assistantModelCatalog} catalog 原始模型目录。
 * @param {string[]} allowed 允许的模型 ID 列表。
 * @returns {assistantModelCatalog} 裁剪后的模型目录。
 */
function restrictAssistantCatalog(catalog, allowed) {
  const byID = {};
  for (const model of (catalog && catalog.Models) || []) {
    byID[model.ID] = model;
  }
  const restricted = new assistantModelCatalog({
    SponsoredModel: catalog.SponsoredModel,
    SponsoredModels: catalog.SponsoredModels,
    Models: [],
  });
  for (const id of allowed || []) {
    const model = byID[id] || assistantListedModel(id, id, "");
    restricted.Models.push(model);
  }
  if (allowed && allowed.length > 0) {
    restricted.Default = allowed[0];
  }
  return restricted;
}

/**
 * 将共享赞助 Key 与目录方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantSponsorMethods(HandlersClass) {
  HandlersClass.prototype.assistantSharedKey = assistantSharedKey;
  HandlersClass.prototype.assistantChatUser = assistantChatUser;
  HandlersClass.prototype.usesSharedKey = usesSharedKey;
  HandlersClass.prototype.chatCatalog = chatCatalog;
  HandlersClass.prototype.turnCatalog = turnCatalog;
}

module.exports = {
  assistantSponsorLoginEnv,
  assistantSponsoredModel,
  errAssistantSponsoredModel,
  assistantSponsoredModelFor,
  assistantCatalogLists,
  restrictAssistantCatalog,
  attachAssistantSponsorMethods,
};
