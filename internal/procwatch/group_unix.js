// group_unix.js —— 对应 Go 文件：internal/procwatch/group_unix.go
//
// 文件作用与职责边界：
// 提供类 Unix 平台（`!windows`）的子进程组隔离与整组强杀配置（`killGroup`），
// 确保 `git`（含 `git-remote-https`）与 `docker build` 等派生的子进程在步骤取消或卡死时被一并终止。
//
// Go 与 JS 语法差异说明：
// - Go 的 `syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)` 译为 `process.kill(-cmd.Process.Pid, "SIGKILL")`。

"use strict";

/**
 * 为命令配置独立进程组（`Setpgid: true`）并设置整组强杀取消回调。
 * 使用场景：在 Unix 平台启动受监控外部长耗时命令前调用。
 *
 * @param {Object} cmd 命令配置对象（对应 Go `*exec.Cmd`）。
 * @returns {void} 无返回值。
 */
function killGroup(cmd) {
  if (cmd.SysProcAttr == null) {
    cmd.SysProcAttr = {};
  }
  cmd.SysProcAttr.Setpgid = true;
  cmd.Cancel = () => {
    process.kill(-cmd.Process.Pid, "SIGKILL");
  };
}

module.exports = {
  killGroup,
};
