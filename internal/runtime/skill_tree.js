/**
 * @file internal/runtime/skill_tree.js
 * @description 对应 Go 源文件：internal/runtime/skill_tree.go
 *
 * 职责与边界：
 * 负责将技能集合按 CLI 可原生扫描的目录树结构写入宿主机目录：
 * 每个技能独立占用一个子目录，包含经 frontmatter 规范化的 `SKILL.md`、文本附带文件与保留可执行权限位的二进制文件，
 * 并支持控制面场景下的惰性化（`InertCLIText`）输出以防止加载技能时触发命令执行或读取宿主机文件。
 * 不负责 `SKILL.md` frontmatter 编译逻辑（位于 `skill_md.js`）。
 *
 * 语法差异说明：
 * - Go 多返回值 `([]string, error)` 译为成功返回字符串数组、失败抛出 `Error`；仅 `error` 译为成功无返回值、失败抛出 `Error`。
 * - `map[string]bool` 译为普通对象 `{}`；`[]byte` 译为 Node.js `Buffer`。
 */

"use strict";

const fs = require("node:fs"); // Go os
const path = require("node:path"); // Go path/filepath

const { NormalizeSkillFileMode } = require("../domain/assets.js"); // 对应 Go domain.NormalizeSkillFileMode
const { safeID } = require("./identifier.js"); // 对应 Go 同包函数
const { InertCLIText } = require("./inert_text.js"); // 对应 Go 同包函数
const { compileSelectedSkill } = require("./skill_md.js"); // 对应 Go 同包函数

/**
 * 返回技能写入磁盘后的调用名称：其 frontmatter 中的 `name` 始终被强制规范为该安全 ID。
 * 供外部展示或拼接技能调用名时使用。
 *
 * @param {string} id - 原始技能 ID。
 * @returns {string} 经安全规范化后的技能名称。
 */
function SkillName(id) {
  return safeID(id);
}

/**
 * 用给定技能集合重建目标目录 `dir`：每个技能写入独立子目录，包含 `SKILL.md` 及文本/二进制附件，
 * 布局与 SOP 节点接收的一致，使 CLI 扫描 `dir` 即可原生调用这些技能。
 * 若后续技能名称与前面重复则跳过。
 *
 * @param {string} dir - 目标技能根目录路径。
 * @param {Array<object>} skills - 待写入的技能定义列表（`domain.SkillDefinition[]`）。
 * @param {Record<string, Record<string, Buffer>> | null | undefined} binary - 技能 ID 到其 `skill_files` 二进制内容映射的二级字典。
 * @returns {string[] | null} 实际写入的技能名称列表；`skills` 为空时返回 `null`，写入失败时抛出 `Error`。
 */
function WriteSkillTree(dir, skills, binary) {
  return writeSkillTree(dir, skills, binary, false);
}

/**
 * 控制面 CLI 专用的技能目录树写入入口：每份 `SKILL.md` 均会经过 `InertCLIText` 惰性化处理，
 * 防止加载技能时在控制面执行命令或读取宿主机文件；其他附件原样写入。
 *
 * @param {string} dir - 目标技能根目录路径。
 * @param {Array<object>} skills - 待写入的技能定义列表（`domain.SkillDefinition[]`）。
 * @param {Record<string, Record<string, Buffer>> | null | undefined} binary - 技能 ID 到其 `skill_files` 二进制内容映射的二级字典。
 * @returns {string[] | null} 实际写入的技能名称列表；`skills` 为空时返回 `null`，写入失败时抛出 `Error`。
 */
function WriteInertSkillTree(dir, skills, binary) {
  return writeSkillTree(dir, skills, binary, true);
}

/**
 * 清空并重建技能目录树的内部公共实现，按 `inert` 标志决定是否对 `SKILL.md` 正文执行惰性化转义。
 *
 * @param {string} dir - 目标技能根目录路径。
 * @param {Array<object>} skills - 待写入的技能定义列表。
 * @param {Record<string, Record<string, Buffer>> | null | undefined} binary - 技能二进制文件映射。
 * @param {boolean} inert - 是否对 `SKILL.md` 执行 `InertCLIText` 惰性化。
 * @returns {string[] | null} 实际写入的技能名称列表；`skills` 为空时返回 `null`，失败时抛出 `Error`。
 */
function writeSkillTree(dir, skills, binary, inert) {
  fs.rmSync(dir, { recursive: true, force: true });
  if (!skills || skills.length === 0) {
    return null;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const names = [];
  const seen = {};
  for (const skill of skills) {
    const skillBinary = binary ? binary[skill.ID] : undefined;
    const item = compileSelectedSkill("", skill, skillBinary);
    if (seen[item.name]) {
      continue;
    }
    seen[item.name] = true;
    if (inert) {
      item.body = Buffer.from(InertCLIText(item.body.toString("utf8")), "utf8");
    }
    writeSkillFiles(path.join(dir, item.name), item, skillBinary);
    names.push(item.name);
  }
  return names;
}

/**
 * 将单个已编译技能写入目标目录 `dir`：先写入补齐 frontmatter 后的 `SKILL.md`，再写入文本文件，
 * 最后按记录的文件权限位写入二进制文件（以保留可执行脚本的运行权限）。
 * 供 `writeSkillTree` 与同包 `materialize.js` 调用。
 *
 * @param {string} dir - 单个技能的目标目录路径。
 * @param {object} item - 已编译技能对象（`selectedSkill`）。
 * @param {Record<string, Buffer> | null | undefined} binary - 该技能的二进制文件内容映射。
 * @returns {void} 无返回值；路径非法或文件写入失败时抛出 `Error`。
 */
function writeSkillFiles(dir, item, binary) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(dir, "SKILL.md"), item.body, { mode: 0o644 });
  const write = (name, data, mode) => {
    if (name.split(path.sep).join("/") === "SKILL.md") {
      return;
    }
    const clean = path.normalize(name);
    if (clean === "." || clean.startsWith("..") || path.isAbsolute(clean)) {
      throw new Error(`invalid skill file path ${JSON.stringify(name)}`);
    }
    const target = path.join(dir, clean);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
    fs.writeFileSync(target, data, { mode });
  };
  for (const [name, data] of Object.entries(item.skill.Files ?? {})) {
    write(name, Buffer.from(data, "utf8"), 0o644);
  }
  for (const ref of item.skill.FileRefs ?? []) {
    if (!binary || !Object.prototype.hasOwnProperty.call(binary, ref.Path)) {
      continue;
    }
    write(ref.Path, binary[ref.Path], NormalizeSkillFileMode(ref.Mode));
  }
}

module.exports = {
  SkillName,
  WriteSkillTree,
  WriteInertSkillTree,
  writeSkillTree,
  writeSkillFiles,
};
