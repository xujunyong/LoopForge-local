/**
 * @file internal/gitwork/ssh.js
 * @description 对应 Go 源文件：internal/gitwork/ssh.go
 * 作用与职责边界：负责 Git SSH 私钥规范化与校验、内置 GitHub 主机密钥固定表、
 * 按仓库地址或主机端口创建隔离的临时 SSH 会话与内存型 SSH Agent（磁盘仅放 Unix Socket 与公开文件）、
 * 构造 `GIT_SSH_COMMAND` 与 `GIT_CONFIG_*` 环境变量，以及上下文级 SSH 密钥与远程地址传递。
 * 语法差异说明：
 * - 第三方 Go 包 `golang.org/x/crypto/ssh`、`ssh/agent`、`ssh/knownhosts` 直接保留 `require(...)` 形状，不编造实现。
 * - 为避免与同包 `ssh_known_hosts.js`（引用本文件 `builtinKnownHosts`）循环依赖，在 `startSSHSession` 内延迟 `require("./ssh_known_hosts.js")`。
 * - Go 的 `context.WithValue` 译为按上下文对象存取的 `WeakMap`；`serveSSHAgent` 中的 `map[net.Conn]bool` 键为对象，使用 `Map` 并省略 `sync.Mutex`。
 * - Go 的 `goroutine`（`serveSSHAgent` 监听连接与服务连接）以 Node `net.Server` 的 `connection` 事件回调表达。
 */

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const ssh = require("golang.org/x/crypto/ssh");
const agent = require("golang.org/x/crypto/ssh/agent");
const knownhosts = require("golang.org/x/crypto/ssh/knownhosts");
const { ParseSSHRemote, SSHRemote } = require("./ssh_remote.js"); // 对应 Go 同包 ssh_remote.go

const SSHKnownHostsEnv = "AGENTFLOW_GIT_SSH_KNOWN_HOSTS";

const SSHKeyHint = "请到「个人配置 → Git SSH 密钥」为该 SSH 主机添加私钥，并在代码托管平台为对应公钥授予仓库权限";

const ErrSSHKeyRequired = new Error("未配置 Git SSH 密钥。" + SSHKeyHint);

/**
 * 规范化并校验用户提供的 Git SSH 私钥（统一换行、限制最大 16 KiB、验证可解析且无口令）。
 * 使用场景：保存或使用用户配置的 Git SSH 私钥前调用。
 *
 * @param {string} value - 原始私钥文本。
 * @returns {string} 规范化后的私钥文本（末尾带换行符）；格式无效或超限时抛出异常。
 */
function NormalizeSSHPrivateKey(value) {
  value = value.trim().replaceAll("\r\n", "\n") + "\n";
  if (Buffer.byteLength(value, "utf8") > (16 << 10)) {
    throw new Error("Git SSH 私钥不能超过 16 KiB");
  }
  parseSSHIdentity(value);
  return value;
}

/**
 * 解析无口令 OpenSSH/PEM 私钥，返回原始密钥对象与对应的 `ssh.Signer`。
 * 使用场景：由 `NormalizeSSHPrivateKey` 与 `startSSHSession` 装载密钥到内存代理时调用。
 *
 * @param {string} value - 私钥文本内容。
 * @returns {[any, object]} `[key, signer]` 元组；为空、需要口令或格式无效时抛出异常。
 */
function parseSSHIdentity(value) {
  if (value.trim() === "") {
    throw ErrSSHKeyRequired;
  }
  let key;
  try {
    key = ssh.ParseRawPrivateKey(Buffer.from(value, "utf8"));
  } catch (err) {
    if (err && (err instanceof ssh.PassphraseMissingError || err.name === "PassphraseMissingError")) {
      throw new Error("Git SSH 密钥需要口令，无法用于无人值守；请使用单独生成的无口令部署密钥");
    }
    throw new Error("Git SSH 私钥格式无效，请粘贴完整的 OpenSSH 或 PEM 私钥");
  }
  try {
    const signer = ssh.NewSignerFromKey(key);
    return [key, signer];
  } catch {
    throw new Error("Git SSH 私钥格式无效，请粘贴完整的 OpenSSH 或 PEM 私钥");
  }
}

// builtinKnownHosts 固定 GitHub 公开的 SSH 主机密钥（覆盖 github.com:22 与 ssh.github.com:443）。
// 其他主机仍需通过 AGENTFLOW_GIT_SSH_KNOWN_HOSTS 配置，且该文件中的条目（含 @revoked）会一并生效。
const builtinKnownHosts = `github.com,[ssh.github.com]:443 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl
github.com,[ssh.github.com]:443 ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=
github.com,[ssh.github.com]:443 ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=
`;

/**
 * 将单个仓库远程地址（或主机）与其 SSH 别名、私钥和匹配主机名关联起来的绑定项。
 */
class sshBinding {
  /**
   * 构造 SSH 绑定项，未提供的字段按 Go 零值初始化。
   * 使用场景：由 `bindSSHRemotes` 或 `StartSSHHosts` 组装 SSH 会话配置时调用。
   *
   * @param {object} [init={}] - 可选初始字段（`remote`、`alias`、`key`、`match`）。
   * @returns {void} 无返回值。
   */
  constructor(init = {}) {
    this.remote = init.remote ?? new SSHRemote();
    this.alias = init.alias ?? "";
    this.key = init.key ?? "";
    // match 为调用 ssh 时匹配的主机名：URL 绑定时为空（使用 alias），主机绑定时为真实主机名。
    this.match = init.match ?? "";
  }

  /**
   * 返回 OpenSSH `Match originalhost` 使用的匹配主机名。
   * 使用场景：由 `startSSHSession` 生成临时 SSH `config` 文件时调用。
   *
   * @returns {string} 优先返回 `this.match`，为空时回退为 `this.alias`。
   */
  matchHost() {
    if (this.match !== "") {
      return this.match;
    }
    return this.alias;
  }
}

/**
 * 按 URL 排序顺序向 `environment` 追加每个仓库的 Git `url.<dest>.insteadOf` 重写规则，
 * 并返回已分配私钥的绑定列表与对应的远端描述列表。
 * 使用场景：由 `StartSSH` 在启动临时 SSH 会话前调用。
 *
 * @param {Record<string, string>} environment - 目标环境变量映射对象（会被就地写入 `GIT_CONFIG_*`）。
 * @param {Record<string, string>} keys - 仓库远程 URL 到私钥文本的映射对象。
 * @returns {[sshBinding[], SSHRemote[]]} `[bindings, remotes]` 元组；解析远程 URL 失败时抛出异常。
 */
function bindSSHRemotes(environment, keys) {
  const urls = Object.keys(keys).sort();
  const bindings = [];
  const remotes = [];
  let configCount = Number.parseInt(environment["GIT_CONFIG_COUNT"], 10);
  if (Number.isNaN(configCount)) {
    configCount = 0;
  }
  for (const raw of urls) {
    const remote = ParseSSHRemote(raw);
    let destination = raw;
    const key = keys[raw];
    if (key) {
      const sum = crypto.createHash("sha256").update(Buffer.from(remote.URL, "utf8")).digest();
      const alias = "lf-" + sum.subarray(0, 16).toString("hex");
      destination = remote.aliasURL(alias);
      bindings.push(new sshBinding({ remote, alias, key }));
      remotes.push(remote);
    }
    // 精确 URL 重写优先级高于旧版按主机的 HTTPS 重写，即使该仓库未分配私钥也会写入。
    const suffix = String(configCount);
    environment["GIT_CONFIG_KEY_" + suffix] = "url." + destination + ".insteadOf";
    environment["GIT_CONFIG_VALUE_" + suffix] = raw;
    configCount++;
  }
  environment["GIT_CONFIG_COUNT"] = String(configCount);
  return [bindings, remotes];
}

/**
 * 为每个仓库添加一条 Git URL 重写规则与对应的 OpenSSH 身份配置，并启动临时内存 SSH Agent。
 * 磁盘上仅存放 Unix Socket 与公开配置文件；`clientRoot` 为容器内对应 `root` 的挂载路径。
 * 使用场景：执行已知仓库列表的 Git 操作或为沙箱注入按仓库隔离的 SSH 凭据时调用。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {Record<string, string>} environment - 目标环境变量映射对象。
 * @param {Record<string, string>} keys - 仓库 URL 到私钥文本的映射对象。
 * @param {string} root - 宿主机创建临时会话目录的根目录（可为空，默认系统临时目录）。
 * @param {string} clientRoot - 客户端（如容器内）看到的对应挂载根目录（可为空）。
 * @returns {function(): void} 关闭 SSH Agent 并删除临时目录的幂等清理函数。
 */
function StartSSH(ctx, environment, keys, root, clientRoot) {
  if (!keys || Object.keys(keys).length === 0) {
    return () => {};
  }
  const [bindings, remotes] = bindSSHRemotes(environment, keys);
  return startSSHSession(ctx, environment, bindings, remotes, root, clientRoot);
}

/**
 * 为指定主机集合上的任意 SSH 仓库自动匹配对应私钥（无需提前知道具体仓库地址）。
 * 使用场景：沙箱内代理自主克隆某主机上的仓库时，使用请求者为该 `host:port` 配置的密钥。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {Record<string, string>} environment - 目标环境变量映射对象。
 * @param {Record<string, string>} keys - `"host:port"` 端点到私钥文本的映射对象。
 * @param {string} root - 宿主机创建临时会话目录的根目录（可为空）。
 * @param {string} clientRoot - 客户端看到的对应挂载根目录（可为空）。
 * @returns {function(): void} 关闭 SSH Agent 并删除临时目录的幂等清理函数。
 */
function StartSSHHosts(ctx, environment, keys, root, clientRoot) {
  const endpoints = [];
  for (const [endpoint, key] of Object.entries(keys || {})) {
    if (key.trim() !== "") {
      endpoints.push(endpoint);
    }
  }
  if (endpoints.length === 0) {
    return () => {};
  }
  endpoints.sort();
  const bindings = [];
  const remotes = [];
  for (const endpoint of endpoints) {
    let host = "";
    let port = "";
    if (endpoint.startsWith("[")) {
      const endBracket = endpoint.indexOf("]:");
      if (endBracket < 0) {
        throw new Error(`invalid Git SSH host ${JSON.stringify(endpoint)}`);
      }
      host = endpoint.slice(1, endBracket);
      port = endpoint.slice(endBracket + 2);
    } else {
      const colon = endpoint.lastIndexOf(":");
      if (colon < 0 || endpoint.indexOf(":") !== colon) {
        throw new Error(`invalid Git SSH host ${JSON.stringify(endpoint)}`);
      }
      host = endpoint.slice(0, colon);
      port = endpoint.slice(colon + 1);
    }
    const remote = new SSHRemote({ Host: host.toLowerCase(), Port: port });
    const sum = crypto.createHash("sha256").update(Buffer.from(remote.Endpoint(), "utf8")).digest();
    bindings.push(
      new sshBinding({
        remote,
        alias: "lf-" + sum.subarray(0, 16).toString("hex"),
        key: keys[endpoint],
        match: remote.Host,
      })
    );
    remotes.push(remote);
  }
  return startSSHSession(ctx, environment, bindings, remotes, root, clientRoot);
}

/**
 * 创建临时 SSH 会话目录、写出 `config`/`known_hosts`/公钥文件、启动内存型 SSH Agent，
 * 并向 `environment` 写入 `GIT_SSH_VARIANT` 与 `GIT_SSH_COMMAND`。
 * 使用场景：由 `StartSSH` 与 `StartSSHHosts` 共同调用的会话启动核心流程。
 *
 * @param {AbortSignal|null} ctx - 取消信号上下文。
 * @param {Record<string, string>} environment - 目标环境变量映射对象。
 * @param {sshBinding[]} bindings - SSH 绑定项列表。
 * @param {SSHRemote[]} remotes - 涉及的远端主机描述列表。
 * @param {string} root - 宿主机创建临时会话目录的根目录。
 * @param {string} clientRoot - 客户端看到的挂载根目录。
 * @returns {function(): void} 只执行一次的清理函数，停止 Agent 并删除临时目录。
 */
function startSSHSession(ctx, environment, bindings, remotes, root, clientRoot) {
  environment["GIT_SSH_VARIANT"] = "ssh";
  if (bindings.length === 0) {
    // 无可用密钥时保持终端可编辑，但禁止回退使用宿主机 SSH 身份。
    environment["GIT_SSH_COMMAND"] = `sh -c 'echo "未配置 Git SSH 密钥，请在个人配置中添加" >&2; exit 1' --`;
    return () => {};
  }
  const { sshHostKeys } = require("./ssh_known_hosts.js"); // 延迟引入以避免与 ssh_known_hosts.js 循环依赖
  const pinned = sshHostKeys(ctx, remotes);
  const keyring = agent.NewKeyring();
  const publicKeys = {};
  let config = "";
  for (const item of bindings) {
    const r = item.remote;
    if (!Object.prototype.hasOwnProperty.call(publicKeys, item.key)) {
      const [key, signer] = parseSSHIdentity(item.key);
      try {
        keyring.Add({ PrivateKey: key });
      } catch {
        throw new Error("无法将 Git SSH 密钥加载到临时代理");
      }
      publicKeys[item.key] = ssh.MarshalAuthorizedKey(signer.PublicKey());
    }
    // Match exec 仅展开数字端口；主机密钥按真实 endpoint（含自定义端口）校验。
    config +=
      `Match originalhost ${item.matchHost()} exec "test %p = ${r.Port}"\n` +
      `  HostName ${r.Host}\n` +
      `  HostKeyAlias ${knownhosts.Normalize(r.Endpoint())}\n` +
      `  ProxyCommand none\n` +
      `  IdentityAgent ./agent\n` +
      `  IdentityFile ./${item.alias}.pub\n` +
      `  UserKnownHostsFile ./known_hosts\n`;
  }
  config += `Host *
  ProxyCommand /bin/false
  IdentityAgent none
  UserKnownHostsFile /dev/null
  GlobalKnownHostsFile /dev/null
  StrictHostKeyChecking yes
  CheckHostIP no
  UpdateHostKeys no
  BatchMode yes
  PreferredAuthentications publickey
  IdentitiesOnly yes
  ForwardAgent no
  ClearAllForwardings yes
  ControlMaster no
  ConnectTimeout 15
`;
  const baseDir = root !== "" ? root : os.tmpdir();
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(baseDir, "lf-ssh-"));
  } catch (err) {
    throw new Error(`create Git SSH session: ${err.message}`);
  }
  const files = {
    config: Buffer.from(config, "utf8"),
    known_hosts: pinned,
  };
  for (const item of bindings) {
    files[item.alias + ".pub"] = publicKeys[item.key];
  }
  for (const [name, content] of Object.entries(files)) {
    try {
      fs.writeFileSync(path.join(dir, name), content, { mode: 0o600 });
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new Error(`write Git SSH session configuration: ${err.message}`);
    }
  }
  let listener;
  try {
    listener = listenSSHAgent(dir);
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`start Git SSH agent: ${err.message}`);
  }
  const stop = serveSSHAgent(listener, keyring);
  let clientDir = dir;
  if (clientRoot !== "") {
    clientDir = path.join(clientRoot, path.basename(dir));
  }
  environment["GIT_SSH_COMMAND"] = "cd " + shellQuote(clientDir) + " && exec ssh -F ./config";
  let cleaned = false;
  return () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
}

/**
 * 使用单引号安全转义 POSIX shell 参数字符串。
 * 使用场景：拼接 `GIT_SSH_COMMAND` 中的目录路径。
 *
 * @param {string} value - 原始字符串。
 * @returns {string} 经 POSIX 单引号包裹并转义后的字符串。
 */
function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/**
 * 在临时会话目录下创建 Unix Domain Socket 监听器；当路径长度接近系统上限（>= 100 字节）时，
 * 借助 `/tmp` 下的短符号链接完成绑定，实际套接字仍留在私有会话目录内。
 * 使用场景：由 `startSSHSession` 启动本地 SSH Agent 监听时调用。
 *
 * @param {string} dir - 临时 SSH 会话目录路径。
 * @returns {net.Server} 已开始监听 Unix Socket 的服务器实例。
 */
function listenSSHAgent(dir) {
  const socketPath = path.join(dir, "agent");
  if (Buffer.byteLength(socketPath, "utf8") < 100) {
    const server = net.createServer();
    server.listen(socketPath);
    return server;
  }
  // Unix 套接字路径存在较短的固定长度上限，通过短别名符号链接完成绑定。
  const alias = fs.mkdtempSync(path.join("/tmp", "lf-ssh-"));
  try {
    fs.symlinkSync(dir, path.join(alias, "d"));
    const server = net.createServer();
    server.listen(path.join(alias, "d", "agent"));
    return server;
  } finally {
    fs.rmSync(alias, { recursive: true, force: true });
  }
}

/**
 * 在监听套接字上持续接受 SSH Agent 客户端连接并委托 `agent.ServeAgent` 处理，返回停止函数。
 * 使用场景：由 `startSSHSession` 启动后台代理服务，并在会话结束时关闭所有连接与内存密钥环。
 *
 * @param {net.Server} listener - 已监听 Unix Socket 的服务器实例。
 * @param {object} keyring - `agent.Agent` 内存密钥环实例。
 * @returns {function(): void} 关闭监听器、断开所有活跃客户端连接并清空密钥环的停止函数。
 */
function serveSSHAgent(listener, keyring) {
  // clients 键为连接对象，对应 Go 的 map[net.Conn]bool；单线程 JS 省略 sync.Mutex。
  const clients = new Map();
  let closed = false;
  // 对应 Go 中后台 goroutine 循环 Accept 并为每条连接派生 goroutine 的结构。
  listener.on("connection", (conn) => {
    if (closed) {
      conn.destroy();
      return;
    }
    clients.set(conn, true);
    Promise.resolve()
      .then(() => agent.ServeAgent(keyring, conn))
      .catch(() => {})
      .finally(() => {
        conn.destroy();
        clients.delete(conn);
      });
  });
  return () => {
    try {
      listener.close();
    } catch {}
    closed = true;
    for (const conn of clients.keys()) {
      conn.destroy();
    }
    try {
      keyring.RemoveAll();
    } catch {}
  };
}

/**
 * Go 的 SSH 密钥上下文键占位类型。
 */
class sshKeysContext {}

/**
 * Go 的 SSH 远程地址上下文键占位类型。
 */
class sshRemoteContext {}

const sshKeysByCtx = new WeakMap();
const sshRemoteByCtx = new WeakMap();
const backgroundCtx = {};

/**
 * 将仓库/主机 SSH 私钥映射绑定到上下文中。
 * 使用场景：运行引擎在执行需要 SSH 鉴权的 Git 操作前注入密钥集合。
 *
 * @param {AbortSignal|object|null} ctx - 取消信号上下文。
 * @param {Record<string, string>} keys - 仓库 URL 或主机端点到私钥的映射对象。
 * @returns {AbortSignal|object} 携带 SSH 密钥映射的新上下文。
 */
function WithSSHKeys(ctx, keys) {
  const next = Object.create(ctx ?? backgroundCtx);
  sshKeysByCtx.set(next, keys);
  return next;
}

/**
 * 将当前操作使用的 SSH 远程地址绑定到上下文中。
 * 使用场景：标记上下文中的 Git 命令需要通过托管 SSH 会话鉴权。
 *
 * @param {AbortSignal|object|null} ctx - 取消信号上下文。
 * @param {string} remote - SSH 远端仓库地址。
 * @returns {AbortSignal|object} 携带 SSH 远程地址的新上下文。
 */
function WithSSHRemote(ctx, remote) {
  const next = Object.create(ctx ?? backgroundCtx);
  sshRemoteByCtx.set(next, remote);
  return next;
}

/**
 * 判断上下文是否已绑定 SSH 远程地址。
 * 使用场景：调用方判断当前仓库同步是否走 SSH 传输路径。
 *
 * @param {AbortSignal|object|null} ctx - 取消信号上下文。
 * @returns {boolean} 已绑定非空 SSH 远程地址时返回 `true`，否则返回 `false`。
 */
function UsesSSH(ctx) {
  let cur = ctx;
  while (cur != null) {
    if (sshRemoteByCtx.has(cur)) {
      return sshRemoteByCtx.get(cur) !== "";
    }
    cur = Object.getPrototypeOf(cur);
  }
  return false;
}

/**
 * 当上下文启用了 SSH 且即将执行的 Git 子命令涉及网络传输（`clone`/`fetch`/`pull`/`push`/`ls-remote`）时，
 * 按需启动临时 SSH 会话并返回需注入子进程的环境变量与清理函数。
 * 使用场景：由同包 `git.js` 的 `Run` 与 `Watch` 在启动 Git 子进程前调用。
 *
 * @param {AbortSignal|object|null} ctx - 取消信号上下文。
 * @param {string[]} args - 传给 `git` 的参数列表。
 * @returns {[Record<string, string>|null, function(): void]} `[env, cleanup]` 元组；无需 SSH 时返回 `[null, () => {}]`，缺少密钥或启动失败时抛出异常。
 */
function sshCommandEnvironment(ctx, args) {
  let remote = "";
  let cur = ctx;
  while (cur != null) {
    if (sshRemoteByCtx.has(cur)) {
      remote = sshRemoteByCtx.get(cur) ?? "";
      break;
    }
    cur = Object.getPrototypeOf(cur);
  }
  if (remote === "") {
    return [null, () => {}];
  }
  let rest = args;
  if (rest.length >= 2 && rest[0] === "-C") {
    rest = rest.slice(2);
  }
  if (rest.length > 0) {
    switch (rest[0]) {
      case "clone":
      case "fetch":
      case "pull":
      case "push":
      case "ls-remote": {
        let keys = {};
        let kCur = ctx;
        while (kCur != null) {
          if (sshKeysByCtx.has(kCur)) {
            keys = sshKeysByCtx.get(kCur) ?? {};
            break;
          }
          kCur = Object.getPrototypeOf(kCur);
        }
        if (!keys[remote]) {
          throw new Error(`${remote}: ${ErrSSHKeyRequired.message}`);
        }
        const env = {};
        const cleanup = StartSSH(ctx, env, { [remote]: keys[remote] }, "", "");
        return [env, cleanup];
      }
    }
  }
  return [null, () => {}];
}

module.exports = {
  SSHKnownHostsEnv,
  SSHKeyHint,
  ErrSSHKeyRequired,
  NormalizeSSHPrivateKey,
  StartSSH,
  StartSSHHosts,
  WithSSHKeys,
  WithSSHRemote,
  UsesSSH,
  builtinKnownHosts,
  sshCommandEnvironment,
};
