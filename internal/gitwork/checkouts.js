// checkouts.js —— 对应 Go 文件：internal/gitwork/checkouts.go
//
// 文件作用与职责边界：
// 负责在指定工作区根目录最多两层深度内扫描真实 Git 检出目录（`.git` 目录而非文件或符号链接），
// 以禁用危险配置键的安全只读方式提取各检出仓库的 remote URL 与本地分支提交 SHA。
//
// Go 与 JS 语法差异说明：
// - Go 的 `Checkout` 结构体译为带 `constructor(init = {})` 的类，零值分别为空串与空数组；
// - Go 的 `os.DevNull` 译为按平台区分的 `process.platform === "win32" ? "NUL" : "/dev/null"`；
// - Go 的 `exec.CommandContext` 译为 `child_process.spawnSync`。

"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const checkoutScanDepth = 2;
const checkoutScanLimit = 50;

/**
 * 工作区中发现的单个 Git 检出目录摘要（对应 Go `Checkout` 结构体）。
 */
class Checkout {
  /**
   * 创建检出摘要对象，按 Go 零值初始化字段。
   *
   * @param {Partial<Checkout>} [init={}] 可选初始字段值。
   * @returns {Checkout} 新的 `Checkout` 实例。
   */
  constructor(init = {}) {
    this.Dir = init.Dir ?? "";
    this.Remotes = init.Remotes ?? [];
    this.Heads = init.Heads ?? [];
  }
}

/**
 * 扫描 `root` 及最多两层子目录中的真实 Git 检出目录（上限 50 个），读取其 remote 地址与本地分支头提交列表。
 * 使用场景：平台或执行机盘点 Agent 在工作区内自行克隆的仓库状态。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} root 工作区根目录路径。
 * @returns {Checkout[]} 扫描得到的 `Checkout` 列表。
 */
function Checkouts(ctx, root) {
  const dirs = [];
  const walk = (dir, depth) => {
    if (dirs.length >= checkoutScanLimit) {
      return;
    }
    // 仅认真实 `.git` 目录：`.git` 文件或符号链接可能指向工作区外的仓库。
    try {
      const info = fs.lstatSync(path.join(dir, ".git"));
      if (info.isDirectory()) {
        dirs.push(dir);
        return;
      }
    } catch {
      // 无 `.git` 目录则继续向下扫描子目录。
    }
    if (depth === checkoutScanDepth) {
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      if (!entry.isDirectory() || name.startsWith(".") || name === "node_modules" || name === "vendor") {
        continue;
      }
      walk(path.join(dir, name), depth + 1);
    }
  };
  walk(root, 0);
  const out = [];
  for (const dir of dirs) {
    let remotes = "";
    try {
      remotes = checkoutGit(ctx, dir, "config", "--local", "--no-includes", "--get-regexp", "^remote\\..*\\.url$");
    } catch {
      remotes = "";
    }
    let heads;
    try {
      heads = checkoutGit(ctx, dir, "for-each-ref", "--format=%(objectname)", "refs/heads");
    } catch {
      continue;
    }
    const rel = path.relative(root, dir) || ".";
    const checkout = new Checkout({
      Dir: rel.replace(/\\/g, "/"),
      Heads: uniqueLines(heads),
    });
    for (const line of remotes.split("\n")) {
      const trimmed = line.trim();
      const spaceIdx = trimmed.indexOf(" ");
      if (spaceIdx >= 0) {
        const url = trimmed.slice(spaceIdx + 1).trim();
        if (url !== "") {
          checkout.Remotes.push(url);
        }
      }
    }
    out.push(checkout);
  }
  return out;
}

/**
 * 以安全只读方式对不可信沙箱检出目录执行 Git 底层查询：显式固定 `--git-dir` 与 `--work-tree`，
 * 禁用系统配置及可执行配置项（fsmonitor、hooks、pager、editor、askpass、credential helper）。
 * 使用场景：`Checkouts` 在宿主机安全读取沙箱用户控制的仓库信息。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {string} dir 目标检出目录路径。
 * @param {...string} args 只读 Git 底层子命令参数。
 * @returns {string} 去首尾空白的标准输出文本。
 */
function checkoutGit(ctx, dir, ...args) {
  if (ctx && ctx.aborted) {
    throw ctx.reason ?? new Error("context canceled");
  }
  const devNull = process.platform === "win32" ? "NUL" : "/dev/null";
  const base = [
    "--git-dir=" + path.join(dir, ".git"),
    "--work-tree=" + dir,
    "-c",
    "safe.directory=*",
    "-c",
    "core.fsmonitor=",
    "-c",
    "core.hooksPath=" + devNull,
    "-c",
    "core.pager=cat",
    "-c",
    "core.editor=true",
    "-c",
    "core.askPass=",
    "-c",
    "credential.helper=",
  ];
  const res = spawnSync("git", [...base, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "cat",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
    },
    encoding: "utf8",
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`exit status ${res.status}`);
  }
  return (res.stdout ?? "").trim();
}

/**
 * 将多行文本按行去空、去重并按字典序升序排列。
 * 使用场景：整理 `git for-each-ref` 输出的提交 SHA 列表。
 *
 * @param {string} text 多行原始文本。
 * @returns {string[]} 去重排序后的非空行数组。
 */
function uniqueLines(text) {
  const seen = {};
  const out = [];
  for (const rawLine of (text ?? "").split("\n")) {
    const line = rawLine.trim();
    if (line !== "" && !seen[line]) {
      seen[line] = true;
      out.push(line);
    }
  }
  out.sort();
  return out;
}

module.exports = {
  Checkout,
  Checkouts,
};
