// assistant_acceptance.js —— 对应 Go 文件：internal/httpapi/assistant_acceptance.go
//
// 文件作用与职责边界：
// 提供一次性验收测试环境的只读凭据提取与本地播种工具：
// 从远端生产 MySQL 只读查询指定用户的 CodeBuddy 与 GitHub 凭据（`LookupCodeBuddyCredentialReadOnly`），
// 并在本地临时测试库中写入验收用户、凭据、验收项目与原生沙箱配置（`SeedAssistantAcceptance`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `github.com/go-sql-driver/mysql` 为第三方包，按规则直接 `require("github.com/go-sql-driver/mysql")`；
// - Go 的 `(值, error)` 译为成功返回值、失败 `throw Error`。

"use strict";

const mysqldriver = require("github.com/go-sql-driver/mysql");

const { SandboxProfile, SandboxDriverNative } = require("../domain/assets.js");
const { Project, ProjectMember } = require("../domain/project.js");
const {
  User,
  GitHTTPCredential,
  GitHTTPCredentialSecret,
  GitPlatformGitHub,
} = require("../domain/user.js");
const { UserCredentialUpdate } = require("../repo/users.js");

const assistantAcceptanceLogin = "example-maintainer";
const assistantAcceptanceProjectID = "assistant-test";
const assistantAcceptanceSandboxID = "assistant-native";

/**
 * 仅用于一次性验收数据库的生产用户凭据本地副本（对应 Go `AssistantAcceptanceIdentity` 结构体）。
 */
class AssistantAcceptanceIdentity {
  /**
   * 创建验收身份对象，按 Go 零值初始化字段。
   *
   * @param {Partial<AssistantAcceptanceIdentity>} [init={}] 可选初始字段值。
   * @returns {AssistantAcceptanceIdentity} 新的 `AssistantAcceptanceIdentity` 实例。
   */
  constructor(init = {}) {
    this.LoginName = init.LoginName ?? "";
    this.StaffID = init.StaffID ?? 0;
    this.ChineseName = init.ChineseName ?? "";
    this.DeptID = init.DeptID ?? 0;
    this.DeptName = init.DeptName ?? "";
    this.CodeBuddyAPIKey = init.CodeBuddyAPIKey ?? "";
    this.CodeBuddyInternetEnvironment = init.CodeBuddyInternetEnvironment ?? "";
    this.GitToken = init.GitToken ?? "";
  }
}

/**
 * 为只读 MySQL DSN 补齐 `utf8mb4` 字符集与 `parseTime=true&loc=UTC` 参数。
 *
 * @param {string} dsn 原始 MySQL DSN。
 * @returns {string} 补齐参数后的 DSN。
 */
function mysqlReadDSN(dsn) {
  dsn = (dsn ?? "").trim();
  if (!dsn.includes("charset=")) {
    dsn += dsn.includes("?")
      ? "&charset=utf8mb4&collation=utf8mb4_unicode_ci"
      : "?charset=utf8mb4&collation=utf8mb4_unicode_ci";
  }
  if (!dsn.includes("parseTime=")) {
    dsn += "&parseTime=true&loc=UTC";
  }
  return dsn;
}

/**
 * 判断 MySQL DSN 是否指向本机回环地址（`127.0.0.1` 或 `localhost`）。
 *
 * @param {string} dsn MySQL DSN。
 * @returns {boolean} 是否为本机回环连接串。
 */
function loopbackMySQLDSN(dsn) {
  return (dsn ?? "").includes("tcp(127.0.0.1:") || (dsn ?? "").includes("tcp(localhost:");
}

/**
 * 通过单条只读 `SELECT` 从远端 MySQL 复制指定用户的 CodeBuddy API Key 与 GitHub Token（绝不执行写操作）。
 *
 * @param {AbortSignal} ctx 查询取消信号。
 * @param {string} dsn 生产 MySQL 只读 DSN。
 * @param {string} login 目标用户登录名。
 * @returns {AssistantAcceptanceIdentity} 查询得到的用户验收凭据对象。
 */
function LookupCodeBuddyCredentialReadOnly(ctx, dsn, login) {
  login = (login ?? "").trim();
  dsn = (dsn ?? "").trim();
  if (login === "" || dsn === "") {
    throw new Error("missing production DSN or login");
  }
  let cfg;
  try {
    cfg = mysqldriver.ParseDSN(dsn);
  } catch (err) {
    throw new Error(`production MySQL DSN: ${err.message}`, { cause: err });
  }
  cfg.Timeout = 10 * 1000;
  cfg.ReadTimeout = 10 * 1000;
  cfg.WriteTimeout = 10 * 1000;
  cfg.AllowNativePasswords = true;
  const db = mysqldriver.Open("mysql", cfg.FormatDSN());
  try {
    db.SetMaxOpenConns(1);
    db.SetMaxIdleConns(1);
    db.PingContext(ctx);
    const row = db.QueryRowContext(
      ctx,
      `
SELECT COALESCE(u.staff_id, 0), COALESCE(u.chinese_name, ''), COALESCE(u.dept_id, 0), COALESCE(u.dept_name, ''),
       COALESCE(c.codebuddy_api_key, ''),
       COALESCE(c.codebuddy_internet_environment, ''),
       COALESCE((SELECT token FROM user_git_http_credentials h WHERE h.user_id=u.id AND h.host='github.com'), '')
  FROM users u
  LEFT JOIN user_configs c ON c.user_id = u.id
 WHERE u.login_name = ?
 LIMIT 1`,
      login
    );
    if (!row) {
      throw new Error(`user ${login} not found`);
    }
    const ident = new AssistantAcceptanceIdentity({
      LoginName: login,
      StaffID: row.staff_id ?? 0,
      ChineseName: row.chinese_name ?? "",
      DeptID: row.dept_id ?? 0,
      DeptName: row.dept_name ?? "",
      CodeBuddyAPIKey: row.codebuddy_api_key ?? "",
      CodeBuddyInternetEnvironment: row.codebuddy_internet_environment ?? "",
      GitToken: (row.git_token ?? "").trim(),
    });
    if (ident.CodeBuddyAPIKey.trim() === "") {
      throw new Error(`user ${login} has no CodeBuddy API Key`);
    }
    if (ident.CodeBuddyInternetEnvironment === "") {
      ident.CodeBuddyInternetEnvironment = "ioa";
    }
    return ident;
  } finally {
    if (db && typeof db.Close === "function") {
      db.Close();
    }
  }
}

/**
 * 将验收用户、CodeBuddy/GitHub 凭据、验收项目与原生沙箱写入本地一次性存储。
 *
 * @param {Object} st 仓库存储实例（`repo.Store`）。
 * @param {AssistantAcceptanceIdentity} ident 验收身份凭据。
 * @returns {User} 已持久化且含凭据的用户对象。
 */
function SeedAssistantAcceptance(st, ident) {
  if ((ident.LoginName ?? "").trim() === "" || (ident.CodeBuddyAPIKey ?? "").trim() === "") {
    throw new Error("acceptance identity is incomplete");
  }
  if (!ident.ChineseName) {
    ident.ChineseName = ident.LoginName;
  }
  st.PutUser(
    new User({
      LoginName: ident.LoginName,
      StaffID: ident.StaffID,
      ChineseName: ident.ChineseName,
      DeptID: ident.DeptID,
      DeptName: ident.DeptName,
      CodeBuddyAPIKey: ident.CodeBuddyAPIKey,
      CodeBuddyInternetEnvironment: ident.CodeBuddyInternetEnvironment,
    })
  );
  let [user, ok] = st.UserByLoginName(ident.LoginName);
  if (!ok) {
    throw new Error("acceptance user missing after insert");
  }
  st.UpdateUserCredentials(
    user.ID,
    new UserCredentialUpdate({
      CodeBuddyAPIKey: ident.CodeBuddyAPIKey,
      CodeBuddyInternetEnvironment: ident.CodeBuddyInternetEnvironment,
    })
  );
  if (ident.GitToken !== "") {
    let existingID = "";
    const listed = st.GitHTTPCredentials(user.ID);
    for (const credential of listed ?? []) {
      if (credential.Host === "github.com") {
        existingID = credential.ID;
      }
    }
    st.SaveGitHTTPCredential(
      user.ID,
      existingID,
      new GitHTTPCredentialSecret({
        GitHTTPCredential: new GitHTTPCredential({
          Name: "GitHub",
          Host: "github.com",
          Platform: GitPlatformGitHub,
        }),
        Token: ident.GitToken,
      })
    );
  }
  [user, ok] = st.UserByLoginName(ident.LoginName);
  if (!ok || (user.CodeBuddyAPIKey ?? "").trim() === "") {
    throw new Error("acceptance credential was not stored");
  }
  st.PutProject(
    new Project({
      ID: assistantAcceptanceProjectID,
      Key: "AST",
      Name: "AI 助手验收",
      Description: "Disposable project for assistant acceptance tests",
      Color: "#526cdb",
      OwnerID: user.ID,
      Members: [new ProjectMember({ UserID: user.ID, Role: "maintainer" })],
    })
  );
  st.PutSandbox(
    new SandboxProfile({
      ID: assistantAcceptanceSandboxID,
      Name: "助手验收沙箱",
      ProjectID: assistantAcceptanceProjectID,
      Driver: SandboxDriverNative,
    })
  );
  return user;
}

module.exports = {
  assistantAcceptanceLogin,
  assistantAcceptanceProjectID,
  assistantAcceptanceSandboxID,
  AssistantAcceptanceIdentity,
  mysqlReadDSN,
  loopbackMySQLDSN,
  LookupCodeBuddyCredentialReadOnly,
  SeedAssistantAcceptance,
};
