"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_source.go
 * 职责边界：解析平台源码快照根目录、过滤允许读取的源码文件扩展名并安全枚举源码文件列表（上限 10000 个）。
 */

const fs = require("fs");
const path = require("path");

/**
 * 源码快照单行命中结构。
 */
class assistantSource {
  /**
   * 构造源码引用对象。
   * @param {object} [init={}] 初始字段（Path、Line、Text）。
   */
  constructor(init = {}) {
    this.Path = init.Path || "";
    this.Line = init.Line || 0;
    this.Text = init.Text || "";
  }
}

/**
 * 返回环境变量 AGENTFLOW_ASSISTANT_SOURCE_DIR 配置的源码快照根目录（尽量解析符号链接）。
 * @returns {string} 根目录路径。
 */
function assistantSourceRoot() {
  const root = (process.env.AGENTFLOW_ASSISTANT_SOURCE_DIR || "").trim();
  if (!root) {
    return "";
  }
  try {
    return fs.realpathSync(root);
  } catch (_) {
    return root;
  }
}

/**
 * 判断相对路径是否为允许展示的本地源码文件（排除隐藏目录/vendor/node_modules 与路径穿越）。
 * @param {string} relPath 相对路径。
 * @returns {boolean} 是否允许访问。
 */
function assistantSourceAllowed(relPath) {
  const p = String(relPath || "").replace(/\\/g, "/");
  if (!p || p.startsWith("/") || p.includes("..") || /^[A-Za-z]:/.test(p)) {
    return false;
  }
  for (const part of p.split("/")) {
    if (part.startsWith(".") || part === "vendor" || part === "node_modules") {
      return false;
    }
  }
  switch (path.extname(p)) {
    case ".go":
    case ".js":
    case ".css":
    case ".html":
    case ".md":
    case ".sql":
    case ".yaml":
    case ".yml":
      return true;
    default:
      return p === "go.mod";
  }
}

/**
 * 遍历源码快照目录，返回排序后的允许访问相对路径列表（跳过符号链接，超过 10000 个文件时报错）。
 * @param {string} root 快照根目录路径。
 * @returns {string[]} 排序后的相对路径数组；未配置、不可用或文件过多时抛出错误。
 */
function assistantSourceFiles(root) {
  if (!root) {
    throw new Error("source snapshot not configured");
  }
  const abs = path.resolve(root);
  let info;
  try {
    info = fs.statSync(abs);
  } catch (_) {
    throw new Error("source snapshot unavailable");
  }
  if (!info.isDirectory()) {
    throw new Error("source snapshot unavailable");
  }
  const files = [];
  const walk = (dir) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, d.name);
      const rel = path.relative(abs, fullPath);
      if (d.isSymbolicLink()) {
        continue;
      }
      if (d.isDirectory()) {
        if (rel !== "." && (d.name.startsWith(".") || d.name === "node_modules" || d.name === "vendor")) {
          continue;
        }
        walk(fullPath);
        continue;
      }
      if (assistantSourceAllowed(rel)) {
        files.push(rel.split(path.sep).join("/"));
      }
      if (files.length > 10000) {
        throw new Error("source snapshot too large");
      }
    }
  };
  walk(abs);
  files.sort();
  return files;
}

module.exports = {
  assistantSource,
  assistantSourceRoot,
  assistantSourceAllowed,
  assistantSourceFiles,
};
