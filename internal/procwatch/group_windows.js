// group_windows.js —— 对应 Go 文件：internal/procwatch/group_windows.go
//
// 文件作用与职责边界：
// 提供 Windows 平台的 `killGroup` 空实现：保持默认仅终止直接子进程的行为。

"use strict";

/**
 * Windows 平台空实现：保留默认仅终止直接子进程的行为。
 *
 * @param {Object} _cmd 命令配置对象（对应 Go `*exec.Cmd`）。
 * @returns {void} 无返回值。
 */
function killGroup(_cmd) {}

module.exports = {
  killGroup,
};
