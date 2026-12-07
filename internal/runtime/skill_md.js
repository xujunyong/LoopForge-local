/**
 * @file internal/runtime/skill_md.js
 * @description 对应 Go 源文件：internal/runtime/skill_md.go
 *
 * 职责与边界：
 * 负责技能文档（`SKILL.md`）的编译与 YAML frontmatter 解析/补齐/改写：
 * 将目录中的技能定义编译为工作区物化所需的 `selectedSkill` 结构，确保 `SKILL.md` 具备合法且闭合的
 * `name` 与 `description` frontmatter 字段，并处理 YAML 标量引号转义与反转义。
 * 不负责将技能树写入磁盘（位于 `skill_tree.js`）或将变更写回资产目录。
 *
 * 语法差异说明：
 * - Go `[]byte` 译为 Node.js `Buffer`。
 * - Go 多返回值 `(selectedSkill, error)` 译为成功返回 `selectedSkill`、失败抛出 `Error`。
 * - Go `(header, closing string, ok bool)` 译为三元组 `[header, closing, ok]`；`(name, description string)` 译为二元组 `[name, description]`。
 * - `strconv.Quote` / `strconv.Unquote` 对应 `JSON.stringify` / `JSON.parse`。
 */

"use strict";

const path = require("node:path"); // Go path/filepath

const { SkillDefinition } = require("../domain/assets.js"); // 对应 Go domain.SkillDefinition
const { safeID } = require("./identifier.js"); // 对应 Go 同包函数

/**
 * 已编译待物化到工作区的技能描述对象。
 * 对应 Go `selectedSkill` 结构体。
 */
class selectedSkill {
  /**
   * 构造已编译技能实例，未提供字段按 Go 零值初始化。
   *
   * @param {Partial<selectedSkill>} [init={}] - 初始字段值。
   */
  constructor(init = {}) {
    /** @type {SkillDefinition} 原始技能定义 */
    this.skill = init.skill ?? new SkillDefinition();
    /** @type {string} 经安全规范化后的技能 ID */
    this.id = init.id ?? "";
    /** @type {string} 写入磁盘后的技能调用名（强制与 `id` 一致） */
    this.name = init.name ?? "";
    /** @type {string} 技能说明文本 */
    this.desc = init.desc ?? "";
    /** @type {string} 技能在工作区中的相对根目录（使用正斜杠） */
    this.root = init.root ?? "";
    /** @type {string} 技能 `SKILL.md` 的相对路径 */
    this.path = init.path ?? "";
    /** @type {Buffer} 补齐 frontmatter 后的 `SKILL.md` 字节内容 */
    this.body = init.body ?? Buffer.alloc(0);
  }
}

/**
 * 将单个 `SkillDefinition` 及其二进制文件映射编译为工作区可用的 `selectedSkill`。
 * 仅在工作区内存中补齐 frontmatter，不会回写目录数据。
 *
 * @param {string} agentRel - Agent 资产在工作区中的相对根目录（可为空字符串）。
 * @param {SkillDefinition} skill - 待编译的技能定义。
 * @param {Record<string, Buffer> | null | undefined} files - 该技能关联的二进制文件内容映射（键为相对路径）。
 * @returns {selectedSkill} 编译完成的技能对象；技能 ID 为空时抛出 `Error`。
 */
function compileSelectedSkill(agentRel, skill, files) {
  const id = safeID(skill.ID);
  if (id === "") {
    throw new Error("skill id is required");
  }
  let raw = Buffer.from(skill.Content ?? "", "utf8");
  if (files != null && Object.prototype.hasOwnProperty.call(files, "SKILL.md")) {
    raw = files["SKILL.md"];
  }
  // 仅作用于工作区副本，绝不将这些补丁持久化回目录。
  const body = ensureSkillFrontmatter(raw, id, skill.Description);
  let [name, desc] = parseSkillFrontmatter(body);
  if (name !== id) {
    name = id;
  }
  if (desc === "") {
    desc = (skill.Description ?? "").trim();
  }
  const root = path.join(agentRel, "skills", id).split(path.sep).join("/");
  return new selectedSkill({
    skill,
    id,
    name,
    desc,
    root,
    path: `${root}/SKILL.md`,
    body,
  });
}

/**
 * 确保 `SKILL.md` 内容具有闭合的 YAML frontmatter，并保证 `name` 等于 `id`、缺失的 `description` 使用回退描述补齐。
 * 供 `compileSelectedSkill` 在物化技能前规范化文档头。
 *
 * @param {Buffer} raw - 原始 `SKILL.md` 字节内容。
 * @param {string} id - 规范化后的技能 ID。
 * @param {string} description - 技能定义中的回退描述文本。
 * @returns {Buffer} 规范化后的 `SKILL.md` 字节内容。
 */
function ensureSkillFrontmatter(raw, id, description) {
  if (!hasClosedFrontmatter(raw)) {
    return prependSkillFrontmatter(raw, id, description);
  }
  let body = raw;
  const [name, desc] = parseSkillFrontmatter(body);
  if (name !== id) {
    body = setFrontmatterField(body, "name", id);
  }
  if (desc.trim() === "" && (description ?? "").trim() !== "") {
    body = setFrontmatterField(body, "description", description);
  }
  return body;
}

/**
 * 在缺少闭合 frontmatter 的文档前拼接标准的 YAML frontmatter 头部。
 * 供 `ensureSkillFrontmatter` 使用。
 *
 * @param {Buffer} raw - 原始 `SKILL.md` 字节内容。
 * @param {string} id - 技能 ID。
 * @param {string} description - 技能描述文本。
 * @returns {Buffer} 拼接 frontmatter 后的字节内容。
 */
function prependSkillFrontmatter(raw, id, description) {
  const body = raw.toString("utf8").trim();
  let b = "---\nname: ";
  b += yamlFrontmatterScalar(id);
  b += "\ndescription: ";
  b += yamlFrontmatterScalar(description);
  b += "\n---\n";
  if (body !== "") {
    b += "\n";
    b += body;
    if (!body.endsWith("\n")) {
      b += "\n";
    }
  }
  return Buffer.from(b, "utf8");
}

/**
 * 判断 `SKILL.md` 是否包含起始和结束分隔符（`---`）均闭合的 YAML frontmatter。
 *
 * @param {Buffer} raw - 原始字节内容。
 * @returns {boolean} 存在闭合 frontmatter 时返回 `true`，否则返回 `false`。
 */
function hasClosedFrontmatter(raw) {
  const [, , ok] = splitFrontmatter(raw);
  return ok;
}

/**
 * 在已有闭合 frontmatter 中替换或插入指定的键值行，并保留原有正文内容。
 * 若文档没有闭合 frontmatter，则原样返回输入字节。
 *
 * @param {Buffer} raw - 原始 `SKILL.md` 字节内容。
 * @param {string} key - 目标 frontmatter 字段名（如 `"name"` 或 `"description"`）。
 * @param {string} value - 新的字段值。
 * @returns {Buffer} 更新后的 `SKILL.md` 字节内容。
 */
function setFrontmatterField(raw, key, value) {
  const [headerRaw, closing, ok] = splitFrontmatter(raw);
  if (!ok) {
    return raw;
  }
  const line = `${key}: ${yamlFrontmatterScalar(value)}`;
  let lines = headerRaw.split("\n");
  let found = false;
  for (let i = 0; i < lines.length; i++) {
    const existing = lines[i].replace(/\r+$/, "");
    const cutIdx = existing.indexOf(":");
    if (cutIdx >= 0 && existing.slice(0, cutIdx).trim() === key) {
      lines[i] = line;
      found = true;
      break;
    }
  }
  if (!found) {
    if (headerRaw.trim() === "") {
      lines = [line];
    } else {
      lines = [line, ...lines];
    }
  }
  const header = lines.join("\n");
  let b = "---\n";
  b += header;
  if (!header.endsWith("\n")) {
    b += "\n";
  }
  b += closing;
  if (!closing.endsWith("\n")) {
    b += "\n";
  }
  return Buffer.from(b, "utf8");
}

/**
 * 将带闭合 YAML frontmatter 的文档拆分为头部内容、闭合分隔符及后续正文、是否匹配成功三部分。
 *
 * @param {Buffer} raw - 原始字节内容。
 * @returns {[string, string, boolean]} 三元组 `[header, closing, ok]`。
 */
function splitFrontmatter(raw) {
  const trimmed = raw.toString("utf8").trim();
  if (!trimmed.startsWith("---")) {
    return ["", "", false];
  }
  const rest = trimmed.slice(3).replace(/^[\r\n]+/, "");
  const end = rest.indexOf("\n---");
  if (end < 0) {
    return ["", "", false];
  }
  return [rest.slice(0, end), rest.slice(end + 1), true];
}

/**
 * 从 `SKILL.md` 的 YAML frontmatter 中解析 `name` 与 `description` 字段值。
 * 若不存在闭合 frontmatter，则返回两个空字符串。
 *
 * @param {Buffer} body - `SKILL.md` 字节内容。
 * @returns {[string, string]} 二元组 `[name, description]`。
 */
function parseSkillFrontmatter(body) {
  const [header, , ok] = splitFrontmatter(body);
  if (!ok) {
    return ["", ""];
  }
  let name = "";
  let description = "";
  for (const line of header.split("\n")) {
    const cleaned = line.replace(/\r+$/, "");
    const cutIdx = cleaned.indexOf(":");
    if (cutIdx < 0) {
      continue;
    }
    const key = cleaned.slice(0, cutIdx).trim();
    const val = unquoteFrontmatterValue(cleaned.slice(cutIdx + 1).trim());
    switch (key) {
      case "name":
        name = val;
        break;
      case "description":
        description = val;
        break;
    }
  }
  return [name, description];
}

/**
 * 去除 frontmatter 标量值的外层双引号或单引号并还原双引号转义。
 * 供 `parseSkillFrontmatter` 提取原始字段文本。
 *
 * @param {string} val - 原始标量字符串。
 * @returns {string} 去除引号后的字符串值。
 */
function unquoteFrontmatterValue(val) {
  if (val === "") {
    return "";
  }
  if (val.startsWith('"')) {
    try {
      const unquoted = JSON.parse(val);
      if (typeof unquoted === "string") {
        return unquoted;
      }
    } catch {
      // 非合法引号字符串时回退保留原值。
    }
  }
  if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
    return val.slice(1, val.length - 1);
  }
  return val;
}

/** 无需加引号即可安全写入 YAML frontmatter 的纯标量字符正则。 */
const yamlPlainScalar = /^[A-Za-z0-9._/-]+$/;

/**
 * 将字符串压缩空白并格式化为安全的 YAML frontmatter 标量文本（必要时加双引号转义）。
 * 供 `prependSkillFrontmatter` 与 `setFrontmatterField` 使用。
 *
 * @param {string} s - 原始字段文本。
 * @returns {string} 适合直接写入 YAML 键值行的标量字符串。
 */
function yamlFrontmatterScalar(s) {
  const normalized = (s ?? "").trim().split(/\s+/).filter(Boolean).join(" ").trim();
  if (normalized === "") {
    return '""';
  }
  if (yamlPlainScalar.test(normalized)) {
    return normalized;
  }
  return JSON.stringify(normalized);
}

module.exports = {
  selectedSkill,
  compileSelectedSkill,
  ensureSkillFrontmatter,
  prependSkillFrontmatter,
  hasClosedFrontmatter,
  setFrontmatterField,
  splitFrontmatter,
  parseSkillFrontmatter,
  unquoteFrontmatterValue,
  yamlPlainScalar,
  yamlFrontmatterScalar,
};
