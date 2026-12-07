// ssh_host_probe.js —— 对应 Go 文件：internal/gitwork/ssh_host_probe.go
//
// 文件作用与职责边界：
// 负责向目标 SSH 端点发起一次仅到主机密钥交换阶段即中止的 TCP/SSH 探测握手，
// 获取服务端呈现的原始 OpenSSH 主机公钥字符串，供平台管理员核验指纹后再登记信任。
//
// Go 与 JS 语法差异说明：
// - Go 的 `context.Context` 译为 `AbortSignal`；`time.Duration` 译为毫秒数；
// - Go 的 `(string, error)` 译为成功返回字符串、失败 `throw Error`；
// - Go 的 `defer` 清理（取消超时、关闭连接、注销回调）译为 `try ... finally`；
// - 第三方包 `golang.org/x/crypto/ssh` 按规则保留原始包路径 `require`，不编造桩实现。

"use strict";

const ssh = require("golang.org/x/crypto/ssh"); // 对应 Go 第三方包 golang.org/x/crypto/ssh
const { SSHHostScope } = require("./ssh_remote.js");

const sshHostKeyProbeTimeout = 5 * 1000;

const errSSHHostKeyObserved = new Error("SSH host key observed");

/**
 * 探测指定 SSH 端点返回的主机公钥，在用户认证之前主动中断握手。
 * 使用场景：平台管理界面「探测 SSH 主机公钥」操作，调用方须核验指纹后再登记信任。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
 * @param {string} address 目标 SSH 地址、主机名或 `host:port`。
 * @param {function(AbortSignal | null, string, string): Object} dial TCP 拨号函数，返回带 `Close` 与 `SetDeadline` 方法的连接对象。
 * @returns {string} 规范化去首尾空白的 OpenSSH 授权公钥字符串。
 */
function ProbeSSHHostPublicKey(ctx, address, dial) {
  const endpoint = SSHHostScope(address);

  const deadline = new Date(Date.now() + sshHostKeyProbeTimeout);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("context deadline exceeded")), sshHostKeyProbeTimeout);
  let onParentAbort = null;
  if (ctx) {
    if (ctx.aborted) {
      controller.abort(ctx.reason);
    } else {
      onParentAbort = () => controller.abort(ctx.reason);
      ctx.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const probeCtx = controller.signal;

  try {
    let conn;
    try {
      conn = dial(probeCtx, "tcp", endpoint);
    } catch (err) {
      throw new Error(`无法连接 SSH 主机 ${endpoint}: ${err.message}`, { cause: err });
    }
    try {
      conn.SetDeadline(deadline);
      const onProbeAbort = () => {
        try {
          conn.Close();
        } catch {
          // 忽略取消关闭错误，与 Go `_ = conn.Close()` 一致。
        }
      };
      if (probeCtx.aborted) {
        onProbeAbort();
      } else {
        probeCtx.addEventListener("abort", onProbeAbort, { once: true });
      }
      try {
        let key = null;
        let handshakeErr = null;
        try {
          ssh.NewClientConn(conn, endpoint, {
            User: "git",
            HostKeyAlgorithms: [
              ssh.KeyAlgoED25519,
              ssh.KeyAlgoECDSA256,
              ssh.KeyAlgoECDSA384,
              ssh.KeyAlgoECDSA521,
              ssh.KeyAlgoRSASHA512,
              ssh.KeyAlgoRSASHA256,
            ],
            HostKeyCallback: (_hostname, _remote, observed) => {
              key = observed;
              return errSSHHostKeyObserved;
            },
          });
        } catch (err) {
          handshakeErr = err;
        }
        if (handshakeErr !== errSSHHostKeyObserved && handshakeErr?.cause !== errSSHHostKeyObserved) {
          throw new Error(`无法读取 SSH 主机 ${endpoint} 的公钥: ${handshakeErr ? handshakeErr.message : ""}`, {
            cause: handshakeErr,
          });
        }
        return Buffer.from(ssh.MarshalAuthorizedKey(key)).toString("utf8").trim();
      } finally {
        probeCtx.removeEventListener("abort", onProbeAbort);
      }
    } finally {
      conn.Close();
    }
  } finally {
    clearTimeout(timer);
    if (ctx && onParentAbort) {
      ctx.removeEventListener("abort", onParentAbort);
    }
  }
}

module.exports = {
  ProbeSSHHostPublicKey,
};
