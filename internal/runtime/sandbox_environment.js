/**
 * @file internal/runtime/sandbox_environment.js
 * @description 对应 Go 源文件：internal/runtime/sandbox_environment.go
 *
 * 职责与边界：
 * 定义沙箱打开前已解析的目录资源结构（`SandboxResources`），并提供目录名校验、
 * POSIX Shell 单引号转义与多层环境变量映射合并等基础工具函数。
 * 不负责容器或进程沙箱的创建、启动与生命周期管理。
 *
 * 语法差异说明：
 * - Go 结构体 `SandboxResources` 译为带零值初始化的 ES6 类。
 * - Go 多返回值 `(string, error)` 译为成功返回字符串、失败抛出 `Error`。
 * - Go `map[string]string` 译为普通对象 `{}`。
 */

"use strict";

const path = require("node:path"); // Go path/filepath

const { DockerfileDefinition } = require("../domain/assets.js"); // 对应 Go 的 domain.DockerfileDefinition

/**
 * 沙箱打开前已解析的目录资源集合。
 * Docker 沙箱基于其中的 `Dockerfile` 构建镜像；原生沙箱仅需配置中的环境变量，无需额外资源。
 */
class SandboxResources {
  /**
   * 构造沙箱资源对象，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<SandboxResources>} [init={}] 初始字段值。
   */
  constructor(init = {}) {
    /** @type {DockerfileDefinition} Dockerfile 定义 */
    this.Dockerfile = init.Dockerfile ?? new DockerfileDefinition();
  }
}

/**
 * 校验并规范化目录资产 ID，确保其为安全的单层目录名（非空、非 `.`/`..`、不含路径分隔符）。
 * 在为 Dockerfile 构建上下文创建子目录前调用。
 *
 * @param {string} id 待校验的目录资产 ID。
 * @returns {string} 去除首尾空白后的合法目录名；非法时抛出 `Error`。
 */
function catalogDirName(id) {
  id = id.trim();
  if (id === "" || id === "." || id === ".." || path.basename(id) !== id) {
    throw new Error(`invalid catalog id ${JSON.stringify(id)}`);
  }
  return id;
}

/**
 * 使用单引号对字符串做 POSIX Shell 安全转义，防止命令拼接时发生注入或展开。
 * 在构造容器内或宿主机 Shell 启动脚本、包装命令与路径参数时调用。
 *
 * @param {string} value 原始字符串值。
 * @returns {string} 用单引号包裹并转义内部单引号后的安全字符串。
 */
function shellSingleQuote(value) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

/**
 * 按顺序合并多层环境变量映射，后层同名键覆盖前层，返回全新的普通对象。
 * 在合并沙箱配置环境变量与单次命令覆盖环境变量时调用。
 *
 * @param {...(Record<string, string> | null | undefined)} layers 按覆盖顺序排列的环境变量映射列表。
 * @returns {Record<string, string>} 合并后的新环境变量对象。
 */
function mergeEnvironmentMaps(...layers) {
  const out = {};
  for (const layer of layers) {
    if (!layer) {
      continue;
    }
    for (const [key, value] of Object.entries(layer)) {
      out[key] = value;
    }
  }
  return out;
}

module.exports = {
  SandboxResources,
  catalogDirName,
  shellSingleQuote,
  mergeEnvironmentMaps,
};
