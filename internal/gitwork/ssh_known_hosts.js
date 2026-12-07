// ssh_known_hosts.js —— 对应 Go 文件：internal/gitwork/ssh_known_hosts.go
//
// 文件作用与职责边界：
// 负责管理 Git SSH known_hosts 主机信任条目的上下文注入、平台登记快照读取、
// 环境变量文件与内置默认公钥的合并解析，以及面向远程 Runner 下发的主机公钥筛选与体积限制校验。
//
// Go 与 JS 语法差异说明：
// - Go 的 `context.WithValue` / `ctx.Value` 在 JS 中以 `WeakMap` 绑定在上下文对象（`AbortSignal` 或包装对象）上表达；
// - Go 的 `map[string]struct{}` 与 `map[string]sshHostPins` 统一译为普通对象 `{}`；
// - Go 的 `([]byte, error)` 译为成功返回 `Buffer`、失败 `throw Error`；
// - 第三方包 `golang.org/x/crypto/ssh` 与 `golang.org/x/crypto/ssh/knownhosts` 保留原始包路径 `require`。

"use strict";

const fs = require("node:fs");

const { GitSSHKnownHosts, RunnerSSHKnownHostsWireLimit } = require("../domain/runner_workspace.js");
const ssh = require("golang.org/x/crypto/ssh"); // 对应 Go 第三方包 golang.org/x/crypto/ssh
const knownhosts = require("golang.org/x/crypto/ssh/knownhosts"); // 对应 Go 第三方包 golang.org/x/crypto/ssh/knownhosts
const { SSHHostScope } = require("./ssh_remote.js");

const sshKnownHostsContextValues = new WeakMap();
const sshKnownHostsLookupContextValues = new WeakMap();

/**
 * 单个 SSH 主机端点对应的信任公钥与吊销记录集合（对应 Go `sshHostPins` 结构体）。
 */
class sshHostPins {
  /**
   * 创建主机公钥与吊销集合对象，按 Go 零值初始化字段。
   *
   * @param {Partial<sshHostPins>} [init={}] 可选初始字段值。
   * @returns {sshHostPins} 新的 `sshHostPins` 实例。
   */
  constructor(init = {}) {
    this.keys = init.keys ?? Buffer.alloc(0);
    this.revocations = init.revocations ?? Buffer.alloc(0);
  }
}

/**
 * 将平台受管 SSH known_hosts 查询回调注入上下文；若上下文中已存在查询器则保持原值不变。
 * 使用场景：平台侧处理需要查询数据库 Git 主机信任注册表的请求时装配上下文。
 *
 * @param {Object} ctx 上下文对象（`AbortSignal` 或上下文包装对象）。
 * @param {function(Object, string[]): Buffer | null} lookup 平台受管 known_hosts 查询函数。
 * @returns {Object} 带有查询回调绑定的上下文对象。
 */
function WithSSHKnownHostsLookup(ctx, lookup) {
  if (lookup == null || (ctx != null && sshKnownHostsLookupContextValues.get(ctx) != null)) {
    return ctx;
  }
  const child = Object.create(ctx ?? null);
  sshKnownHostsLookupContextValues.set(child, lookup);
  if (ctx != null && sshKnownHostsContextValues.has(ctx)) {
    sshKnownHostsContextValues.set(child, sshKnownHostsContextValues.get(ctx));
  }
  return child;
}

/**
 * 预先拉取受管主机公钥快照并替换上下文中的查询器，避免工作区编辑器在打开终端时长时间持有数据库事务。
 * 使用场景：打开工作区终端或提前固定本次操作可见的平台主机信任列表。
 *
 * @param {Object} ctx 上下文对象。
 * @param {...Object.<string, string>} keySets 一组映射表，键为克隆地址或 `host:port`，值为私钥内容。
 * @returns {Object} 绑定了静态快照查询函数的上下文对象。
 */
function SnapshotSSHKnownHostsLookup(ctx, ...keySets) {
  const lookup = ctx != null ? sshKnownHostsLookupContextValues.get(ctx) : null;
  const scopes = sshKnownHostScopes(keySets);
  if (lookup == null || scopes.length === 0) {
    return ctx;
  }
  let entries = null;
  let lookupErr = null;
  try {
    entries = lookup(ctx, scopes);
  } catch (err) {
    lookupErr = err;
  }
  const snapshot = () => {
    if (lookupErr != null) {
      throw lookupErr;
    }
    return entries;
  };
  const child = Object.create(ctx ?? null);
  sshKnownHostsLookupContextValues.set(child, snapshot);
  if (ctx != null && sshKnownHostsContextValues.has(ctx)) {
    sshKnownHostsContextValues.set(child, sshKnownHostsContextValues.get(ctx));
  }
  return child;
}

/**
 * 将平台下发的 SSH known_hosts 负载绑定到上下文，供本次 Runner 请求的 Git 命令与沙箱凭据绑定使用。
 * 使用场景：Runner 收到任务下发后装配执行上下文。
 *
 * @param {Object} ctx 上下文对象。
 * @param {GitSSHKnownHosts | null} knownHosts 平台下发的 `domain.GitSSHKnownHosts` 对象。
 * @returns {Object} 绑定了 `knownHosts` 的上下文对象。
 */
function WithSSHKnownHosts(ctx, knownHosts) {
  if (knownHosts == null) {
    return ctx;
  }
  const child = Object.create(ctx ?? null);
  sshKnownHostsContextValues.set(child, knownHosts);
  if (ctx != null && sshKnownHostsLookupContextValues.has(ctx)) {
    sshKnownHostsLookupContextValues.set(child, sshKnownHostsLookupContextValues.get(ctx));
  }
  return child;
}

/**
 * 根据给定私钥集合筛选需随 Runner 任务下发的 SSH 主机公钥条目，并检查序列化体积上限。
 * 使用场景：平台向远程 Runner 派发包含 SSH 私钥的任务前组装 `domain.GitSSHKnownHosts`。
 *
 * @param {Object} ctx 上下文对象。
 * @param {...Object.<string, string>} keySets 一组映射表，键为克隆地址或 `host:port`，值为私钥文本。
 * @returns {GitSSHKnownHosts | null} 筛选结果对象；若无匹配或无有效作用域则返回 `null`。
 */
function SSHKnownHostsForKeys(ctx, ...keySets) {
  const scopes = sshKnownHostScopes(keySets);
  if (scopes.length === 0) {
    return null;
  }
  const endpoints = {};
  for (const scope of scopes) {
    endpoints[knownhosts.Normalize(scope)] = true;
  }
  let content;
  try {
    content = readConfiguredSSHKnownHosts(ctx, scopes);
  } catch {
    return new GitSSHKnownHosts({ ReadFailed: true });
  }
  const matches = matchingSSHKnownHosts(content, endpoints);
  const matchedEndpoints = Object.keys(matches).sort();
  if (matchedEndpoints.length === 0) {
    return null;
  }
  let entries = "";
  for (const endpoint of matchedEndpoints) {
    const pins = matches[endpoint];
    entries += pins.revocations.toString("utf8");
    entries += pins.keys.toString("utf8");
  }
  const pins = new GitSSHKnownHosts({ Entries: entries });
  const encoded = Buffer.from(JSON.stringify(pins), "utf8");
  const claimFieldPrefix = Buffer.byteLength(',"gitSshKnownHosts":', "utf8");
  if (encoded.length + claimFieldPrefix > RunnerSSHKnownHostsWireLimit) {
    return new GitSSHKnownHosts({ TooLarge: true });
  }
  return pins;
}

/**
 * 从多组私钥映射中提取非空私钥对应的去重、排序后的规范 `host:port` 作用域列表。
 * 使用场景：`SnapshotSSHKnownHostsLookup` 与 `SSHKnownHostsForKeys` 计算目标主机范围。
 *
 * @param {Array<Object.<string, string>>} keySets 私钥映射表数组。
 * @returns {string[]} 按字典序排序的去重 `host:port` 列表。
 */
function sshKnownHostScopes(keySets) {
  const scopes = {};
  for (const keys of keySets ?? []) {
    for (const [target, key] of Object.entries(keys ?? {})) {
      if ((key ?? "").trim() === "") {
        continue;
      }
      try {
        const endpoint = SSHHostScope(target);
        scopes[endpoint] = true;
      } catch {
        // 无法解析为 SSH 主机作用域的目标直接跳过。
      }
    }
  }
  return Object.keys(scopes).sort();
}

/**
 * 读取本地环境变量指定的 known_hosts 文件内容，并追加上下文中平台注册表返回的受管公钥条目。
 * 使用场景：组装本地与平台合并后的已知主机公钥原始字节内容。
 *
 * @param {Object} ctx 上下文对象。
 * @param {string[]} scopes 目标 `host:port` 作用域列表。
 * @returns {Buffer} 合并后的 known_hosts 原始字节内容。
 */
function readConfiguredSSHKnownHosts(ctx, scopes) {
  const { SSHKnownHostsEnv } = require("./ssh.js");
  let content = Buffer.alloc(0);
  const envPath = (process.env[SSHKnownHostsEnv] ?? "").trim();
  if (envPath !== "") {
    try {
      content = fs.readFileSync(envPath);
    } catch (err) {
      throw new Error(`无法读取 ${SSHKnownHostsEnv} 指定的主机密钥文件`, { cause: err });
    }
  }
  const lookup = ctx != null ? sshKnownHostsLookupContextValues.get(ctx) : null;
  if (lookup != null) {
    try {
      const managed = lookup(ctx, scopes);
      if (managed && managed.length > 0) {
        content = Buffer.concat([content, Buffer.from("\n", "utf8"), Buffer.from(managed)]);
      }
    } catch (err) {
      // 注册表仅提供正向信任公钥；发生异常时部署文件及其吊销条目仍保持权威。
      console.log(`read platform Git SSH host trust registry: ${err}`);
    }
  }
  return content;
}

/**
 * 综合平台下发、本地配置与内置默认 known_hosts，为目标 SSH 远端列表生成最终校验用 known_hosts 文件内容。
 * 使用场景：构造临时 SSH 配置前验证每个远端均已获信任并合并吊销记录。
 *
 * @param {Object} ctx 上下文对象。
 * @param {Array<Object>} remotes `SSHRemote` 远端列表。
 * @returns {Buffer} 可直接写入临时 known_hosts 文件的字节内容。
 */
function sshHostKeys(ctx, remotes) {
  const { SSHKnownHostsEnv, builtinKnownHosts } = require("./ssh.js");
  const scopes = [];
  const endpoints = {};
  for (const remote of remotes ?? []) {
    const scope = remote.Endpoint();
    scopes.push(scope);
    endpoints[knownhosts.Normalize(scope)] = true;
  }
  let platformEntries = Buffer.alloc(0);
  const platformObj = ctx != null ? sshKnownHostsContextValues.get(ctx) : null;
  if (platformObj != null) {
    if (platformObj.ReadFailed) {
      throw new Error(`无法读取平台 ${SSHKnownHostsEnv} 指定的主机密钥文件`);
    }
    if (platformObj.TooLarge) {
      throw new Error(`平台下发的 SSH 主机密钥超过大小上限，请检查平台设置和 ${SSHKnownHostsEnv}`);
    }
    platformEntries = Buffer.from(platformObj.Entries ?? "", "utf8");
  }
  const localEntries = readConfiguredSSHKnownHosts(ctx, scopes);
  const platform = matchingSSHKnownHosts(platformEntries, endpoints);
  const local = matchingSSHKnownHosts(localEntries, endpoints);
  const builtin = matchingSSHKnownHosts(Buffer.from(builtinKnownHosts, "utf8"), endpoints);
  const pinnedParts = [];
  const bundledParts = [];
  for (const endpoint of Object.keys(endpoints).sort()) {
    const platformPins = platform[endpoint] ?? new sshHostPins();
    const localPins = local[endpoint] ?? new sshHostPins();
    const defaults = builtin[endpoint] ?? new sshHostPins();
    // 若平台为该端点提供了信任公钥则优先采用；本地与平台的吊销条目始终同时生效。
    pinnedParts.push(localPins.revocations);
    pinnedParts.push(platformPins.revocations);
    let keys = platformPins.keys;
    if (keys.length === 0) {
      keys = localPins.keys;
    }
    if (keys.length === 0 && defaults.keys.length === 0) {
      throw new Error(
        `SSH 主机 ${endpoint} 未获信任。请平台管理员在「平台管理 → Git 主机信任」核验并登记公钥，部署也可通过 ${SSHKnownHostsEnv} 配置`
      );
    }
    pinnedParts.push(keys);
    bundledParts.push(defaults.revocations);
    bundledParts.push(defaults.keys);
  }
  return Buffer.concat([...pinnedParts, ...bundledParts]);
}

/**
 * 从原始 known_hosts 内容中按行解析并筛选命中 `endpoints` 的主机公钥与 `@revoked` / `@cert-authority` 条目。
 * 使用场景：`SSHKnownHostsForKeys` 与 `sshHostKeys` 解析各来源主机密钥。
 *
 * @param {Buffer} content known_hosts 原始字节内容。
 * @param {Object.<string, boolean>} endpoints 目标规范化端点集合（键为小写 `knownhosts.Normalize` 结果）。
 * @returns {Object.<string, sshHostPins>} 按端点分组的公钥与吊销记录映射表。
 */
function matchingSSHKnownHosts(content, endpoints) {
  const matches = {};
  const text = Buffer.from(content ?? "").toString("utf8");
  for (const rawLine of text.split("\n")) {
    let marker;
    let hosts;
    let key;
    try {
      [marker, hosts, key] = ssh.ParseKnownHosts(Buffer.from(rawLine, "utf8"));
    } catch {
      continue;
    }
    if (marker !== "" && marker !== "revoked" && marker !== "cert-authority") {
      continue;
    }
    for (let host of hosts ?? []) {
      host = host.toLowerCase();
      if (!endpoints[host]) {
        continue;
      }
      const pins = matches[host] ?? new sshHostPins();
      const authorized = Buffer.from(ssh.MarshalAuthorizedKey(key)).toString("utf8");
      if (marker === "revoked") {
        pins.revocations = Buffer.concat([pins.revocations, Buffer.from(`@revoked ${host} ${authorized}`, "utf8")]);
      } else {
        const prefix = marker === "cert-authority" ? "@cert-authority " : "";
        pins.keys = Buffer.concat([pins.keys, Buffer.from(`${prefix}${host} ${authorized}`, "utf8")]);
      }
      matches[host] = pins;
    }
  }
  return matches;
}

module.exports = {
  WithSSHKnownHostsLookup,
  SnapshotSSHKnownHostsLookup,
  WithSSHKnownHosts,
  SSHKnownHostsForKeys,
  sshHostKeys,
  sshKnownHostScopes,
  readConfiguredSSHKnownHosts,
  matchingSSHKnownHosts,
  sshHostPins,
};
