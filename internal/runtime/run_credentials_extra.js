"use strict";

/**
 * @file internal/runtime/run_credentials_extra.js
 * @description 对应 Go 源文件 `internal/runtime/run_credentials_extra.go`。
 * 提供部署扩展凭据源的注册与按用户合并查询机制，并校验节点的自定义环境变量凭据声明、
 * 向命令规格附加 `BindExtra` 凭据绑定。
 *
 * Go -> JS 语法与结构差异说明：
 * - 单线程 JS 不需要 `sync.RWMutex`，直接操作模块级数组 `extraCredentialSources`。
 */

const { CommandSpec, BindExtra } = require("./runtime.js"); // 待翻译

/**
 * 已注册的扩展凭据来源回调列表。
 * 每个回调签名为 `(userID: number) => Record<string, string>`，仅从本地存储读取，不得发起网络请求。
 */
const extraCredentialSources = [];

/**
 * 注册一个扩展运行凭据来源，供组装任务运行凭据时查询。
 * 通常在进程启动阶段调用，并在进程生命周期内保持不变。
 *
 * @param {((userID: number) => Record<string, string>) | null} src - 扩展凭据来源函数。
 * @returns {void} 无返回值。
 */
function RegisterExtraCredentialSource(src) {
  if (src == null) {
    return;
  }
  extraCredentialSources.push(src);
}

/**
 * 合并所有已注册扩展凭据源为指定用户返回的凭据映射表；键冲突时后注册的来源覆盖前者。
 * 若未注册任何来源则返回 `null`，保持开源路径零分配。
 *
 * @param {number} userID - 目标用户 ID。
 * @returns {Record<string, string> | null} 合并后的凭据名到密钥映射表，无注册来源时返回 `null`。
 */
function ExtraRunCredentials(userID) {
  const sources = extraCredentialSources.slice();
  if (sources.length === 0) {
    return null;
  }
  const merged = {};
  for (const src of sources) {
    if (src == null) {
      continue;
    }
    const entries = src(userID);
    if (entries != null) {
      for (const [name, secret] of Object.entries(entries)) {
        merged[name] = secret;
      }
    }
  }
  return merged;
}

/**
 * 检查 `env`（环境变量名 -> 凭据类型）所声明的凭据在 `extra` 中缺失或为空的项，
 * 返回按字典序排序的缺失凭据类型列表，便于调用方提前明确报错。
 *
 * @param {Record<string, string> | null} env - 节点声明的环境变量到凭据类型映射表。
 * @param {Record<string, string> | null} extra - 用户已配置的扩展凭据映射表。
 * @returns {string[]} 按字典序排序的缺失凭据类型数组。
 */
function MissingExtraCredentialKinds(env, extra) {
  const missing = [];
  for (const rawKind of Object.values(env ?? {})) {
    const kind = (rawKind ?? "").trim();
    if (kind === "") {
      continue;
    }
    const secret = extra != null ? extra[kind] : "";
    if ((secret ?? "").trim() === "") {
      missing.push(kind);
    }
  }
  missing.sort();
  return missing;
}

/**
 * 将节点的 `CredentialEnv` 声明应用到命令规格上：若责任人未配置任一声明凭据则直接抛错，
 * 否则追加 `BindExtra` 凭据绑定并记录环境变量映射表。
 * 供引擎脚本/校验路径及工作区准备回放共用。
 *
 * @param {CommandSpec} spec - 原始命令规格。
 * @param {Record<string, string> | null} credentialEnv - 环境变量名到凭据类型的映射表。
 * @param {object} credentials - 当前运行的凭据集合（`RunCredentials`）。
 * @returns {CommandSpec} 附带扩展凭据绑定的新命令规格；缺少必需凭据时抛出 `Error`。
 */
function CommandSpecWithCredentialEnv(spec, credentialEnv, credentials) {
  if (credentialEnv == null || Object.keys(credentialEnv).length === 0) {
    return spec;
  }
  const missing = MissingExtraCredentialKinds(credentialEnv, credentials.Extra);
  if (missing.length > 0) {
    throw new Error(`需求责任人未配置凭证 ${missing.join("、")}，请先在个人配置中保存`);
  }
  const updated = new CommandSpec(spec);
  updated.CredentialBindings = [...(spec.CredentialBindings ?? []), BindExtra];
  updated.ExtraCredentialEnv = credentialEnv;
  return updated;
}

module.exports = {
  RegisterExtraCredentialSource,
  ExtraRunCredentials,
  MissingExtraCredentialKinds,
  CommandSpecWithCredentialEnv,
};
