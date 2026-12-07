// tapd_url.js —— 对应 Go 文件：internal/tracker/tapd_url.go
//
// 文件作用与职责边界：
// 负责从用户粘贴的 TAPD 链接（或带标题的混合文本）中识别并解析唯一 TAPD 工作项引用（`TAPDStoryRef`），
// 校验主机名归属、提取项目 ID（`WorkspaceID`）、工作项类型（`story`/`bug`/`task`）与 ID，并构造规范详情页 URL。
//
// Go 与 JS 语法差异说明：
// - Go 的 `TAPDStoryRef` 结构体译为带 `constructor(init = {})` 的类；
// - Go 的 `(TAPDStoryRef, error)` 译为成功返回对象、失败 `throw Error`；
// - Go 的 `regexp.QuoteMeta` 译为转义正则特殊字符的辅助表达式。

"use strict";

const { TAPDWebHost } = require("../config/integration_hosts.js");

/**
 * 从粘贴的网页链接中解析出的 TAPD 工作项引用（对应 Go `TAPDStoryRef` 结构体）。
 */
class TAPDStoryRef {
  /**
   * 创建 TAPD 工作项引用对象，按 Go 零值初始化字段。
   *
   * @param {Partial<TAPDStoryRef>} [init={}] 可选初始字段值。
   * @returns {TAPDStoryRef} 新的 `TAPDStoryRef` 实例。
   */
  constructor(init = {}) {
    this.WorkspaceID = init.WorkspaceID ?? "";
    this.StoryID = init.StoryID ?? "";
    this.Kind = init.Kind ?? "";
  }
}

const tapdPastedURLRe = tapdURLPattern("www.tapd.cn");
const tapdWorkspacePathRe = /^\/(?:tapd_fe\/)?(\d{2,12})(?:\/|$)/;
const tapdDetailPathRe = /\/(story\/detail|stories\/view|bug\/detail|bugs\/view|task\/detail|tasks\/view)\/(\d+)\/?$/;
const tapdPreviewIDRe = /^(story|bug|task)_(\d+)$/;

/**
 * 构造匹配完整 URL 或裸 TAPD 主机链接的全局正则（捕获完整 URL 以免外站查询参数中的 TAPD 链接绕过主机校验）。
 *
 * @param {string} host 配置的 TAPD Web 主机名。
 * @returns {RegExp} 匹配候选链接的正则表达式。
 */
function tapdURLPattern(host) {
  const escapedHost = (host ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    "(?:[a-z][a-z0-9+.-]*://|//|(?:tapd\\.example\\.com|(?:www\\.)?tapd\\.cn|" +
      escapedHost +
      ")/)[^\\s\\p{Z}<>\\[\\](){}\"'`，。；：！？、（）【】《》「」『』]+",
    "giu"
  );
}

/**
 * 按当前配置的 TAPD Web 主机拼装标准工作项详情页 URL。
 *
 * @param {string} workspace TAPD 项目 ID。
 * @param {string} kind 工作项类型（`story`/`bug`/`task`）。
 * @param {string} id 工作项 ID。
 * @returns {string} 规范化的 HTTPS 详情页 URL。
 */
function tapdWorkItemURL(workspace, kind, id) {
  return `https://${TAPDWebHost()}/tapd_fe/${workspace}/${kind}/detail/${id}`;
}

/**
 * 从原始粘贴文本（可包含标题或重复链接）中提取唯一的 TAPD 工作项引用；若同时出现多个不同工作项则报错拒绝。
 * 使用场景：前端「通过链接导入 TAPD 需求/缺陷/任务」接口解析输入。
 *
 * @param {string} raw 用户粘贴的链接或文本。
 * @returns {TAPDStoryRef} 解析成功的 TAPD 工作项引用。
 */
function ParseTAPDStoryURL(raw) {
  raw = (raw ?? "").trim();
  if (raw === "") {
    throw new Error("请粘贴 TAPD 需求链接");
  }
  let found = new TAPDStoryRef();
  let firstErr = null;
  const host = TAPDWebHost();
  const basePattern = host !== "www.tapd.cn" ? tapdURLPattern(host) : tapdPastedURLRe;
  const pattern = new RegExp(basePattern.source, basePattern.flags);
  const hostBoundaryChars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.@/";
  let match;
  while ((match = pattern.exec(raw)) !== null) {
    let candidate = match[0];
    const startIdx = match.index;
    // 裸主机必须独立出现，不得作为其他域名或邮箱地址的后缀。
    if (!candidate.includes("://") && !candidate.startsWith("//") && startIdx > 0 && hostBoundaryChars.includes(raw[startIdx - 1])) {
      continue;
    }
    candidate = candidate.replace(/[.,;:!?]+$/, "");
    let ref;
    try {
      ref = parseTAPDStoryLink(candidate);
    } catch (err) {
      if (firstErr == null) {
        firstErr = err;
      }
      continue;
    }
    if (
      found.StoryID !== "" &&
      (ref.WorkspaceID !== found.WorkspaceID || ref.StoryID !== found.StoryID || ref.Kind !== found.Kind)
    ) {
      throw new Error("检测到多个不同的 TAPD 需求、缺陷或任务链接，请每次只导入一个");
    }
    found = ref;
  }
  if (found.StoryID !== "") {
    return found;
  }
  if (firstErr != null) {
    throw firstErr;
  }
  throw new Error("无法识别 TAPD 链接，请粘贴需求详情链接（可包含标题）");
}

/**
 * 解析单条候选 TAPD URL，校验协议与允许主机并从路径或 `dialog_preview_id` 参数提取项目与工作项 ID。
 *
 * @param {string} raw 单条候选链接。
 * @returns {TAPDStoryRef} 解析后的引用对象。
 */
function parseTAPDStoryLink(raw) {
  if (raw.startsWith("//")) {
    raw = "https:" + raw;
  } else if (!raw.includes("://")) {
    raw = "https://" + raw;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("无法识别 TAPD 链接");
  }
  if (parsed.host === "") {
    throw new Error("无法识别 TAPD 链接");
  }
  const host = parsed.hostname.toLowerCase();
  const configuredHost = TAPDWebHost();
  const scheme = parsed.protocol.replace(/:$/, "");
  if (
    (scheme !== "https" && scheme !== "http") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (host !== "tapd.example.com" &&
      host !== "www.tapd.cn" &&
      host !== "tapd.cn" &&
      parsed.host.toLowerCase() !== configuredHost.toLowerCase())
  ) {
    throw new Error(`请粘贴 ${configuredHost} 的 TAPD 工作项详情链接`);
  }
  const urlPath = parsed.pathname;
  const ref = new TAPDStoryRef({ Kind: "story" });
  const wsMatch = tapdWorkspacePathRe.exec(urlPath);
  if (wsMatch) {
    ref.WorkspaceID = wsMatch[1];
  }
  const previewID = parsed.searchParams.get("dialog_preview_id") ?? "";
  const previewMatch = tapdPreviewIDRe.exec(previewID);
  if (previewMatch) {
    ref.Kind = previewMatch[1];
    ref.StoryID = previewMatch[2];
  }
  if (ref.StoryID === "") {
    const detailMatch = tapdDetailPathRe.exec(urlPath);
    if (detailMatch) {
      ref.StoryID = detailMatch[2];
      if (detailMatch[1].startsWith("bug")) {
        ref.Kind = "bug";
      } else if (detailMatch[1].startsWith("task")) {
        ref.Kind = "task";
      }
    }
  }
  if (ref.WorkspaceID === "" || ref.StoryID === "" || ref.WorkspaceID === ref.StoryID) {
    throw new Error("链接里找不到 TAPD 项目和需求 ID，请使用需求详情页地址");
  }
  return ref;
}

module.exports = {
  TAPDStoryRef,
  ParseTAPDStoryURL,
  tapdWorkItemURL,
};
