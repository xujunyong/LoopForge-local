// hooks.js —— 对应 Go 文件：internal/observability/hooks.go
//
// 文件作用与职责边界：
// 实现执行器 Hook 桥接与遥测适配：在工作区原子写入 `hook.py` 与 `codebuddy-settings.json`、
// 轮询增量读取 `hooks.ndjson` 并解析为平台 `TelemetryEvent`（`HookEvent`/`WatchHookFile`），
// 提供适配器视图过滤（`MatchAdapter`）、OTLP Collector 地址解析（`CollectorTracesURL`）及环境变量注入（`InjectCodeBuddyEnv`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `os.CreateTemp` + `os.Rename` 原子替换译为临时文件写入 + `fs.chmodSync` + `fs.renameSync`；
// - Go 的 `WatchHookFile` 阻塞轮询译为按 250ms 间隔增量读取，监听 `AbortSignal` 停止并做最后一次排空；
// - Go 的 `(domain.TelemetryEvent, bool)` 译为返回 `[event, boolean]` 元组。

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { Current } = require("../config/endpoints.js");
const { TelemetrySource } = require("../domain/observability.js");
const { TelemetryEvent } = require("../domain/run.js");

const AdapterLive = "anthropic-stream-v1";
const AdapterHooks = "agent-hooks-v1";
const AdapterLegacyHooks = "codebuddy-hooks-v1";
const AdapterOTEL = "otlp-v1";
const AdapterLegacyOTEL = "codebuddy-otel-v1";

const hookPython = `#!/usr/bin/env python3
import json, os, sys, time
raw = sys.stdin.read()
try:
    payload = json.loads(raw) if raw.strip() else {}
except Exception:
    payload = {"raw": raw[:4000]}
if not isinstance(payload, dict):
    payload = {"payload": payload}
payload["_ts"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
path = os.environ.get("AGENTFLOW_HOOK_OUTPUT") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "hooks.ndjson")
os.makedirs(os.path.dirname(path), exist_ok=True)
with open(path, "a", encoding="utf-8") as f:
    f.write(json.dumps(payload, ensure_ascii=False) + "\\n")
`;

/**
 * 在默认 `.agentflow/observability` 目录下写入 CodeBuddy Hook 桥接脚本与配置文件。
 *
 * @param {string} workspace 工作区根目录路径。
 * @returns {void} 无返回值；写入失败时抛出错误。
 */
function WriteCodeBuddyHookBridge(workspace) {
  WriteCodeBuddyHookBridgeAt(workspace, path.join(".agentflow", "observability"));
}

/**
 * 在指定相对目录下原子写入 `hook.py` 并在其父目录写入 `codebuddy-settings.json`。
 *
 * @param {string} workspace 工作区根目录路径。
 * @param {string} relativeRoot 相对工作区的观测目录路径。
 * @returns {void} 无返回值；写入失败时抛出错误。
 */
function WriteCodeBuddyHookBridgeAt(workspace, relativeRoot) {
  const root = path.join(workspace, relativeRoot);
  fs.mkdirSync(root, { recursive: true, mode: 0o755 });
  const script = path.join(root, "hook.py");
  writeFileIfChanged(script, Buffer.from(hookPython, "utf8"), 0o755);
  const cmd = codeBuddyHookCommand(path.join(relativeRoot, "hook.py"));
  const hook = (timeout) => ({ hooks: [{ type: "command", command: cmd, timeout }] });
  const settings = {
    hooks: {
      SessionStart: [hook(5)],
      UserPromptSubmit: [hook(5)],
      PreToolUse: [{ matcher: "", hooks: [{ type: "command", command: cmd, timeout: 8 }] }],
      PostToolUse: [{ matcher: "", hooks: [{ type: "command", command: cmd, timeout: 10 }] }],
      Stop: [hook(8)],
    },
  };
  const raw = Buffer.from(JSON.stringify(settings, null, 2), "utf8");
  writeFileIfChanged(path.join(workspace, path.dirname(relativeRoot), "codebuddy-settings.json"), raw, 0o600);
}

/**
 * 若目标文件内容与权限已完全一致则跳过；否则通过同目录临时文件 + 原子重命名替换，防止并发分支读到截断文件。
 *
 * @param {string} filePath 目标文件路径。
 * @param {Buffer} data 待写入字节数据。
 * @param {number} mode POSIX 文件权限位。
 * @returns {void} 无返回值；失败时抛出错误。
 */
function writeFileIfChanged(filePath, data, mode) {
  try {
    const info = fs.lstatSync(filePath);
    if (info.isFile() && (info.mode & 0o777) === (mode & 0o777)) {
      const existing = fs.readFileSync(filePath);
      if (existing.equals(data)) {
        return;
      }
    }
  } catch (_err) {
    // 文件不存在或不可读时继续重写
  }
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${crypto.randomBytes(6).toString("hex")}`
  );
  try {
    fs.writeFileSync(tmpPath, data);
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (_ignore) {
      // 忽略临时文件清理失败
    }
    throw err;
  }
}

/**
 * 生成可自恢复的 Hook 执行命令：若代理执行 `git stash/clean` 清除了 `hook.py`，运行前通过 base64 自动重建。
 *
 * @param {string} relativeScriptPath `hook.py` 相对工作区路径。
 * @returns {string} 可直接配置进 settings 的 bash 命令字符串。
 */
function codeBuddyHookCommand(relativeScriptPath) {
  const script = relativeScriptPath.replaceAll("\\", "/");
  const encoded = Buffer.from(hookPython, "utf8").toString("base64");
  return `bash -lc 'H=${script}; if [ ! -f "$H" ]; then mkdir -p "$(dirname "$H")" && echo ${encoded} | base64 -d > "$H" && chmod +x "$H"; fi; exec python3 "$H"'`;
}

/**
 * 返回默认观测目录下的 `hooks.ndjson` 绝对路径。
 *
 * @param {string} workspace 工作区根目录路径。
 * @returns {string} `hooks.ndjson` 文件路径。
 */
function HookFile(workspace) {
  return path.join(workspace, ".agentflow", "observability", "hooks.ndjson");
}

/**
 * 返回指定相对观测目录下的 `hooks.ndjson` 绝对路径。
 *
 * @param {string} workspace 工作区根目录路径。
 * @param {string} relativeRoot 相对观测目录。
 * @returns {string} `hooks.ndjson` 文件路径。
 */
function HookFileAt(workspace, relativeRoot) {
  return path.join(workspace, relativeRoot, "hooks.ndjson");
}

/**
 * 将单行 `hooks.ndjson` 原始 JSON 解析为平台统一遥测事件（`TelemetryEvent`）。
 *
 * @param {Buffer | string} raw 单行 JSON 字节或文本。
 * @returns {[TelemetryEvent, boolean]} `[event, ok]` 元组；解析失败时返回 `[new TelemetryEvent(), false]`。
 */
function HookEvent(raw) {
  let payload;
  try {
    payload = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? ""));
  } catch (_err) {
    return [new TelemetryEvent(), false];
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return [new TelemetryEvent(), false];
  }
  const name = firstString(payload, "hook_event_name", "hookEventName", "event");
  const tool = firstString(payload, "tool_name", "toolName");
  let msg = name.trim();
  let category = "lifecycle";
  let eventName = "hook." + name.toLowerCase();
  let phase = "progress";
  switch (name.toLowerCase()) {
    case "sessionstart":
      msg = "hook: session start";
      eventName = "agent.initialized";
      phase = "start";
      break;
    case "userpromptsubmit":
      msg = "hook: prompt submitted";
      category = "lifecycle";
      eventName = "agent.prompt";
      break;
    case "pretooluse":
      category = "tool";
      eventName = "tool.call";
      phase = "start";
      msg = summarizeHookTool(tool, payload.tool_input, payload.toolInput, false);
      break;
    case "posttooluse":
      category = "tool";
      eventName = "tool.call";
      phase = "finish";
      msg = summarizeHookTool(tool, payload.tool_input, payload.toolInput, true);
      break;
    case "stop":
      msg = "hook: session stop";
      eventName = "agent.completed";
      phase = "finish";
      break;
  }
  if (msg === "") {
    msg = "hook event";
  }
  let provider = firstString(payload, "_agentflow_provider");
  if (provider === "") {
    provider = "codebuddy";
  }
  const hookID = firstString(payload, "_agentflow_hook_id");
  const hookName = firstString(payload, "_agentflow_hook_name");
  const executionPhase = firstString(payload, "_agentflow_execution_phase");
  const [exitCode, hasExitCode] = firstInt64(payload, "_agentflow_exit_code");
  const [durationMS, hasDuration] = firstInt64(payload, "_agentflow_duration_ms");
  if (hookID !== "" && (executionPhase === "start" || executionPhase === "finish")) {
    category = "hook";
    eventName = "hook." + executionPhase;
    phase = executionPhase;
    const label = hookName !== "" ? hookName : hookID;
    if (executionPhase === "start") {
      msg = `${label} · ${name} · 开始`;
    } else {
      let status = "成功";
      if (hasExitCode && exitCode !== 0) {
        status = `失败（exit ${exitCode}）`;
      }
      msg = `${label} · ${name} · ${status}`;
      if (hasDuration) {
        msg += ` · ${durationMS} ms`;
      }
    }
  } else if (hookName !== "") {
    msg = `${hookName} · ${msg}`;
  }
  const attributes = { hook: name, tool };
  if (hookID !== "") {
    attributes.hookId = hookID;
  }
  if (hookName !== "") {
    attributes.hookName = hookName;
  }
  const copyFields = {
    _agentflow_execution_phase: "executionPhase",
    _agentflow_matcher: "matcher",
    _agentflow_language: "language",
    _agentflow_stdout: "stdout",
    _agentflow_stderr: "stderr",
    _agentflow_repository_id: "repositoryId",
    _agentflow_repository_name: "repositoryName",
    _agentflow_repository_dir: "repositoryDir",
  };
  for (const [source, target] of Object.entries(copyFields)) {
    const value = firstString(payload, source);
    if (value !== "") {
      attributes[target] = clip(value, 2000);
    }
  }
  if (hasExitCode) {
    attributes.exitCode = exitCode;
  }
  if (hasDuration) {
    attributes.durationMs = durationMS;
  }
  const level = hasExitCode && exitCode !== 0 ? "error" : "";
  return [
    new TelemetryEvent({
      Category: category,
      Name: eventName,
      Phase: phase,
      Level: level,
      Message: clip(msg, 180),
      SessionID: firstString(payload, "session_id", "sessionId"),
      ToolCallID: firstString(payload, "tool_use_id", "toolUseId"),
      Source: new TelemetrySource({
        Layer: "executor",
        Adapter: AdapterHooks,
        Provider: provider,
        Protocol: "hooks",
      }),
      Attributes: attributes,
    }),
    true,
  ];
}

/**
 * 从载荷对象中按候选键顺序提取首个数值并转为整数。
 *
 * @param {Record<string, any>} m 载荷对象。
 * @param {...string} keys 候选键名列表。
 * @returns {[number, boolean]} `[value, ok]` 元组。
 */
function firstInt64(m, ...keys) {
  for (const key of keys) {
    const value = m[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return [Math.trunc(value), true];
    }
  }
  return [0, false];
}

/**
 * 生成工具 Hook 事件的简要摘要文案（区分开始与完成态）。
 *
 * @param {string} tool 工具名称。
 * @param {any} inputA 蛇形命名的 `tool_input`。
 * @param {any} inputB 驼峰命名的 `toolInput`。
 * @param {boolean} done 是否为 `PostToolUse` 完成事件。
 * @returns {string} 截断至 180 字符内的工具摘要。
 */
function summarizeHookTool(tool, inputA, inputB, done) {
  let label = (tool ?? "").trim();
  if (label === "") {
    label = "tool";
  }
  let detail = hookToolDetail(inputA);
  if (detail === "") {
    detail = hookToolDetail(inputB);
  }
  if (done) {
    if (detail === "") {
      return label + " 完成";
    }
    return clip(`${label} 完成: ${detail}`, 180);
  }
  if (detail === "") {
    return label;
  }
  return clip(`${label} ${detail}`, 180);
}

/**
 * 从工具入参对象中提取最具可读性的单个参数值（如命令、文件路径或检索关键词）。
 *
 * @param {any} input 工具入参对象。
 * @returns {string} 折叠空白后的参数摘要或空字符串。
 */
function hookToolDetail(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return "";
  }
  for (const k of ["command", "cmd", "path", "file_path", "filePath", "pattern", "glob", "query"]) {
    const s = input[k];
    if (typeof s === "string" && s.trim() !== "") {
      return s.trim().split(/\s+/).filter(Boolean).join(" ");
    }
  }
  return "";
}

/**
 * 持续增量监听 `hooks.ndjson` 文件，每 250ms 按偏移量读取新增行并回调 `emit`，直至上下文取消。
 *
 * @param {AbortSignal} ctx 停止监听信号。
 * @param {string} filePath `hooks.ndjson` 文件路径。
 * @param {function(TelemetryEvent): void} emit 解析出事件后的回调函数。
 * @returns {void} 无返回值。
 */
function WatchHookFile(ctx, filePath, emit) {
  if (!filePath || typeof emit !== "function") {
    return;
  }
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o755 });
  } catch (_err) {
    // 忽略目录创建失败
  }
  let offset = 0;
  const drain = () => {
    let fd;
    try {
      fd = fs.openSync(filePath, "r");
    } catch (_err) {
      return;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (offset > stat.size) {
        offset = 0;
      }
      const toRead = stat.size - offset;
      if (toRead <= 0) {
        return;
      }
      const buf = Buffer.alloc(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      offset += bytesRead;
      const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (line === "") {
          continue;
        }
        const [event, ok] = HookEvent(line);
        if (ok) {
          emit(event);
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  };
  drain();
  const timer = setInterval(() => {
    if (ctx && ctx.aborted) {
      clearInterval(timer);
      drain();
      return;
    }
    drain();
  }, 250);
  if (ctx && typeof ctx.addEventListener === "function") {
    ctx.addEventListener(
      "abort",
      () => {
        clearInterval(timer);
        drain();
      },
      { once: true }
    );
  }
}

/**
 * 从载荷对象中按候选键顺序返回首个去空白非空字符串。
 *
 * @param {Record<string, any>} m 载荷对象。
 * @param {...string} keys 候选键名列表。
 * @returns {string} 命中的字符串或空字符串。
 */
function firstString(m, ...keys) {
  for (const k of keys) {
    const v = m[k];
    if (typeof v === "string" && v.trim() !== "") {
      return v.trim();
    }
  }
  return "";
}

/**
 * 按字节/字符长度截断字符串并附加省略号 `…`。
 *
 * @param {string} s 原始文本。
 * @param {number} n 最大长度。
 * @returns {string} 截断后的文本。
 */
function clip(s, n) {
  const trimmed = (s ?? "").trim();
  if (trimmed.length <= n) {
    return trimmed;
  }
  return trimmed.slice(0, n) + "…";
}

/**
 * 按前端视图名称（`all`/`hooks`/`otel`/`live` 或具体适配器名）过滤遥测事件。
 *
 * @param {TelemetryEvent} event 遥测事件。
 * @param {string} view 视图名称。
 * @returns {boolean} 事件是否匹配该视图。
 */
function MatchAdapter(event, view) {
  const adapter = event && event.Source ? event.Source.Adapter : "";
  switch ((view ?? "").trim()) {
    case "":
    case "all":
      return true;
    case "hooks":
      return adapter === AdapterHooks || adapter === AdapterLegacyHooks;
    case "otel":
      return adapter === AdapterOTEL || adapter === AdapterLegacyOTEL;
    case "live":
      return (
        adapter !== AdapterHooks &&
        adapter !== AdapterLegacyHooks &&
        adapter !== AdapterOTEL &&
        adapter !== AdapterLegacyOTEL
      );
    default:
      return adapter === view;
  }
}

/**
 * 解析 OTLP Trace 上报目标地址（优先环境变量 `AGENTFLOW_OTEL_TRACES_ENDPOINT` / `AGENTFLOW_OTEL_ENDPOINT`，否则回退平台端点）。
 *
 * @returns {string} 完整的 `/v1/traces` 上报 URL。
 */
function CollectorTracesURL() {
  const explicit = (process.env.AGENTFLOW_OTEL_TRACES_ENDPOINT ?? "").trim();
  if (explicit !== "") {
    return explicit;
  }
  let base = (process.env.AGENTFLOW_OTEL_ENDPOINT ?? "").trim();
  if (base === "") {
    base = Current().CollectorBase + "/api/otel";
  }
  return base.replace(/\/+$/, "") + "/v1/traces";
}

/**
 * 向子进程环境变量映射注入 CodeBuddy/Claude 遥测与 OTLP Trace 导出配置。
 *
 * @param {Record<string, string> | null} env 目标环境变量对象（原地修改）。
 * @param {string} runID 运行 ID。
 * @param {string} nodeID 节点 ID。
 * @returns {void} 无返回值。
 */
function InjectCodeBuddyEnv(env, runID, nodeID) {
  if (env == null) {
    return;
  }
  env.AGENTFLOW_RUN_ID = runID;
  env.AGENTFLOW_NODE_ID = nodeID;
  env.CODEBUDDY_CODE_ENABLE_TELEMETRY = "1";
  env.CLAUDE_CODE_ENABLE_TELEMETRY = "1";
  env.OTEL_TRACES_EXPORTER = "otlp";
  env.OTEL_EXPORTER_OTLP_PROTOCOL = "http/protobuf";
  env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = CollectorTracesURL();
  env.OTEL_LOG_TOOL_DETAILS = "1";
  env.OTEL_RESOURCE_ATTRIBUTES = `agentflow.run_id=${runID},agentflow.node_id=${nodeID},service.name=agentflow-codebuddy`;
}

module.exports = {
  AdapterLive,
  AdapterHooks,
  AdapterLegacyHooks,
  AdapterOTEL,
  AdapterLegacyOTEL,
  WriteCodeBuddyHookBridge,
  WriteCodeBuddyHookBridgeAt,
  HookFile,
  HookFileAt,
  HookEvent,
  WatchHookFile,
  MatchAdapter,
  CollectorTracesURL,
  InjectCodeBuddyEnv,
  clip,
};
