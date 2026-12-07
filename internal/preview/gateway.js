// gateway.js —— 对应 Go 文件：internal/preview/gateway.go
//
// 文件作用与职责边界：
// 实现静态预览网关的 HTTP 服务入口（`Service.prototype.ServeHTTP`）与越界导航回流（`StrayNavigationTarget`）：
// 解析预览会话令牌、续期会话、从存储按需提取归档成员（支持 SPA 回退）、
// 注入 `<base>`、视口样式、后端请求拦截脚本（`backend_intercept.js`）与 History 垫片（`history_shim.js`）、
// 重写 HTML/CSS/JS 中的根相对资源路径，并附加安全响应头与 CSP 策略。
//
// Go 与 JS 语法差异说明：
// - Go 的 `//go:embed backend_intercept.js` 与 `//go:embed history_shim.js` 译为同步读取同目录原生文件（严禁修改原生文件）；
// - Go 的 `sync.Mutex`（`s.routedMu`）在单线程 JS 中直接略去；
// - Go 的 `(s *Service)` 跨文件方法挂载在 `Service.prototype` 上。

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { ReadTarZstMember, UsesHistoryAPI } = require("./archive.js");
const { PreviewBasePath, ParsePreviewPath, SanitizeArchiveMember } = require("./path.js");
const { Service } = require("./service.js");

const previewBackendInterceptJS = fs.readFileSync(path.join(__dirname, "backend_intercept.js"), "utf8");
const previewHistoryShimJS = fs.readFileSync(path.join(__dirname, "history_shim.js"), "utf8");

const maxRewrittenHTML = 2 << 20;

const previewMimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".map": "application/json",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

const rootAttrRe = /(\s(?:src|href|poster|action)\s*=\s*(['"]))(\/[^/][^'"]*)/gi;
const jsRootAssetRe = /([`'"])(\/(?:assets|static|chunks|media|fonts|css|js|img|images)(?:\/[^`'"]*)?)/g;
const referrerMetaRe = /<meta\b[^>]*?\sname\s*=\s*(?:"referrer"|'referrer'|referrer\b)[^>]*>/gi;

/**
 * 处理 `/preview/{token}/...` 静态预览网关 HTTP 请求：校验会话、续期、读取归档成员、重写 HTML/CSS/JS 并输出安全响应头。
 * 使用场景：HTTP 服务器挂载 `/preview/` 前缀路由。
 *
 * @param {Object} w HTTP 响应写入器（`http.ResponseWriter`）。
 * @param {Object} r HTTP 请求对象（`*http.Request`）。
 * @returns {void} 无返回值。
 */
Service.prototype.ServeHTTP = function ServeHTTP(w, r) {
  const reqPath = r.URL?.Path ?? r.url ?? "";
  const [token, initialRel, ok] = ParsePreviewPath(reqPath);
  if (!ok) {
    w.NotFound ? w.NotFound() : w.WriteHeader(404);
    return;
  }
  const prefix = PreviewBasePath(token);
  if (reqPath.replace(/\/$/, "") === prefix && !reqPath.endsWith("/")) {
    w.Redirect(prefix + "/", 302);
    return;
  }
  const [session, preview, sessionOK] = this.LookupSession(token);
  if (!sessionOK) {
    w.Error("preview session expired", 403);
    return;
  }
  this.RenewSession(session);
  let rel = initialRel;
  if (rel === "" || reqPath.endsWith("/")) {
    rel = preview.EntryFile;
  }
  let body;
  let name;
  try {
    [body, name] = this.memberBytes(r, preview, rel);
  } catch {
    w.NotFound ? w.NotFound() : w.WriteHeader(404);
    return;
  }
  const ext = path.posix.extname(name).toLowerCase();
  if (ext === ".html" || ext === ".htm") {
    body = rewritePreviewHTML(body, prefix, session.BackendURL, this.routedBundle(r, preview));
  } else if (ext === ".css") {
    body = Buffer.from(rewriteCSSURLs(body.toString("utf8"), prefix), "utf8");
  } else if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    body = Buffer.from(rewriteJSRootURLs(body.toString("utf8"), prefix), "utf8");
  }
  this.writePreviewHeaders(w, name, session.BackendURL);
  w.ServeContent(name, preview.UpdatedAt, body);
};

/**
 * 将预览文档误导航到站点根路径的页面跳转（如 `location.href = "/login"`、`<a href="/x">` 或表单提交）
 * 根据 `Referer` 与 `Sec-Fetch-Site` 映射回该预览会话前缀下。
 * 使用场景：主路由兜底中间件拦截从预览页面逸出的导航请求。
 *
 * @param {Object} r HTTP 请求对象。
 * @returns {[string, boolean]} 二元组 `[redirectTarget, matched]`。
 */
Service.prototype.StrayNavigationTarget = function StrayNavigationTarget(r) {
  if (!isNavigation(r)) {
    return ["", false];
  }
  let ref;
  try {
    ref = new URL(r.Referer ? r.Referer() : r.Header?.Get("Referer") ?? "");
  } catch {
    return ["", false];
  }
  if (ref.host === "") {
    return ["", false];
  }
  const [token, , ok] = ParsePreviewPath(ref.pathname);
  if (!ok) {
    return ["", false];
  }
  const fetchSite = r.Header?.Get("Sec-Fetch-Site") ?? "";
  switch (fetchSite) {
    case "same-origin":
      break;
    case "":
      // 浏览器仅在 HTTPS 下发送 Sec-Fetch-* 头，明文 HTTP 部署回退比对 Host。
      if (
        ref.host.toLowerCase() !== (r.Host ?? "").toLowerCase() &&
        ref.host.toLowerCase() !== (this.cfg.PublicHost ?? "").toLowerCase()
      ) {
        return ["", false];
      }
      break;
    default:
      return ["", false];
  }
  const escapedPath = r.URL?.EscapedPath ? r.URL.EscapedPath() : r.URL?.Path ?? "";
  let target = PreviewBasePath(token) + escapedPath;
  if ((r.URL?.RawQuery ?? "") !== "") {
    target += "?" + r.URL.RawQuery;
  }
  return [target, true];
};

/**
 * 判断 HTTP 请求是否为浏览器页面导航请求。
 *
 * @param {Object} r HTTP 请求对象。
 * @returns {boolean} 是否为页面导航请求。
 */
function isNavigation(r) {
  const mode = r.Header?.Get("Sec-Fetch-Mode") ?? "";
  if (mode !== "") {
    return mode === "navigate";
  }
  const method = r.Method ?? "";
  const accept = r.Header?.Get("Accept") ?? "";
  return (method === "GET" || method === "HEAD") && accept.includes("text/html");
}

/**
 * 读取归档成员字节，若未命中且启用 `SPAFallback` 且客户端接受 HTML 则回退到 `preview.EntryFile`。
 *
 * @param {Object} r HTTP 请求对象。
 * @param {Object} preview 预览记录对象。
 * @param {string} rel 请求的归档相对路径。
 * @returns {[Buffer, string]} 二元组 `[body, resolvedName]`。
 */
Service.prototype.memberBytes = function memberBytes(r, preview, rel) {
  const safe = SanitizeArchiveMember(rel);
  try {
    const body = this.readMember(r, preview, safe);
    return [body, safe];
  } catch (err) {
    if (preview.SPAFallback && acceptsHTML(r)) {
      const body = this.readMember(r, preview, preview.EntryFile);
      return [body, preview.EntryFile];
    }
    throw err;
  }
};

/**
 * 返回预览记录对应的内容寻址存储键（优先 `StorageKey`，否则回退 `ContentSHA256`）。
 * 使用场景：`gateway.js` 与 `download.js` 打开存储归档时定位键名。
 *
 * @param {Object} preview 预览记录对象（`domain.RunPreview`）。
 * @returns {string} 存储键字符串。
 */
function bundleKey(preview) {
  if ((preview.StorageKey ?? "") !== "") {
    return preview.StorageKey;
  }
  return preview.ContentSHA256 ?? "";
}

/**
 * 判断预览归档是否包含客户端路由（调用 History API），结果按内容寻址键缓存在内存中。
 *
 * @param {Object} r HTTP 请求对象。
 * @param {Object} preview 预览记录对象。
 * @returns {boolean} 是否为客户端路由应用。
 */
Service.prototype.routedBundle = function routedBundle(r, preview) {
  const key = bundleKey(preview);
  if (this.routed && Object.prototype.hasOwnProperty.call(this.routed, key)) {
    return this.routed[key];
  }
  let obj;
  try {
    [obj] = this.store.Open(r.Context ? r.Context() : null, key);
  } catch {
    return true;
  }
  let routed;
  try {
    routed = UsesHistoryAPI(obj, this.limits());
  } catch {
    return true;
  } finally {
    obj.Close();
  }
  if (this.routed == null) {
    this.routed = {};
  }
  this.routed[key] = routed;
  return routed;
};

/**
 * 从存储打开预览归档并读取指定成员的原始字节。
 *
 * @param {Object} r HTTP 请求对象。
 * @param {Object} preview 预览记录对象。
 * @param {string} name 归档成员相对路径。
 * @returns {Buffer} 文件字节内容。
 */
Service.prototype.readMember = function readMember(r, preview, name) {
  const key = bundleKey(preview);
  if (key === "") {
    const err = new Error("file does not exist");
    err.code = "ENOENT";
    throw err;
  }
  const [obj] = this.store.Open(r.Context ? r.Context() : null, key);
  try {
    return ReadTarZstMember(obj, name, this.limits());
  } finally {
    obj.Close();
  }
};

/**
 * 为预览静态资源响应设置 `Content-Type`、安全头、`Referrer-Policy`、`Permissions-Policy`、CSP 与缓存策略。
 *
 * @param {Object} w HTTP 响应写入器。
 * @param {string} name 响应文件名。
 * @param {string} backend 预览会话绑定的后端源地址。
 * @returns {void} 无返回值。
 */
Service.prototype.writePreviewHeaders = function writePreviewHeaders(w, name, backend) {
  const ext = path.posix.extname(name).toLowerCase();
  const ctype = previewMimeTypes[ext] ?? "application/octet-stream";
  const hdr = w.Header();
  hdr.Set("Content-Type", ctype);
  hdr.Set("X-Content-Type-Options", "nosniff");
  hdr.Set("Referrer-Policy", "same-origin");
  hdr.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()");
  hdr.Set("Content-Security-Policy", this.previewCSP(backend));
  hdr.Set("Cache-Control", "no-cache");
  if (ext !== ".html" && ext !== ".htm" && name.includes(".")) {
    hdr.Set("Cache-Control", "public, max-age=31536000, immutable");
  }
};

/**
 * 构造预览沙箱 iframe 的 `Content-Security-Policy` 策略串。
 *
 * @param {string} backend 允许 `connect-src` 访问的后端地址。
 * @returns {string} CSP 响应头值。
 */
Service.prototype.previewCSP = function previewCSP(backend) {
  let ancestors = (this.cfg.FrameAncestors ?? "").trim();
  if (ancestors === "") {
    ancestors = "'self'";
  } else if (!ancestors.includes("'self'")) {
    ancestors = "'self' " + ancestors;
  }
  let connect = "'none'";
  const origin = backendOrigin(backend);
  if (origin !== "") {
    connect = "'self' " + origin;
  }
  return (
    "sandbox allow-scripts allow-forms allow-modals allow-downloads allow-same-origin; frame-ancestors " +
    ancestors +
    "; base-uri 'self'; connect-src " +
    connect +
    "; form-action 'self'"
  );
};

/**
 * 提取后端地址的 `scheme://host` 源标识；非法或非 HTTP(S) 返回 `""`。
 *
 * @param {string} raw 原始后端 URL。
 * @returns {string} `scheme://host` 或 `""`。
 */
function backendOrigin(raw) {
  let u;
  try {
    u = new URL((raw ?? "").trim());
  } catch {
    return "";
  }
  const scheme = u.protocol.replace(/:$/, "");
  if (u.host === "" || (scheme !== "http" && scheme !== "https")) {
    return "";
  }
  return scheme + "://" + u.host;
}

/**
 * 判断请求的 `Accept` 头是否接受 HTML 响应。
 *
 * @param {Object} r HTTP 请求对象。
 * @returns {boolean} 是否接受 HTML。
 */
function acceptsHTML(r) {
  const accept = r.Header?.Get("Accept") ?? "";
  return accept === "" || accept.includes("text/html") || accept.includes("*/*");
}

/**
 * 对静态预览 HTML 执行全套重写与脚本注入（`<base>`、`referrer`、视口样式、后端拦截、History 垫片、根路径与 CSS URL）。
 *
 * @param {Buffer} body 原始 HTML 字节。
 * @param {string} prefix 预览路径前缀。
 * @param {string} backend 后端地址。
 * @param {boolean} routed 是否为客户端路由应用。
 * @returns {Buffer} 重写后的 HTML 字节。
 */
function rewritePreviewHTML(body, prefix, backend, routed) {
  if (body.length > maxRewrittenHTML) {
    return body;
  }
  let html = injectBaseTag(body.toString("utf8"), prefix);
  html = rewriteReferrerMeta(html);
  html = injectPreviewViewport(html);
  html = injectPreviewBackend(html, prefix, backend);
  html = injectPreviewHistory(html, prefix, routed);
  html = rewriteRootRelativeRefs(html, prefix);
  html = rewriteCSSURLs(html, prefix);
  return Buffer.from(html, "utf8");
}

/**
 * 在未声明 `<base>` 的 HTML 文档中注入指向预览前缀的 `<base href="...">` 标签。
 *
 * @param {string} html HTML 文本。
 * @param {string} prefix 预览路径前缀。
 * @returns {string} 注入后的 HTML 文本。
 */
function injectBaseTag(html, prefix) {
  if (html.toLowerCase().includes("<base")) {
    return html;
  }
  let href = prefix || "/";
  if (!href.endsWith("/")) {
    href += "/";
  }
  const tag = `<base href="${href}">`;
  const [out, ok] = insertAfterHeadOpen(html, tag);
  if (ok) {
    return out;
  }
  return tag + html;
}

/**
 * 将标签插入首个 `<head>` 或 `<head ...>` 开标签之后（忽略大小写）。
 *
 * @param {string} html HTML 文本。
 * @param {string} tag 待插入标签片段。
 * @returns {[string, boolean]} 二元组 `[updatedHTML, inserted]`。
 */
function insertAfterHeadOpen(html, tag) {
  const lower = html.toLowerCase();
  const plainIdx = lower.indexOf("<head>");
  if (plainIdx >= 0) {
    const at = plainIdx + "<head>".length;
    return [html.slice(0, at) + tag + html.slice(at), true];
  }
  const attrIdx = lower.indexOf("<head ");
  if (attrIdx >= 0) {
    const end = html.indexOf(">", attrIdx);
    if (end >= 0) {
      const at = end + 1;
      return [html.slice(0, at) + tag + html.slice(at), true];
    }
  }
  return [html, false];
}

/**
 * 将标签插入首个 `</head>` 闭标签之前（忽略大小写）。
 *
 * @param {string} html HTML 文本。
 * @param {string} tag 待插入标签片段。
 * @returns {[string, boolean]} 二元组 `[updatedHTML, inserted]`。
 */
function insertBeforeHeadClose(html, tag) {
  const idx = html.toLowerCase().indexOf("</head>");
  if (idx >= 0) {
    return [html.slice(0, idx) + tag + html.slice(idx), true];
  }
  return [html, false];
}

/**
 * 将页面自带的 `<meta name="referrer">` 统一改写为 `same-origin`，保证 `StrayNavigationTarget` 能收到同源 Referer。
 *
 * @param {string} html HTML 文本。
 * @returns {string} 改写后的 HTML 文本。
 */
function rewriteReferrerMeta(html) {
  return html.replace(referrerMetaRe, '<meta name="referrer" content="same-origin">');
}

/**
 * 注入全屏视口基础样式标签，确保静态预览在 iframe 内占满高度且无默认边距。
 *
 * @param {string} html HTML 文本。
 * @returns {string} 注入后的 HTML 文本。
 */
function injectPreviewViewport(html) {
  const tag = `<style data-af-preview-viewport>html,body{height:100%;min-height:100%;margin:0}</style>`;
  if (html.includes("data-af-preview-viewport")) {
    return html;
  }
  const [out, ok] = insertBeforeHeadClose(html, tag);
  if (ok) {
    return out;
  }
  return tag + html;
}

/**
 * 当配置了 `backend` 地址时，在 `<head>` 顶部注入 `backend_intercept.js` 脚本以重定向运行时接口请求。
 *
 * @param {string} html HTML 文本。
 * @param {string} prefix 预览路径前缀。
 * @param {string} backend 后端源地址。
 * @returns {string} 注入后的 HTML 文本。
 */
function injectPreviewBackend(html, prefix, backend) {
  backend = (backend ?? "").trim();
  if (backend === "" || html.includes("data-af-preview-backend")) {
    return html;
  }
  if (previewBackendInterceptJS.includes("</script>")) {
    return html;
  }
  const raw = JSON.stringify(backend);
  const prefixJSON = JSON.stringify((prefix ?? "").replace(/\/+$/, ""));
  const intercept = previewBackendInterceptJS.replace("__AF_PREFIX__", prefixJSON);
  const tag = `<script data-af-preview-backend>window.__AGENTFLOW_PREVIEW_BACKEND__=${raw};${intercept}</script>`;
  const [out, ok] = insertAfterHeadOpen(html, tag);
  if (ok) {
    return out;
  }
  return tag + html;
}

/**
 * 在 `</head>` 之前注入 `history_shim.js` 脚本，屏蔽预览路径前缀对前端路由器的干扰。
 *
 * @param {string} html HTML 文本。
 * @param {string} prefix 预览路径前缀。
 * @param {boolean} routed 是否检测到 History API 客户端路由。
 * @returns {string} 注入后的 HTML 文本。
 */
function injectPreviewHistory(html, prefix, routed) {
  prefix = (prefix ?? "").replace(/\/+$/, "");
  if (prefix === "" || html.includes("data-af-preview-history") || previewHistoryShimJS.includes("</script>")) {
    return html;
  }
  const prefixJSON = JSON.stringify(prefix);
  const shim = previewHistoryShimJS
    .replaceAll("__AF_PREFIX__", prefixJSON)
    .replaceAll("__AF_ROUTED__", String(Boolean(routed)));
  const tag = `<script data-af-preview-history>${shim}</script>`;
  const [out, ok] = insertBeforeHeadClose(html, tag);
  if (ok) {
    return out;
  }
  return tag + html;
}

/**
 * 重写 HTML 标签中 `src`/`href`/`poster`/`action` 的根相对路径，加上预览前缀。
 *
 * @param {string} html HTML 文本。
 * @param {string} prefix 预览路径前缀。
 * @returns {string} 重写后的 HTML 文本。
 */
function rewriteRootRelativeRefs(html, prefix) {
  if (prefix === "") {
    return html;
  }
  return html.replace(rootAttrRe, (m, lead, _q, ref) => {
    if (ref.startsWith(prefix + "/") || ref === prefix) {
      return m;
    }
    return lead + prefix + ref;
  });
}

/**
 * 重写 CSS 文本中 `url(/...)` 形式的根相对资源路径（忽略协议相对 `//...` 与已带前缀路径）。
 *
 * @param {string} s 原始 CSS 或内联样式文本。
 * @param {string} prefix 预览路径前缀。
 * @returns {string} 重写后的文本。
 */
function rewriteCSSURLs(s, prefix) {
  let out = "";
  let i = 0;
  while (true) {
    const j = s.indexOf("url(", i);
    if (j < 0) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, j + 4);
    let k = j + 4;
    while (k < s.length && (s[k] === " " || s[k] === "\t")) {
      out += s[k];
      k += 1;
    }
    if (k < s.length && (s[k] === "'" || s[k] === '"')) {
      out += s[k];
      k += 1;
    }
    if (k < s.length && s[k] === "/" && (k + 1 >= s.length || s[k + 1] !== "/")) {
      if (!s.slice(k).startsWith(prefix)) {
        out += prefix;
      }
    }
    i = k;
  }
  return out;
}

/**
 * 为 JS 构建产物中引号包裹的常见静态资源根相对路径（`/assets`、`/static` 等）添加预览前缀；
 * 动态拼接与 `/api` 等非资源路径保持原样。
 *
 * @param {string} s 原始 JS 源码。
 * @param {string} prefix 预览路径前缀。
 * @returns {string} 重写后的 JS 源码。
 */
function rewriteJSRootURLs(s, prefix) {
  if (prefix === "" || s.length > maxRewrittenHTML) {
    return s;
  }
  return s.replace(jsRootAssetRe, (m, quote, ref) => {
    if (ref.startsWith(prefix + "/") || ref === prefix) {
      return m;
    }
    return quote + prefix + ref;
  });
}

module.exports = {
  maxRewrittenHTML,
  bundleKey,
  insertAfterHeadOpen,
  insertBeforeHeadClose,
  rewriteReferrerMeta,
  injectPreviewHistory,
  rewriteRootRelativeRefs,
  rewriteCSSURLs,
  rewriteJSRootURLs,
};
