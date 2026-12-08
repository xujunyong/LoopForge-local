"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/auth_avatar.go
 * 职责边界：在未部署外部头像服务时，根据已清洗的用户名生成稳定的本地首字母 SVG 头像。
 */

const avatarColors = ["#2563eb", "#7c3aed", "#db2777", "#ea580c", "#16a34a", "#0891b2", "#4f46e5", "#ca8a04"];

/**
 * 使用 FNV-1a 32 位哈希为用户名选择固定背景色，并生成首字母 SVG 头像字节缓冲区。
 * 调用方须先将 name 清洗为 [A-Za-z0-9_.-]。
 * @param {string} name - 已清洗的用户名。
 * @returns {Buffer} SVG 图像字节内容。
 */
function initialsAvatar(name) {
  // 对照 Go hash/fnv.New32a()
  let h = 0x811c9dc5;
  const buf = Buffer.from(name, "utf8");
  for (let i = 0; i < buf.length; i++) {
    h ^= buf[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const color = avatarColors[h % avatarColors.length];
  const letter = name.slice(0, 1).toUpperCase();
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="${color}"/><text x="50" y="50" dy=".35em" text-anchor="middle" font-family="system-ui,sans-serif" font-size="48" font-weight="600" fill="#fff">${letter}</text></svg>`,
    "utf8",
  );
}

module.exports = {
  avatarColors,
  initialsAvatar,
};
