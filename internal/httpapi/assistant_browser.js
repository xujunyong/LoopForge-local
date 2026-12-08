// assistant_browser.js —— 对应 Go 文件：internal/httpapi/assistant_browser.go
//
// 文件作用与职责边界：
// 定义主机器人（Main Bot）内置浏览器工具集（`workbench_browser_navigate`/`snapshot`/`click`/`type`/`press`/`screenshot`/`tabs`）
// 的目录描述、参数解析、进程内 API 转发执行（`callMainBotBrowser`）与页面状态格式化（`formatBrowserState`），
// 并将 `screenshot` 图像自动保存为本轮回复附件展示给用户。
//
// Go 与 JS 语法差异说明：
// - Go 的 `http.DetectContentType` 译为按常见图片魔数（PNG/JPEG/GIF/WebP）识别 MIME 类型；
// - Go 的 `(h *agentToolGateway)` 跨文件方法挂载到 `agentToolGateway.prototype`。

"use strict";

const { Operation } = require("../application/operations.js");
const { BrowserRequest, BrowserState } = require("../domain/runner_workspace.js");
const { LocalInvoker, ToolInput } = require("../mcpserver/server.js");
const {
  errAgentToolUnknown,
  errAgentToolForbidden,
  agentToolDescriptor,
  redactAgentToolResult,
  mcpToolTextResult,
} = require("./agent_tool_catalog.js");
const { agentToolGateway } = require("./agent_tool_mcp.js");

const mainBotBrowserPrefix = "workbench_browser_";
const errMainBotBrowserNoWorkspace = new Error(
  "本对话还没有工作区，浏览器没有可运行的执行机：先调用 workbench_workspace_open 打开一个工作区，再用 workbench_browser_navigate 打开页面"
);

/**
 * 解析当前会话用于承载 Agent 浏览器的运行 ID（任务对话用任务运行，普通对话用已打开的临时工作区）。
 *
 * @param {Object} s 会话对象（`AgentToolSession`）。
 * @returns {string} 目标运行 ID；无权限或未打开工作区时抛出错误。
 */
function mainBotBrowserRun(s) {
  if (mainBotBrowserTools(s).length === 0) {
    throw errAgentToolForbidden;
  }
  const runID = (s.workspaceRun() ?? "").trim();
  if (runID === "") {
    throw errMainBotBrowserNoWorkspace;
  }
  return runID;
}

/**
 * 返回主机器人可用的 `workbench_browser_*` 工具描述符列表（仅当会话允许工作区工具时暴露）。
 *
 * @param {Object} s 会话对象（`AgentToolSession`）。
 * @returns {agentToolDescriptor[]} 浏览器工具描述符数组。
 */
function mainBotBrowserTools(s) {
  const { mainBotWorkspaceTools } = require("./assistant_workspace.js"); // 尚未转写
  if ((mainBotWorkspaceTools(s) ?? []).length === 0) {
    return [];
  }
  const descriptors = [
    {
      name: "navigate",
      description:
        "在当前会话/任务的 Agent 浏览器里打开网址（不是网址时按关键词搜索），或执行 back/forward/reload。浏览器未启动时自动启动，和文件工作区跑在同一台执行机上；普通对话需先用 workbench_workspace_open 打开工作区。返回加载后的页面快照。",
      schema:
        '{"type":"object","properties":{"url":{"type":"string"},"action":{"type":"string","enum":["back","forward","reload"]}},"additionalProperties":false}',
    },
    {
      name: "snapshot",
      description:
        "读取当前页面：URL、标题、标签页、可见文本，以及带 ref（如 e12）的可交互元素。点击、输入前先获取快照。",
      schema: '{"type":"object","properties":{},"additionalProperties":false}',
    },
    {
      name: "click",
      description: "用真实鼠标点击快照中的元素。返回点击后的新快照（ref 会刷新）。",
      schema: '{"type":"object","properties":{"ref":{"type":"string"}},"required":["ref"],"additionalProperties":false}',
    },
    {
      name: "type",
      description: "清空并在快照中的输入元素里输入文本；submit=true 时随后按回车。返回新快照。",
      schema:
        '{"type":"object","properties":{"ref":{"type":"string"},"text":{"type":"string"},"submit":{"type":"boolean"}},"required":["ref","text"],"additionalProperties":false}',
    },
    {
      name: "press",
      description:
        "在当前焦点按键：Enter、Tab、Escape、Backspace、Delete、Space、ArrowUp/Down/Left/Right、PageUp、PageDown、Home、End。返回新快照。",
      schema: '{"type":"object","properties":{"key":{"type":"string"}},"required":["key"],"additionalProperties":false}',
    },
    {
      name: "screenshot",
      description:
        "截取当前标签页画面（图像），用于确认布局、样式或快照无法表达的内容。截图会自动附在本轮回复里给用户看（显示在正文下方，每轮保留最近 4 张）。用户还能在对话侧栏「浏览器」页签实时查看和操作这个浏览器：回复里写出页面地址（file:///workspace/… 或 http://localhost:端口/…），用户点击即在该页签打开；工作区文件和 http://localhost:端口 的开发服务器都由平台转发、在用户自己的浏览器里原生渲染（可在新窗口打开；开发服务器暂不支持热更新，改动后让用户刷新）。",
      schema: '{"type":"object","properties":{},"additionalProperties":false}',
    },
    {
      name: "tabs",
      description: "管理标签页：list 列出，switch 切换到 tabId，new 新建，close 关闭 tabId（缺省当前页）。",
      schema:
        '{"type":"object","properties":{"action":{"type":"string","enum":["list","switch","new","close"]},"tabId":{"type":"string"}},"required":["action"],"additionalProperties":false}',
    },
  ];
  return descriptors.map(
    (d) =>
      new agentToolDescriptor({
        Name: mainBotBrowserPrefix + d.name,
        Description: d.description,
        InputSchema: Buffer.from(d.schema, "utf8"),
        Kind: "browser",
      })
  );
}

/**
 * 将 `workbench_browser_*` 工具调用入参转换为 `domain.BrowserRequest`。
 *
 * @param {string} name 完整工具名。
 * @param {Record<string, any>} args 工具参数对象。
 * @returns {BrowserRequest} 浏览器操作请求对象。
 */
function mainBotBrowserRequest(name, args) {
  const text = (key) => (typeof args[key] === "string" ? args[key].trim() : "");
  const req = new BrowserRequest({ Ensure: true });
  const suffix = (name ?? "").startsWith(mainBotBrowserPrefix) ? name.slice(mainBotBrowserPrefix.length) : name;
  switch (suffix) {
    case "navigate": {
      req.WithSnapshot = true;
      const action = text("action");
      if (action === "back" || action === "forward" || action === "reload") {
        req.Operation = action;
      } else if (action === "") {
        req.URL = text("url");
        if (req.URL === "") {
          throw new Error("url 或 action 必须提供一个");
        }
        req.Operation = "navigate";
      } else {
        throw new Error(`不支持的 action ${JSON.stringify(action)}`);
      }
      break;
    }
    case "snapshot":
    case "screenshot":
      req.Operation = suffix;
      break;
    case "click":
      req.Operation = "click";
      req.Ref = text("ref");
      break;
    case "type":
      if (typeof args.text !== "string") {
        throw new Error("text 必须是字符串");
      }
      req.Operation = "type";
      req.Ref = text("ref");
      req.Text = args.text;
      req.Submit = Boolean(args.submit);
      break;
    case "press":
      req.Operation = "press";
      req.Key = text("key");
      break;
    case "tabs":
      switch (text("action")) {
        case "list":
          req.Operation = "status";
          break;
        case "switch":
          req.TargetID = text("tabId");
          if (req.TargetID === "") {
            throw new Error("switch 需要 tabId");
          }
          req.Operation = "activate";
          req.WithSnapshot = true;
          break;
        case "new":
          req.Operation = "newTab";
          break;
        case "close":
          req.Operation = "closeTab";
          req.TargetID = text("tabId");
          break;
        default:
          throw new Error("action 必须是 list、switch、new 或 close");
      }
      break;
    default:
      throw errAgentToolUnknown;
  }
  return req;
}

/**
 * 识别常见图片二进制字节的 MIME 类型（PNG/JPEG/GIF/WebP）。
 *
 * @param {Buffer} data 图像二进制字节。
 * @returns {string} MIME 类型或空字符串。
 */
function detectImageMimeType(data) {
  if (!Buffer.isBuffer(data) || data.length < 4) {
    return "";
  }
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return "image/png";
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return "image/jpeg";
  }
  if (data.subarray(0, 4).toString("ascii") === "GIF8") {
    return "image/gif";
  }
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  return "";
}

/**
 * 执行主机器人浏览器工具调用：申请工作区租约、通过 `LocalInvoker` 调用 `/api/runs/{id}/browser`，
 * 脱敏格式化页面快照并在 `screenshot` 成功时自动收集截图附件。
 *
 * @param {Object} ctx 调用上下文。
 * @param {Object} s 当前工具会话（`AgentToolSession`）。
 * @param {string} name 浏览器工具名。
 * @param {Record<string, any>} args 工具参数。
 * @returns {Record<string, any>} MCP 工具响应对象。
 */
agentToolGateway.prototype.callMainBotBrowser = function callMainBotBrowser(ctx, s, name, args) {
  const { requestUserContextKey, domainUserToAuth } = require("./auth.js"); // 尚未转写
  const { mainBotWorkspaceKey } = require("./assistant_workspace.js"); // 尚未转写
  const releaseTurn = s.workspaceTurn ? s.workspaceTurn.lockOperation() : () => {};
  try {
    let runID;
    try {
      runID = mainBotBrowserRun(s);
    } catch (runErr) {
      if (runErr === errMainBotBrowserNoWorkspace) {
        return mcpToolTextResult(runErr.message, true);
      }
      throw runErr;
    }
    const [run, ok] = this.repo.RunState(runID);
    if (!ok || !this.mayUseWorkspace(s, run)) {
      throw errAgentToolForbidden;
    }
    let req;
    try {
      req = mainBotBrowserRequest(name, args);
    } catch (err) {
      return mcpToolTextResult(err.message, true);
    }
    let leaseCtx;
    let release;
    try {
      [leaseCtx, , release] = this.mainBotWorkspaceLease(ctx, s, runID);
    } catch (err) {
      return mcpToolTextResult(err.message, true);
    }
    try {
      const invokeCtx = Object.assign(Object.create(leaseCtx ?? null), {
        [requestUserContextKey]: domainUserToAuth(s.User),
        [mainBotWorkspaceKey]: runID,
      });
      let result;
      try {
        result = new LocalInvoker({ Handler: this.api }).Invoke(
          invokeCtx,
          new Operation({ Method: "POST", Path: "/api/runs/{id}/browser" }),
          new ToolInput({ Path: { id: runID }, Body: req })
        );
      } catch (err) {
        return mcpToolTextResult(err.message, true);
      }
      let state = new BrowserState();
      let actionErr = "";
      if (result.Status === 409) {
        try {
          const conflict = JSON.parse(result.Body.toString("utf8"));
          state = Object.assign(new BrowserState(), conflict.state ?? {});
          actionErr = conflict.error ?? "";
        } catch (_ignore) {
          // 忽略解析失败
        }
      } else if (result.Status < 200 || result.Status >= 300) {
        return mcpToolTextResult(result.Body.toString("utf8").trim(), true);
      } else {
        state = Object.assign(new BrowserState(), JSON.parse(result.Body.toString("utf8")));
      }
      if (!state.Available) {
        return mcpToolTextResult(state.Reason || "Agent 浏览器不可用", true);
      }
      let summary = redactAgentToolResult(formatBrowserState(state, actionErr), s.User);
      if (req.Operation === "screenshot" && state.Frame !== "" && actionErr === "") {
        try {
          const data = Buffer.from(state.Frame, "base64");
          if (data.length > 0 && data.length <= 8 << 20) {
            const mimeType = detectImageMimeType(data);
            if (mimeType.startsWith("image/")) {
              s.addReplyScreenshot(mimeType, data);
              summary += "\n\n这张截图会自动附在本轮回复里（正文下方），用户能直接看到。";
            }
          }
        } catch (_ignore) {
          // 忽略截图解码失败
        }
        return {
          content: [
            { type: "text", text: summary },
            { type: "image", mimeType: "image/jpeg", data: state.Frame },
          ],
        };
      }
      return mcpToolTextResult(summary, actionErr !== "");
    } finally {
      if (typeof release === "function") {
        release();
      }
    }
  } finally {
    releaseTurn();
  }
};

/**
 * 将浏览器当前状态（错误信息、URL、标题、标签页、可交互元素 ref 与可见文本）格式化为模型可读文本。
 *
 * @param {BrowserState} state 浏览器状态对象。
 * @param {string} actionErr 本次操作错误文案。
 * @returns {string} 格式化后的页面摘要文本。
 */
function formatBrowserState(state, actionErr) {
  let out = "";
  if (actionErr !== "") {
    out += `操作失败：${actionErr}\n\n`;
  }
  out += `URL: ${state.URL}\n标题: ${state.Title}\n`;
  if ((state.Tabs ?? []).length > 1) {
    out += "\n标签页：\n";
    for (const tab of state.Tabs) {
      const mark = tab.Active ? "* " : "  ";
      out += `${mark}${tab.ID} ${JSON.stringify(tab.Title ?? "")} ${tab.URL}\n`;
    }
  }
  const snap = state.Snapshot;
  if (snap == null) {
    return out;
  }
  if ((snap.Elements ?? []).length > 0) {
    out += "\n可交互元素：\n";
    for (const el of snap.Elements) {
      out += `[${el.Ref}] ${el.Role} ${JSON.stringify(el.Name ?? "")}`;
      if (el.Value) {
        out += ` value=${JSON.stringify(el.Value)}`;
      }
      if (el.Checked) {
        out += " checked";
      }
      if (el.Disabled) {
        out += " disabled";
      }
      out += "\n";
    }
  }
  out += `\n页面文本：\n${snap.Text}\n`;
  if (snap.Truncated) {
    out += "…（页面文本已截断，可滚动或点击后重新获取快照）\n";
  }
  return out;
}

module.exports = {
  mainBotBrowserPrefix,
  errMainBotBrowserNoWorkspace,
  mainBotBrowserRun,
  mainBotBrowserTools,
  mainBotBrowserRequest,
  formatBrowserState,
};
