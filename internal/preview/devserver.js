// devserver.js —— 对应 Go 文件：internal/preview/devserver.go
//
// 文件作用与职责边界：
// 负责开发服务器（Dev Server）代理预览时的 HTML/JS/CSS 响应重写与重定向映射：
// 将根绝对 ES 模块导入、标记属性与 CSS `url()` 迁移至 `/devpreview/{run}/{port}` 前缀下，
// 注入 `devserver_intercept.js` 与 `history_shim.js`，并为每个预览生成隔离 Cookie 前缀。
//
// Go 与 JS 语法差异说明：
// - Go 的 `//go:embed devserver_intercept.js` 译为从同目录原生文件 `devserver_intercept.js` 同步读取（严禁修改该原生文件）；
// - Go 的 `[]byte` 译为 `Buffer`；正则替换加上 `/g` 以对齐 `ReplaceAllStringFunc`。

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const devServerInterceptJS = fs.readFileSync(path.join(__dirname, "devserver_intercept.js"), "utf8");

const devServerScriptMax = 16 << 20;

const devServerImportRe = /(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\/[^/"'\s][^"'\s]*)(["'])/g;
const devServerScriptRe = /(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi;

/**
 * 重写开发服务器返回的 HTML 文档，使其在路径前缀下正常运行：
 * 重写内联脚本模块导入、根相对引用与 CSS URL，并注入 DevServer 拦截脚本与 History 垫片。
 * 使用场景：DevServer 预览网关代理 HTML 页面响应时调用。
 *
 * @param {Buffer} body 原始 HTML 响应字节。
 * @param {string} prefix 代理路径前缀（如 `/devpreview/<run>/<port>`）。
 * @param {number} port 目标开发服务器端口。
 * @returns {Buffer} 重写后的 HTML 字节缓冲区。
 */
function RewriteDevServerHTML(body, prefix, port) {
  const {
    maxRewrittenHTML,
    rewriteReferrerMeta,
    rewriteRootRelativeRefs,
    rewriteCSSURLs,
    injectPreviewHistory,
  } = require("./gateway.js");
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "");
  if (buf.length > maxRewrittenHTML) {
    return buf;
  }
  const cleanPrefix = (prefix ?? "").replace(/\/+$/, "");
  let html = rewriteReferrerMeta(buf.toString("utf8"));
  html = html.replace(devServerScriptRe, (m, openTag, inner, closeTag) => {
    if (openTag.includes("data-af-")) {
      return m;
    }
    return openTag + rewriteDevServerImports(inner, cleanPrefix) + closeTag;
  });
  html = rewriteRootRelativeRefs(html, cleanPrefix);
  html = rewriteCSSURLs(html, cleanPrefix);
  html = injectDevServerIntercept(html, cleanPrefix, port);
  html = injectPreviewHistory(html, cleanPrefix, true);
  return Buffer.from(html, "utf8");
}

/**
 * 重写开发服务器脚本中的根绝对 ES 模块路径；若为 Vite 注入样式模块（含 `__vite__css`），同步重写其中的 CSS `url()`。
 * 使用场景：DevServer 预览网关代理 JS/TS 模块响应时调用。
 *
 * @param {Buffer} body 原始脚本字节。
 * @param {string} prefix 代理路径前缀。
 * @returns {Buffer} 重写后的脚本字节缓冲区。
 */
function RewriteDevServerScript(body, prefix) {
  const { rewriteCSSURLs } = require("./gateway.js");
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "");
  if (buf.length > devServerScriptMax) {
    return buf;
  }
  const cleanPrefix = (prefix ?? "").replace(/\/+$/, "");
  let src = rewriteDevServerImports(buf.toString("utf8"), cleanPrefix);
  if (src.includes("__vite__css")) {
    src = rewriteCSSURLs(src, cleanPrefix);
  }
  return Buffer.from(src, "utf8");
}

/**
 * 重写开发服务器 CSS 响应中的根绝对 `url()` 引用到代理前缀下。
 * 使用场景：DevServer 预览网关代理样式表响应时调用。
 *
 * @param {Buffer} body 原始 CSS 字节。
 * @param {string} prefix 代理路径前缀。
 * @returns {Buffer} 重写后的 CSS 字节缓冲区。
 */
function RewriteDevServerCSS(body, prefix) {
  const { rewriteCSSURLs } = require("./gateway.js");
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "");
  if (buf.length > devServerScriptMax) {
    return buf;
  }
  return Buffer.from(rewriteCSSURLs(buf.toString("utf8"), (prefix ?? "").replace(/\/+$/, "")), "utf8");
}

/**
 * 将脚本源码中未带前缀的根绝对 ES 模块导入（`from "/x"`、`import "/x"`、`import("/x")`）改写到 `prefix` 下。
 *
 * @param {string} src 脚本源码。
 * @param {string} prefix 代理路径前缀。
 * @returns {string} 重写后的脚本源码。
 */
function rewriteDevServerImports(src, prefix) {
  if (prefix === "" || !src.includes("/")) {
    return src;
  }
  return src.replace(devServerImportRe, (m, lead, q1, ref, q2) => {
    if (q1 !== q2) {
      return m;
    }
    if (ref === prefix || ref.startsWith(prefix + "/")) {
      return m;
    }
    return lead + q1 + prefix + ref + q2;
  });
}

/**
 * 为单个 DevServer 预览生成命名空间化的 Cookie 前缀（`af_<sanitized_prefix>_`），防止不同运行共享同端口 Cookie。
 * 使用场景：网关转发 Cookie 过滤与前端拦截脚本隔离 `document.cookie`。
 *
 * @param {string} prefix 代理路径前缀。
 * @returns {string} 命名空间 Cookie 前缀。
 */
function DevServerCookiePrefix(prefix) {
  const trimmed = (prefix ?? "").replace(/^\/+|\/+$/g, "");
  let out = "af_";
  for (const ch of trimmed) {
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "-") {
      out += ch;
    } else {
      out += "_";
    }
  }
  return out + "_";
}

/**
 * 在 HTML `<head>` 或 `<html>` 之后最先位置注入 `devserver_intercept.js` 脚本标签，确保模块与启动代码看到已打补丁的 fetch/WebSocket。
 *
 * @param {string} html HTML 文本。
 * @param {string} prefix 代理路径前缀。
 * @param {number} port 目标开发服务器端口。
 * @returns {string} 注入后的 HTML 文本。
 */
function injectDevServerIntercept(html, prefix, port) {
  const { insertAfterHeadOpen } = require("./gateway.js");
  if (html.includes("data-af-dev-server") || devServerInterceptJS.includes("</script>")) {
    return html;
  }
  const prefixJSON = JSON.stringify(prefix);
  const cookieJSON = JSON.stringify(DevServerCookiePrefix(prefix));
  const script = devServerInterceptJS
    .replaceAll("__AF_PREFIX__", prefixJSON)
    .replaceAll("__AF_PORT__", String(port))
    .replaceAll("__AF_COOKIE__", cookieJSON);
  const tag = `<script data-af-dev-server>${script}</script>`;
  const [out, ok] = insertAfterHeadOpen(html, tag);
  if (ok) {
    return out;
  }
  const lower = html.toLowerCase();
  const htmlIdx = lower.indexOf("<html");
  if (htmlIdx >= 0) {
    const end = html.indexOf(">", htmlIdx);
    if (end >= 0) {
      const at = end + 1;
      return html.slice(0, at) + tag + html.slice(at);
    }
  }
  return tag + html;
}

/**
 * 将开发服务器返回的 `Location` 重定向目标映射回代理前缀下：根路径与本机同端口绝对地址迁入前缀，其余外部源保持原样。
 * 使用场景：DevServer 预览网关改写 3xx 重定向响应头。
 *
 * @param {string} raw 原始 `Location` 响应头值。
 * @param {string} prefix 代理路径前缀。
 * @param {number} port 目标开发服务器端口。
 * @returns {string} 重写后的 `Location` 地址。
 */
function RewriteDevServerLocation(raw, prefix, port) {
  raw = (raw ?? "").trim();
  const cleanPrefix = (prefix ?? "").replace(/\/+$/, "");
  if (raw === "") {
    return raw;
  }
  const isAbsOrProtoRel = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.startsWith("//");
  if (isAbsOrProtoRel) {
    let u;
    try {
      u = new URL(raw.startsWith("//") ? "http:" + raw : raw);
    } catch {
      return raw;
    }
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const local = host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1";
    let p = u.port;
    if (p === "") {
      p = u.protocol === "https:" ? "443" : "80";
    }
    if (!local || p !== String(port)) {
      return raw;
    }
    let relPath = u.pathname || "/";
    if (relPath !== cleanPrefix && !relPath.startsWith(cleanPrefix + "/")) {
      relPath = cleanPrefix + relPath;
    }
    return relPath + u.search + u.hash;
  }
  if (!raw.startsWith("/")) {
    return raw;
  }
  let u;
  try {
    u = new URL(raw, "http://placeholder.invalid");
  } catch {
    return raw;
  }
  let relPath = u.pathname;
  if (relPath !== cleanPrefix && !relPath.startsWith(cleanPrefix + "/")) {
    relPath = cleanPrefix + relPath;
  }
  return relPath + u.search + u.hash;
}

module.exports = {
  RewriteDevServerHTML,
  RewriteDevServerScript,
  RewriteDevServerCSS,
  DevServerCookiePrefix,
  RewriteDevServerLocation,
};
