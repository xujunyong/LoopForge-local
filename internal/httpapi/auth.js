"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/auth.go
 * 职责边界：处理浏览器会话 Cookie 签发/续期/清除、网关透传身份认证、本地验收登录、
 *           SSO 回调 code 兑换、登出、安全回跳地址校验与用户头像代理/本地生成。
 */

const crypto = require("crypto");
const { FallbackGuestUser } = require("../auth/client.js");
const { User: AuthUser } = require("../auth/types.js");
const { AvatarURL, SanitizeUsername, ErrPhotoNotFound, ErrInvalidUsername } = require("../auth/photo.js");
const { initialsAvatar } = require("./auth_avatar.js");
const { respond, decodeOptional } = require("./gin_helpers.js");
const { isLoopbackAddr, authRequired } = require("./auth_tokens.js");

const authCookieName = "agentflow_user";

/** 浏览器会话最长有效期（7 天，毫秒）。 */
const authSessionTTL = 7 * 24 * 60 * 60 * 1000;

/**
 * 判断已签名的浏览器会话是否超过最长有效期；AuthTime 为空时视为未过期。
 * @param {object|null} user - 认证用户对象（auth.User）。
 * @returns {boolean} 是否已过期。
 */
function authSessionExpired(user) {
  if (user == null || user.AuthTime == null) {
    return false;
  }
  const authMs = new Date(user.AuthTime).getTime();
  if (Number.isNaN(authMs) || authMs === 0) {
    return false;
  }
  return Date.now() - authMs > authSessionTTL;
}

/**
 * 认证领域 HTTP 处理器集合。
 */
class authHandlers {
  /**
   * 构造认证处理器。
   * @param {object} [deps=null] - 共享依赖对象。
   */
  constructor(deps = null) {
    if (deps != null) {
      Object.assign(this, deps);
    }
    this.deps = deps;
  }

  /**
   * 处理本地验收登录的启用状态查询与登录签发（仅限本机回环直连请求）。
   * @param {object} c - Gin 请求上下文。
   * @returns {void} 无返回值。
   */
  authLocal(c) {
    const login = String(process.env.AGENTFLOW_LOCAL_LOGIN_USER || "").trim();
    const enabled = login !== "" && isLoopbackAddr(c.Request.RemoteAddr) && c.GetHeader("X-Forwarded-For") === "" && c.GetHeader("Forwarded") === "";
    if (c.Request.Method === "GET") {
      c.JSON(200, { enabled });
      return;
    }
    let origin;
    try {
      origin = new URL(c.GetHeader("Origin"));
    } catch (_) {
      c.JSON(403, { error: "本地验收登录未启用或请求来源不允许" });
      return;
    }
    if (!enabled || origin.host !== c.Request.Host || (origin.protocol !== "http:" && origin.protocol !== "https:")) {
      c.JSON(403, { error: "本地验收登录未启用或请求来源不允许" });
      return;
    }
    const [u, ok] = this.repo.UserByLoginName(login);
    if (!ok) {
      c.JSON(404, { error: "本地验收用户不存在" });
      return;
    }
    const user = new AuthUser({
      ID: u.ID,
      StaffID: u.StaffID,
      LoginName: u.LoginName,
      ChineseName: u.ChineseName,
      DeptID: u.DeptID,
      DeptName: u.DeptName,
      AuthTime: new Date(),
      AvatarURL: AvatarURL(u.LoginName, 100),
    });
    let token;
    try {
      token = this.getAuthClient().SignUser(user);
    } catch (err) {
      respond(c, err);
      return;
    }
    this.setAuthCookie(c.Writer, c.Request, token);
    c.JSON(200, { user: this.annotateUser(user) });
  }

  /**
   * 计算 SSO 登录完成后的安全回跳地址，拒绝非本站或非法协议地址以防止开放重定向。
   * @param {object} r - HTTP 请求对象。
   * @returns {string} 合法的回跳 URL。
   */
  getReturnURL(r) {
    let proto = "http";
    if (r.TLS != null || String(r.Header.Get("X-Forwarded-Proto") || "").trim().toLowerCase() === "https") {
      proto = "https";
    }
    let host = r.Host;
    if (host === "") {
      host = this.getAuthClient().Config().AppDomain;
    }
    const origin = `${proto}://${host}`;
    for (const raw of [r.URL.Query().Get("return_url"), r.Header.Get("Referer")]) {
      const [safe, ok] = this.safeReturnURL(r, origin, raw);
      if (ok) {
        return safe;
      }
    }
    return origin + "/";
  }

  /**
   * 校验单个候选回跳地址是否为允许的本站 http(s) 地址。
   * @param {object} r - HTTP 请求对象。
   * @param {string} origin - 当前站点源地址。
   * @param {string} raw - 原始候选回跳地址。
   * @returns {[string, boolean]} 返回 [规范化 URL, 是否安全]。
   */
  safeReturnURL(r, origin, raw) {
    raw = String(raw || "").trim();
    if (raw === "" || /[\\\r\n\t]/.test(raw)) {
      return ["", false];
    }
    if (raw.startsWith("/") && !raw.startsWith("//")) {
      raw = origin + raw;
    }
    let u;
    try {
      u = new URL(raw);
    } catch (_) {
      return ["", false];
    }
    if (u.username !== "" || u.password !== "" || (u.protocol !== "http:" && u.protocol !== "https:")) {
      return ["", false];
    }
    if (!this.allowedReturnHost(r, u.hostname)) {
      return ["", false];
    }
    return [u.toString(), true];
  }

  /**
   * 判断主机名是否属于当前请求 Host 或配置的 AppDomain 及其子域。
   * @param {object} r - HTTP 请求对象。
   * @param {string} host - 待校验主机名。
   * @returns {boolean} 是否允许回跳。
   */
  allowedReturnHost(r, host) {
    host = bareHostname(host);
    if (host === "") {
      return false;
    }
    const reqHost = bareHostname(r.Host);
    if (reqHost !== "" && host === reqHost) {
      return true;
    }
    const appDomain = bareHostname(this.getAuthClient().Config().AppDomain).replace(/^\.+/, "");
    return appDomain !== "" && (host === appDomain || host.endsWith("." + appDomain));
  }

  /**
   * 将已认证用户与数据库 users 表对账：已有记录补齐 ID 与资料，缺失记录自动落库并回读 ID。
   * @param {object} user - 认证用户对象（auth.User）。
   * @param {string} source - 认证来源标签（"gateway" / "cookie"），仅用于日志。
   * @returns {void} 无返回值。
   */
  syncAuthUserRecord(user, source) {
    if (this.repo == null) {
      return;
    }
    const [existing, ok] = this.repo.UserByLoginName(user.LoginName);
    if (ok) {
      user.ID = existing.ID;
      if (existing.ChineseName !== "") {
        user.ChineseName = existing.ChineseName;
      }
      if (existing.DeptName !== "") {
        user.DeptName = existing.DeptName;
      }
      if (existing.DeptID > 0) {
        user.DeptID = existing.DeptID;
      }
      if (existing.StaffID > 0 && user.StaffID === 0) {
        user.StaffID = existing.StaffID;
      }
      return;
    }
    try {
      this.repo.PutUser(user.ToDomain());
      const [saved, savedOk] = this.repo.UserByLoginName(user.LoginName);
      if (savedOk) {
        user.ID = saved.ID;
      }
    } catch (putErr) {
      console.log(`[auth] persist ${source} user ${user.LoginName} failed: ${putErr}`);
    }
  }

  /**
   * HTTP 处理函数：返回当前登录态用户信息（按网关 Header → 签名 Cookie → 预览验收用户 → 访客顺序判定）。
   * @param {object} c - Gin 请求上下文。
   * @returns {void} 无返回值。
   */
  authCurrent(c) {
    const r = c.Request;

    const staffName = gatewayLoginName(r);
    if (staffName !== "") {
      let staffID = parseInt(getHeaderCaseInsensitive(r, "Staffid").trim(), 10) || 0;
      if (staffID === 0) {
        staffID = parseInt(getHeaderCaseInsensitive(r, "x-staff-id").trim(), 10) || 0;
      }
      const user = new AuthUser({
        StaffID: staffID,
        LoginName: staffName,
        ChineseName: staffName,
        IsGuest: false,
        AuthTime: new Date(),
      });
      this.syncAuthUserRecord(user, "gateway");
      user.AvatarURL = AvatarURL(user.LoginName, 100);
      try {
        const token = this.getAuthClient().SignUser(user);
        if (token !== "") {
          this.setAuthCookie(c.Writer, c.Request, token);
        }
      } catch (_) {
        // 签名失败不阻塞返回
      }
      c.JSON(200, { user: this.annotateUser(user), authRequired: authRequired(), appDomain: this.getAuthClient().Config().AppDomain });
      return;
    }

    try {
      const cookie = r.Cookie(authCookieName);
      if (cookie != null && cookie.Value !== "") {
        const user = this.getAuthClient().ParseSignedUser(cookie.Value);
        if (user != null && !user.IsGuest) {
          if (authSessionExpired(user)) {
            this.clearAuthCookie(c.Writer, r);
          } else {
            if (user.LoginName !== "") {
              this.syncAuthUserRecord(user, "cookie");
              user.AvatarURL = AvatarURL(user.LoginName, 100);
            }
            try {
              const token = this.getAuthClient().SignUser(user);
              if (token !== "") {
                this.setAuthCookie(c.Writer, c.Request, token);
              }
            } catch (_) {
              // 忽略续签失败
            }
            c.JSON(200, { user: this.annotateUser(user), authRequired: authRequired(), appDomain: this.getAuthClient().Config().AppDomain });
            return;
          }
        }
      }
    } catch (_) {
      // Cookie 不存在或解析失败时继续走兜底逻辑
    }

    const [previewUser, hasPreview] = this.previewLocalAuthUser();
    if (hasPreview) {
      try {
        const token = this.getAuthClient().SignUser(previewUser);
        if (token !== "") {
          this.setAuthCookie(c.Writer, c.Request, token);
        }
      } catch (_) {
        // 忽略签名失败
      }
      c.JSON(200, { user: this.annotateUser(previewUser), authRequired: false, appDomain: this.getAuthClient().Config().AppDomain });
      return;
    }

    const returnURL = this.getReturnURL(r);
    const loginURL = this.getAuthClient().LoginURL(returnURL);
    c.JSON(200, {
      user: FallbackGuestUser(),
      loginUrl: loginURL,
      authRequired: authRequired(),
      appDomain: this.getAuthClient().Config().AppDomain,
    });
  }

  /**
   * HTTP 处理函数：使用 SSO 授权码兑换登录身份并下发签名 Cookie。
   * @param {object} c - Gin 请求上下文。
   * @returns {void} 无返回值。
   */
  authExchange(c) {
    const r = c.Request;
    let code = String(c.Query("code") || "").trim();
    if (code === "" && r.Method === "POST") {
      const req = { code: "" };
      if (decodeOptional(c, req)) {
        code = String(req.code || "").trim();
      }
    }
    if (code === "") {
      c.JSON(400, { error: "code is required" });
      return;
    }
    let user;
    try {
      user = this.getAuthClient().ExchangeCode(r.Context(), code);
      if (user == null) {
        user = FallbackGuestUser();
      }
    } catch (_) {
      user = FallbackGuestUser();
    }
    if (user != null && !user.IsGuest && user.LoginName !== "" && this.repo != null) {
      try {
        this.repo.PutUser(user.ToDomain());
        const [saved, ok] = this.repo.UserByLoginName(user.LoginName);
        if (ok) {
          user.ID = saved.ID;
        }
      } catch (putErr) {
        console.log(`[auth] persist user ${user.LoginName} failed: ${putErr}`);
      }
    }
    if (user != null && !user.IsGuest && user.LoginName !== "") {
      user.AvatarURL = AvatarURL(user.LoginName, 100);
    }
    try {
      const token = this.getAuthClient().SignUser(user);
      if (token !== "") {
        this.setAuthCookie(c.Writer, c.Request, token);
      }
    } catch (_) {
      // 忽略签名失败
    }
    c.JSON(200, { user: this.annotateUser(user), authRequired: authRequired(), appDomain: this.getAuthClient().Config().AppDomain });
  }

  /**
   * HTTP 处理函数：清除登录 Cookie 并返回访客身份。
   * @param {object} c - Gin 请求上下文。
   * @returns {void} 无返回值。
   */
  authLogout(c) {
    this.clearAuthCookie(c.Writer, c.Request);
    c.JSON(200, { user: FallbackGuestUser() });
  }

  /**
   * 写入已签名的业务登录 Cookie（HttpOnly、SameSite=Lax）。
   * @param {object} w - HTTP 响应写入器。
   * @param {object} r - HTTP 请求对象。
   * @param {string} signedToken - 签名后的会话令牌。
   * @returns {void} 无返回值。
   */
  setAuthCookie(w, r, signedToken) {
    const cookie = {
      Name: authCookieName,
      Value: signedToken,
      Path: "/",
      HttpOnly: true,
      SameSite: "Lax",
      Secure: secureRequest(r),
      MaxAge: Math.floor(authSessionTTL / 1000),
    };
    const host = bareHostname(r.Host);
    const appDomain = this.getAuthClient().Config().AppDomain;
    if (appDomain !== "" && (host === appDomain || host.endsWith("." + appDomain))) {
      cookie.Domain = appDomain;
    }
    w.SetCookie(cookie);
  }

  /**
   * 清除业务登录 Cookie（MaxAge=-1、Expires=Epoch）。
   * @param {object} w - HTTP 响应写入器。
   * @param {object} r - HTTP 请求对象。
   * @returns {void} 无返回值。
   */
  clearAuthCookie(w, r) {
    const cookie = {
      Name: authCookieName,
      Value: "",
      Path: "/",
      HttpOnly: true,
      SameSite: "Lax",
      Secure: secureRequest(r),
      MaxAge: -1,
      Expires: new Date(0),
    };
    const host = bareHostname(r.Host);
    const appDomain = this.getAuthClient().Config().AppDomain;
    if (appDomain !== "" && (host === appDomain || host.endsWith("." + appDomain))) {
      cookie.Domain = appDomain;
    }
    w.SetCookie(cookie);
  }

  /**
   * HTTP 处理函数：返回用户头像（未配置外部头像服务时生成本地首字母 SVG，否则代理上游头像）。
   * @param {object} c - Gin 请求上下文。
   * @returns {void} 无返回值。
   */
  authPhoto(c) {
    let username = String(c.Param("username") || "").trim();
    let specStr = String(c.Param("spec") || "").trim();
    if (username === "") {
      username = String(c.Query("username") || "").trim();
    }
    if (specStr === "") {
      specStr = String(c.Query("spec") || "").trim();
    }
    if (username === "") {
      const [curUser, ok] = this.requestUser(c.Request, false);
      if (ok && curUser != null && !curUser.IsGuest && curUser.LoginName !== "") {
        username = curUser.LoginName;
      }
    }
    if (username === "") {
      c.JSON(400, { error: "username is required" });
      return;
    }
    let spec = 100;
    if (specStr !== "") {
      const s = parseInt(specStr, 10);
      if (!Number.isNaN(s) && s > 0) {
        spec = s;
      }
    }
    if (this.getAuthClient().Config().AuthHost === "") {
      let name;
      try {
        name = SanitizeUsername(username);
      } catch (_) {
        c.JSON(400, { error: "invalid username" });
        return;
      }
      c.Header("Cache-Control", "public, max-age=86400");
      c.Data(200, "image/svg+xml", initialsAvatar(name));
      return;
    }
    try {
      const [data, contentType] = this.getAuthClient().FetchPhoto(c.Request.Context(), username, spec);
      c.Header("Content-Type", contentType);
      c.Header("Cache-Control", "public, max-age=86400");
      c.Data(200, contentType, data);
    } catch (err) {
      if (err === ErrPhotoNotFound) {
        c.JSON(404, { error: "photo not found" });
        return;
      }
      if (err === ErrInvalidUsername) {
        c.JSON(400, { error: "invalid username" });
        return;
      }
      c.JSON(502, { error: err.message || String(err) });
    }
  }
}

/**
 * 读取环境变量判断是否信任认证网关透传的身份 Header。
 * @returns {boolean} 是否启用信任。
 */
function trustGatewayIdentityHeaders() {
  return parseBoolEnv(process.env.AGENTFLOW_TRUST_IDENTITY_HEADERS);
}

const gatewayIdentitySecretHeader = "X-AgentFlow-Gateway-Secret";

/**
 * 校验认证网关透传请求并提取登录名；非回环来源、密钥不匹配或未经密钥保护的转发请求一律拒绝。
 * @param {object} r - HTTP 请求对象。
 * @returns {string} 提取的员工登录名，校验不通过时返回空字符串。
 */
function gatewayLoginName(r) {
  if (!trustGatewayIdentityHeaders() || !isLoopbackAddr(r.RemoteAddr)) {
    return "";
  }
  const secret = String(process.env.AGENTFLOW_IDENTITY_HEADER_SECRET || "").trim();
  if (secret !== "") {
    const provided = Buffer.from(String(r.Header.Get(gatewayIdentitySecretHeader) || "").trim(), "utf8");
    const expected = Buffer.from(secret, "utf8");
    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
      return "";
    }
  } else if (r.Header.Get("X-Forwarded-For") !== "" || r.Header.Get("Forwarded") !== "" || r.Header.Get("X-Real-IP") !== "") {
    return "";
  }
  let login = getHeaderCaseInsensitive(r, "Staffname").trim();
  if (login === "") {
    login = getHeaderCaseInsensitive(r, "x-staff-name").trim();
  }
  return login;
}

/**
 * 判断当前请求是否为安全（HTTPS）连接或已显式开启安全 Cookie。
 * @param {object} r - HTTP 请求对象。
 * @returns {boolean} 是否需要设置 Secure Cookie。
 */
function secureRequest(r) {
  if (r.TLS != null || String(r.Header.Get("X-Forwarded-Proto") || "").trim().toLowerCase() === "https") {
    return true;
  }
  return parseBoolEnv(process.env.AGENTFLOW_SECURE_COOKIES);
}

/**
 * 大小写不敏感地读取 HTTP 请求头的值。
 * @param {object} r - HTTP 请求对象。
 * @param {string} key - Header 名称。
 * @returns {string} Header 值，不存在时返回空字符串。
 */
function getHeaderCaseInsensitive(r, key) {
  const direct = r.Header.Get(key);
  if (direct !== "") {
    return direct;
  }
  const keyLower = key.toLowerCase();
  for (const [k, vals] of Object.entries(r.Header || {})) {
    if (k.toLowerCase() === keyLower && Array.isArray(vals) && vals.length > 0) {
      return vals[0];
    }
  }
  return "";
}

/**
 * 剥离主机地址中的端口、IPv6 方括号和尾部点号，并统一转为小写。
 * @param {string} hostport - 主机或主机:端口字符串。
 * @returns {string} 纯主机名。
 */
function bareHostname(hostport) {
  hostport = String(hostport || "").trim();
  if (hostport.startsWith("[")) {
    const end = hostport.indexOf("]");
    if (end > 0) {
      hostport = hostport.slice(1, end);
    }
  } else {
    const colon = hostport.lastIndexOf(":");
    if (colon > 0 && hostport.indexOf(":") === colon) {
      hostport = hostport.slice(0, colon);
    }
  }
  return hostport.replace(/^\[+|\]+$/g, "").replace(/\.+$/, "").toLowerCase();
}

/**
 * 解析布尔类型环境变量（兼容 Go strconv.ParseBool）。
 * @param {string|undefined} raw - 环境变量原始值。
 * @returns {boolean} 解析结果。
 */
function parseBoolEnv(raw) {
  switch (String(raw || "").trim().toLowerCase()) {
    case "1":
    case "t":
    case "true":
      return true;
    default:
      return false;
  }
}

module.exports = {
  authCookieName,
  authSessionTTL,
  authSessionExpired,
  authHandlers,
  trustGatewayIdentityHeaders,
  gatewayIdentitySecretHeader,
  gatewayLoginName,
  secureRequest,
  getHeaderCaseInsensitive,
  bareHostname,
};
