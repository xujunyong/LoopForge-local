// workspace_locks.js —— 对应 Go 文件：internal/runtime/workspace_locks.go
//
// 文件作用与职责边界：
// 为并发 SOP 分支共享同一工作区检出目录时的控制面写入提供串行化辅助能力，包括按规范化工作区路径
// 维护互斥锁、以“旁路构建 + 差异比对 + 原子切换”的方式刷新共享控制目录（如 `skills/<id>`），
// 以及递归比对两棵目录树的名称、类型、权限、文件内容与符号链接目标。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.Map` 译为 `Map`；单线程 JS 无需真实互斥锁，`lockWorkspace` 保留路径登记并返回无操作解锁回调；
// - Go 的 `(string, error)` / `(bool, error)` 译为成功返回结果、失败 `throw Error`；
// - Go 的 `defer os.RemoveAll(staging)` 译为 `try ... finally`；
// - 与 `materialize.js` 存在同包循环依赖，在 `refreshSharedControlDirectory` 内延迟 `require`。

"use strict";

const crypto = require("node:crypto"); // 对应 Go 标准库 crypto/rand
const fs = require("node:fs"); // 对应 Go 标准库 os 与 io/fs
const path = require("node:path"); // 对应 Go 标准库 path/filepath

// 并发 SOP 分支会在同一个共享检出目录中物化并执行；此处的辅助函数防止少量工作区级控制写入交错。
// 各 Agent 专属目录由引擎串行化，因此仅跨 Agent 共享的状态需要串行保护。

const workspaceLocks = new Map(); // 规范化后的工作区路径 -> 锁占位对象（对应 Go sync.Map）

/**
 * 获取指定工作区路径对应的互斥锁并返回解锁函数。
 * 在单线程 JS 环境下仅登记规范化路径并返回空操作解锁回调，保持与 Go 调用形态一致。
 *
 * @param {string} workspace 工作区根目录路径。
 * @returns {() => void} 用于释放该工作区锁的回调函数。
 */
function lockWorkspace(workspace) {
  let key = path.normalize(workspace);
  try {
    key = path.resolve(key);
  } catch (_) {
    // 解析绝对路径失败时回退使用规范化路径
  }
  if (!workspaceLocks.has(key)) {
    workspaceLocks.set(key, {});
  }
  return () => {};
}

/**
 * 重建可供不同 Agent 并发读取的共享控制目录（如 `skills/<id>`）。
 * 先在目标目录旁边的临时暂存目录构建新内容，仅当目录树确有差异时才通过重命名原子替换，
 * 避免正在运行的 CLI 看到未变更的技能目录短暂消失。
 *
 * @param {string} workspace 工作区根目录路径。
 * @param {(dir: string) => void} build 在暂存目录中生成目标内容的构建回调；失败时抛出 `Error`。
 * @param {...string} elements `.agentflow` 下的相对路径段序列，末段为待刷新的目录名。
 * @returns {string} 刷新后的目标控制目录路径；参数非法或文件系统操作失败时抛出 `Error`。
 */
function refreshSharedControlDirectory(workspace, build, ...elements) {
  if (elements.length === 0) {
    throw new Error("missing AgentFlow control directory");
  }
  const name = elements[elements.length - 1];
  if (name === "" || name === "." || name === ".." || path.basename(name) !== name) {
    throw new Error(`invalid AgentFlow control path segment ${JSON.stringify(name)}`);
  }
  // 延迟加载以打破 workspace_locks.js <-> materialize.js 的同包循环依赖。
  const { EnsureControlDirectory } = require("./materialize.js"); // 对应 Go 同包函数
  const parent = EnsureControlDirectory(workspace, ...elements.slice(0, -1));
  const target = path.join(parent, name);
  try {
    const info = fs.lstatSync(target);
    if (!info.isDirectory()) {
      throw new Error(`managed path is not a real directory: ${target}`);
    }
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw err;
    }
  }
  const staging = path.join(parent, "." + name + ".new-" + crypto.randomBytes(16).toString("hex"));
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    build(staging);
    let same = false;
    try {
      same = sameDirectoryTree(staging, target);
    } catch (_) {
      same = false;
    }
    if (same) {
      return target;
    }
    let retired = "";
    let targetExists = false;
    try {
      fs.lstatSync(target);
      targetExists = true;
    } catch (_) {
      targetExists = false;
    }
    if (targetExists) {
      retired = path.join(parent, "." + name + ".old-" + crypto.randomBytes(16).toString("hex"));
      fs.renameSync(target, retired);
    }
    try {
      fs.renameSync(staging, target);
    } catch (err) {
      if (retired !== "") {
        try {
          fs.renameSync(retired, target);
        } catch (_) {
          // 忽略回滚重命名失败
        }
      }
      throw err;
    }
    if (retired !== "") {
      try {
        fs.rmSync(retired, { recursive: true, force: true });
      } catch (_) {
        // 忽略旧目录清理失败
      }
    }
    return target;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * 递归比较两棵目录树的全部条目名称、文件类型、权限位、普通文件内容以及符号链接目标是否完全一致。
 *
 * @param {string} a 左侧目录根路径。
 * @param {string} b 右侧目录根路径。
 * @returns {boolean} 两棵目录树完全一致时返回 `true`，存在任意差异时返回 `false`；遍历或读取失败时抛出 `Error`。
 */
function sameDirectoryTree(a, b) {
  /**
   * 递归收集指定根目录下的全部文件元数据，以相对路径为键存入普通对象。
   *
   * @param {string} root 待遍历的目录根路径。
   * @returns {Record<string, import("node:fs").Stats>} 相对路径到 `lstat` 元数据的映射。
   */
  const collect = (root) => {
    const entries = {};
    const walk = (current) => {
      const rel = path.relative(root, current) || ".";
      const info = fs.lstatSync(current);
      entries[rel] = info;
      if (info.isDirectory()) {
        const dirEntries = fs.readdirSync(current, { withFileTypes: true });
        for (const d of dirEntries) {
          walk(path.join(current, d.name));
        }
      }
    };
    walk(root);
    return entries;
  };
  const left = collect(a);
  const right = collect(b);
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) {
    return false;
  }
  for (const rel of leftKeys) {
    const li = left[rel];
    if (!Object.prototype.hasOwnProperty.call(right, rel)) {
      return false;
    }
    const ri = right[rel];
    if ((li.mode & fs.constants.S_IFMT) !== (ri.mode & fs.constants.S_IFMT)) {
      return false;
    }
    if (rel !== "." && (li.mode & 0o777) !== (ri.mode & 0o777)) {
      return false;
    }
    if (li.isFile()) {
      if (li.size !== ri.size) {
        return false;
      }
      const lb = fs.readFileSync(path.join(a, rel));
      const rb = fs.readFileSync(path.join(b, rel));
      if (!lb.equals(rb)) {
        return false;
      }
    } else if (li.isSymbolicLink()) {
      const lt = fs.readlinkSync(path.join(a, rel));
      const rt = fs.readlinkSync(path.join(b, rel));
      if (lt !== rt) {
        return false;
      }
    }
  }
  return true;
}

module.exports = { workspaceLocks, lockWorkspace, refreshSharedControlDirectory, sameDirectoryTree };
