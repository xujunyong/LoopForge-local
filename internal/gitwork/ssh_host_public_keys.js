// ssh_host_public_keys.js —— 对应 Go 文件：internal/gitwork/ssh_host_public_keys.go
//
// 文件作用与职责边界：
// 负责校验与规范化用户或管理员提交的多行 OpenSSH 主机公钥文本，
// 剥离注释、去重指纹并限制字节大小与数量上限，仅保留键类型与公钥载荷供 known_hosts 使用。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(string, []string, error)` 译为成功返回 `[publicKeys, fingerprints]`、失败 `throw Error`；
// - Go 的 `map[string]bool` 译为普通对象 `{}`；
// - 第三方包 `golang.org/x/crypto/ssh` 保留原始包路径 `require`，不编造桩实现。

"use strict";

const ssh = require("golang.org/x/crypto/ssh"); // 对应 Go 第三方包 golang.org/x/crypto/ssh

const MaxSSHHostPublicKeyBytes = 16 << 10;
const maxSSHHostPublicKeys = 8;

/**
 * 校验并规范化多行 OpenSSH 主机公钥输入，剥离注释与选项并按 SHA-256 指纹去重。
 * 使用场景：平台管理接口保存受信任 Git SSH 主机公钥前执行格式与配额校验。
 *
 * @param {string} input 原始多行 OpenSSH 主机公钥文本。
 * @returns {[string, string[]]} 二元组 `[normalizedKeys, fingerprints]`：规范化后的公钥文本及对应的 SHA-256 指纹列表。
 */
function NormalizeSSHHostPublicKeys(input) {
  if (Buffer.byteLength(input, "utf8") > MaxSSHHostPublicKeyBytes) {
    throw new Error("SSH 主机公钥不能超过 16 KiB");
  }
  let publicKeys = "";
  const fingerprints = [];
  const seen = {};
  for (const rawLine of input.split("\n")) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    let key;
    let options;
    try {
      [key, , options] = ssh.ParseAuthorizedKey(Buffer.from(line, "utf8"));
    } catch {
      throw new Error("请输入 OpenSSH 格式的主机公钥，每行一把，例如以 ssh-ed25519 开头");
    }
    const fields = line.split(/\s+/);
    if ((options && options.length !== 0) || fields[0] !== key.Type()) {
      throw new Error("请输入 OpenSSH 格式的主机公钥，每行一把，例如以 ssh-ed25519 开头");
    }
    if (key instanceof ssh.Certificate) {
      throw new Error("请输入服务器主机公钥");
    }
    const fingerprint = ssh.FingerprintSHA256(key);
    if (seen[fingerprint]) {
      continue;
    }
    seen[fingerprint] = true;
    publicKeys += Buffer.from(ssh.MarshalAuthorizedKey(key)).toString("utf8");
    fingerprints.push(fingerprint);
    if (fingerprints.length > maxSSHHostPublicKeys) {
      throw new Error(`每个 SSH 主机最多可登记 ${maxSSHHostPublicKeys} 把公钥`);
    }
  }
  if (fingerprints.length === 0) {
    throw new Error("请输入 SSH 主机公钥");
  }
  return [publicKeys.trim(), fingerprints];
}

module.exports = {
  MaxSSHHostPublicKeyBytes,
  NormalizeSSHHostPublicKeys,
};
