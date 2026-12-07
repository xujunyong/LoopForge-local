// workspace_preparation.js —— 对应 Go 文件：internal/runtime/workspace_preparation.go
//
// 文件作用与职责边界：
// 负责工作区环境重建（workspace preparation）的收据读写、拓扑排序、步骤指纹计算、
// 输出脱敏与尾部截断、重建脚本重放（`EnsureWorkspacePreparation`）以及正常调度脚本成功后的
// 收据登记（`RecordWorkspacePreparation`）等全部逻辑。
//
// Go 与 JS 语法差异说明：
// - Go 的 `(WorkspacePreparationStatus, error)` 译为成功返回状态对象、失败 `throw Error`；
// - Go 的 `time.Time` 译为 `Date`（零值 `null`）；`context.Context` 译为 `AbortSignal`；
// - `managedSandbox.credentialsMu` 锁在单线程 JS 中略去；
// - `tailAtRuneBoundary` 与 `preparationFailureDetail` 按 UTF-8 字节长度计算截断边界，与 Go 字符串字节语义对齐。

"use strict";

const crypto = require("node:crypto"); // 对应 Go 标准库 crypto/sha256 与 encoding/hex
const fs = require("node:fs"); // 对应 Go 标准库 os
const path = require("node:path"); // 对应 Go 标准库 path/filepath

const { ExecutionScopeRun, ExecutionScopeRepositories } = require("../domain/observability.js"); // 对应 Go domain 包常量
const { TelemetryEvent } = require("../domain/run.js"); // 对应 Go domain 包类型
const { ValidateWorkflowPreparation } = require("../domain/workspace_preparation.js"); // 对应 Go domain 包校验函数
const { readWorkspaceFile } = require("./managed_files.js"); // 对应 Go 同包函数
const { EnsureControlDirectory } = require("./materialize.js"); // 对应 Go 同包函数
const { RestoreLegacyWorkspaceAgentConfig } = require("./git_isolation.js"); // 对应 Go 同包函数
const { CommandSpec, BindGit, BindMCP, BindExtra } = require("./runtime.js"); // 对应 Go 同包类型与常量，runtime.js 待翻译
const { CommandSpecWithCredentialEnv } = require("./run_credentials_extra.js"); // 对应 Go 同包函数，run_credentials_extra.js 待翻译
const { managedSandbox, sandboxIsolationEnv } = require("./sandbox_manager.js"); // 对应 Go 同包类型与函数，sandbox_manager.js 待翻译
const { SandboxEnvironmentIdentity, ReadSandboxEnvironmentIdentity } = require("./workspace_terminal_sandbox.js"); // 对应 Go 同包函数

/**
 * 单个工作区环境重建步骤的执行收据；仅描述环境恢复结果，不代表业务节点被重新调度。
 */
class WorkspacePreparationStep {
  /**
   * 创建工作区重建步骤收据对象，按 Go 零值初始化全部字段。
   *
   * @param {Partial<WorkspacePreparationStep>} [init={}] 可选初始字段值。
   * @returns {WorkspacePreparationStep} 新的 `WorkspacePreparationStep` 实例。
   */
  constructor(init = {}) {
    this.NodeID = init.NodeID ?? "";
    this.Name = init.Name ?? "";
    this.Status = init.Status ?? "";
    this.Error = init.Error ?? "";
    this.Output = init.Output ?? "";
    this.FinishedAt = init.FinishedAt ?? null;
    this.Fingerprint = init.Fingerprint ?? "";
  }
}

/**
 * 整个沙箱的工作区环境准备状态汇总，持久化于 `.agentflow/workspace-preparation/` 下。
 */
class WorkspacePreparationStatus {
  /**
   * 创建工作区准备状态对象，按 Go 零值初始化全部字段。
   *
   * @param {Partial<WorkspacePreparationStatus>} [init={}] 可选初始字段值。
   * @returns {WorkspacePreparationStatus} 新的 `WorkspacePreparationStatus` 实例。
   */
  constructor(init = {}) {
    this.Status = init.Status ?? "";
    this.StepName = init.StepName ?? "";
    this.Error = init.Error ?? "";
    this.Steps = init.Steps ?? [];
    this.UpdatedAt = init.UpdatedAt ?? null;
    this.Environment = init.Environment ?? "";
    this.ReplayBlocked = init.ReplayBlocked ?? false;
  }
}

/**
 * 读取单个沙箱的工作区准备收据。共享父子检出各自拥有独立执行环境，因此生产调用方必须传入精确的 `Sandbox.ID`；
 * 省略 `scope` 时仅读取历史无作用域收据，带作用域读取绝不回退到无作用域或其他沙箱。
 *
 * @param {string} root 工作区根目录路径。
 * @param {...string} scope 可选沙箱作用域标识（通常为 `Sandbox.ID`）。
 * @returns {WorkspacePreparationStatus} 解析得到的工作区准备状态；文件不存在或解析失败时返回默认的 `"unprepared"` 状态。
 */
function ReadWorkspacePreparationStatus(root, ...scope) {
  let state = new WorkspacePreparationStatus({ Status: "unprepared", Steps: [] });
  const elements = [root, ".agentflow", ...preparationScopeElements(...scope), "state.json"];
  try {
    const raw = readWorkspaceFile(root, path.join(...elements));
    const parsed = JSON.parse(raw.toString("utf8"));
    if (parsed && typeof parsed === "object") {
      state = new WorkspacePreparationStatus({
        Status: parsed.status ?? state.Status,
        StepName: parsed.stepName ?? state.StepName,
        Error: parsed.error ?? state.Error,
        Steps: Array.isArray(parsed.steps)
          ? parsed.steps.map(
              (s) =>
                new WorkspacePreparationStep({
                  NodeID: s.nodeId ?? "",
                  Name: s.name ?? "",
                  Status: s.status ?? "",
                  Error: s.error ?? "",
                  Output: s.output ?? "",
                  FinishedAt: s.finishedAt ? new Date(s.finishedAt) : null,
                  Fingerprint: s.fingerprint ?? "",
                })
            )
          : state.Steps,
        UpdatedAt: parsed.updatedAt ? new Date(parsed.updatedAt) : state.UpdatedAt,
        Environment: parsed.environment ?? state.Environment,
        ReplayBlocked: parsed.replayBlocked ?? state.ReplayBlocked,
      });
    }
  } catch (_) {
    // 读取或反序列化失败时返回默认未准备状态
  }
  return state;
}

/**
 * 将可选作用域标识转换为 `.agentflow` 下的受控路径段列表。
 * 作用域使用 SHA-256 哈希而非原始路径段，且所有收据均位于快照排除的 `workspace-preparation` 目录下。
 *
 * @param {...string} scope 可选沙箱作用域标识。
 * @returns {string[]} 相对 `.agentflow` 的路径段数组。
 */
function preparationScopeElements(...scope) {
  const elements = ["workspace-preparation"];
  if (scope.length > 0 && scope[0] !== "") {
    const sum = crypto.createHash("sha256").update(scope[0], "utf8").digest("hex");
    elements.push(sum);
  }
  return elements;
}

/**
 * 将工作区准备状态以“临时文件 + 0600 权限 + 原子重命名”的方式写入 `state.json`。
 *
 * @param {string} root 工作区根目录路径。
 * @param {WorkspacePreparationStatus} state 待持久化的工作区准备状态。
 * @param {...string} scope 可选沙箱作用域标识。
 * @returns {void} 无返回值；目录准备、序列化或写盘失败时抛出 `Error`。
 */
function saveWorkspacePreparationStatus(root, state, ...scope) {
  const dir = EnsureControlDirectory(root, ...preparationScopeElements(...scope));
  const raw = JSON.stringify(state);
  const tempPath = path.join(dir, ".state-" + crypto.randomBytes(8).toString("hex"));
  const fd = fs.openSync(tempPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try {
    let writeErr = null;
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, raw);
    } catch (err) {
      writeErr = err;
    }
    let closeErr = null;
    try {
      fs.closeSync(fd);
    } catch (err) {
      closeErr = err;
    }
    if (writeErr === null) {
      writeErr = closeErr;
    }
    if (writeErr !== null) {
      throw writeErr;
    }
    fs.renameSync(tempPath, path.join(dir, "state.json"));
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch (_) {
      // 忽略清理临时文件时的错误
    }
    throw err;
  }
}

/**
 * 获取用于计算工作区重建依赖图的工作流定义。
 * 当协作模式为自由协作（`"group"`）且存在 `SOPCheckpoint` 时，保留原始 SOP 依赖图快照并补齐沙箱快照。
 *
 * @param {Object} wf 当前工作流定义（`domain.WorkflowDefinition`）。
 * @returns {Object} 用于重建步骤拓扑排序的工作流定义。
 */
function WorkspacePreparationWorkflow(wf) {
  if (wf.CollaborationMode === "group" && wf.SOPCheckpoint !== null && wf.SOPCheckpoint !== undefined) {
    const snapshot = { ...wf.SOPCheckpoint.Workflow };
    if (snapshot.SandboxSnapshot === null || snapshot.SandboxSnapshot === undefined) {
      snapshot.SandboxSnapshot = wf.SandboxSnapshot;
    }
    return snapshot;
  }
  return wf;
}

/**
 * 基于完整冻结依赖图做拓扑排序，按执行顺序筛选出标记了 `RunOnWorkspaceRebuild` 的脚本节点。
 *
 * @param {Object} wf 工作流定义（`domain.WorkflowDefinition`）。
 * @returns {Array<Object>} 按依赖顺序排列的重建节点数组；若依赖缺失节点或存在循环依赖则抛出 `Error`。
 */
function preparationNodes(wf) {
  wf = WorkspacePreparationWorkflow(wf);
  const nodes = {};
  for (const n of wf.Nodes || []) {
    nodes[n.ID] = n;
  }
  const done = {};
  const ordered = [];
  const totalNodes = Object.keys(nodes).length;
  while (Object.keys(done).length < totalNodes) {
    let progress = false;
    for (const node of wf.Nodes || []) {
      if (done[node.ID]) {
        continue;
      }
      let blocked = false;
      for (const edge of wf.Edges || []) {
        if (edge.Target === node.ID) {
          if (!Object.prototype.hasOwnProperty.call(nodes, edge.Source)) {
            throw new Error(`工作区重建步骤依赖不存在的节点 ${edge.Source}`);
          }
          if (!done[edge.Source]) {
            blocked = true;
          }
        }
      }
      if (blocked) {
        continue;
      }
      done[node.ID] = true;
      progress = true;
      if (node.RunOnWorkspaceRebuild) {
        ordered.push(node);
      }
    }
    if (!progress) {
      throw new Error("工作区重建步骤存在循环依赖");
    }
  }
  return ordered;
}

/**
 * 获取工作流中按依赖顺序排列的工作区重建节点列表；若依赖图无效则静默返回空数组。
 *
 * @param {Object} wf 工作流定义（`domain.WorkflowDefinition`）。
 * @returns {Array<Object>} 按拓扑顺序排列的重建节点数组。
 */
function PreparationNodes(wf) {
  try {
    return preparationNodes(wf);
  } catch (_) {
    return [];
  }
}

/**
 * 计算单个重建步骤的内容指纹（SHA-256 十六进制字符串），纳入节点定义、仓库上下文与沙箱规格快照。
 *
 * @param {Object} node 工作流节点定义（`domain.WorkflowNode`）。
 * @param {Array<Object>} repositories 仓库上下文列表（`[]domain.RepositoryContext`）。
 * @param {Object | null} snapshot 沙箱规格快照（`*domain.RunnerSandboxSpec`）。
 * @returns {string} 64 位小写十六进制 SHA-256 指纹。
 */
function preparationFingerprint(node, repositories, snapshot) {
  const raw = JSON.stringify({ Node: node, Repos: repositories, Sandbox: snapshot });
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

/**
 * 使用 POSIX 单引号转义字符串，确保可安全拼接到 Shell 命令中。
 *
 * @param {string} s 原始字符串。
 * @returns {string} 经单引号安全包裹的字符串。
 */
function preparationQuote(s) {
  return "'" + s.replaceAll("'", "'\"'\"'") + "'";
}

// preparationOutputLimit 限制单个准备步骤保留的脚本输出上限（32 KiB）。
const preparationOutputLimit = 32 << 10;

const preparationANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const preparationSecretKey = /(api[_-]?key|token|secret|password|passwd|authorization|credential)/i;
const preparationSecretAssignment = /(\b[\w.-]*(?:api[_-]?key|token|secret|password|passwd|authorization)[\w.-]*["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|(?:Bearer\s+)?[^\s,;]+)/gi;
const preparationURLCredentials = /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi;

/**
 * 对重建脚本的输出执行敏感凭证脱敏、ANSI 控制序列清除及 URL 内嵌凭证擦除。
 * 先按长度降序替换具体已知密钥，避免短密钥先替换导致长密钥残留可识别后缀。
 *
 * @param {Object} sb 沙箱实例（`Sandbox`）。
 * @param {string} output 原始脚本输出文本。
 * @returns {string} 脱敏并清洗后的 UTF-8 文本。
 */
function redactPreparationOutput(sb, output) {
  let secrets = [];
  if (sb instanceof managedSandbox) {
    const credentials = sb.credentials;
    if (credentials) {
      secrets.push(
        credentials.CodeBuddy?.APIKey ?? "",
        credentials.Codex?.APIKey ?? "",
        credentials.ClaudeCode?.APIKey ?? ""
      );
      for (const credential of Object.values(credentials.GitHTTPCredentials || {})) {
        secrets.push(credential.Token ?? "");
      }
      for (const secret of Object.values(credentials.Extra || {})) {
        secrets.push(secret ?? "");
      }
      for (const server of Object.values(credentials.MCPServers || {})) {
        for (const value of Object.values(server.Headers || {})) {
          secrets.push(value);
          if (value.toLowerCase().startsWith("bearer ")) {
            secrets.push(value.slice("bearer ".length));
          }
        }
        for (const [key, value] of Object.entries(server.Environment || {})) {
          if (preparationSecretKey.test(key)) {
            secrets.push(value);
          }
        }
      }
    }
  }
  for (const [key, value] of Object.entries(sandboxIsolationEnv(sb) || {})) {
    if (preparationSecretKey.test(key)) {
      secrets.push(value);
    }
  }
  // 先替换更长的凭证，避免短 token 优先替换后留下长凭证的可识别尾部。
  secrets = secrets.map((s) => String(s).trim());
  secrets.sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    if (secret !== "") {
      output = output.replaceAll(secret, "[redacted]");
    }
  }
  output = output.replace(preparationANSI, "");
  output = output.replace(preparationSecretAssignment, "$1[redacted]");
  output = output.replace(preparationURLCredentials, "$1[redacted]@");
  return Buffer.from(output, "utf8").toString("utf8");
}

/**
 * 从重建失败的完整输出中提取精简的末尾诊断摘要（最多 8 行、2 KiB 字节上限），
 * 过滤空行与 CLI 自动附加的 usage/参数帮助样板行。
 *
 * @param {string} output 已脱敏的脚本输出文本。
 * @returns {string} 适合拼接到错误消息中的尾部诊断摘要。
 */
function preparationFailureDetail(output) {
  output = output.trim();
  let lines = [];
  for (let line of output.split("\n")) {
    line = line.trim();
    // CLI 常在真实报错后附加冗长的帮助签名，过滤掉以免挤掉真正可诊断的错误信息。
    if (line === "" || line.toLowerCase().startsWith("usage:") || line.split(" [--").length - 1 >= 2) {
      continue;
    }
    lines.push(line);
  }
  if (lines.length > 8) {
    lines = lines.slice(lines.length - 8);
  }
  output = lines.join("\n");
  const limit = 2 << 10;
  if (Buffer.byteLength(output, "utf8") > limit) {
    const prefix = "…\n";
    output = prefix + tailAtRuneBoundary(output, limit - Buffer.byteLength(prefix, "utf8"));
  }
  return output;
}

/**
 * 返回字符串末尾最多 `limit` 个 UTF-8 字节的子串；若截断位置落在多字节 UTF-8 字符中间，
 * 则向后移动到下一个合法字符起始字节，保证结果不会以残缺字符开头。
 *
 * @param {string} s 原始字符串。
 * @param {number} limit 允许保留的最大 UTF-8 字节数。
 * @returns {string} 按字符边界截断后的尾部字符串。
 */
function tailAtRuneBoundary(s, limit) {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= limit) {
    return s;
  }
  let start = buf.length - limit;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}

/**
 * 构造单个工作区重建节点的 Shell 执行脚本，注入 `AGENTFLOW_WORKSPACE`、`AGENTFLOW_EXECUTION_SCOPE`
 * 以及可选代码仓库相关的环境变量与目录切换指令。
 *
 * @param {Object} node 工作流节点定义（`domain.WorkflowNode`）。
 * @param {Object | null} repo 可选代码仓库上下文（`*domain.RepositoryContext`）。
 * @returns {string} 可直接交由 `sh -lc` 执行的完整脚本字符串。
 */
function preparationCommand(node, repo) {
  let script = node.Script;
  if (node.Type === "command") {
    script = node.Command;
  }
  if (node.ScriptLanguage === "python" && node.Type !== "command") {
    script = "python3 -c " + preparationQuote(script);
  }
  let scope = node.ExecutionScope;
  if (scope === "") {
    scope = ExecutionScopeRun;
  }
  let prefix =
    'export AGENTFLOW_WORKSPACE="$PWD"\nexport AGENTFLOW_EXECUTION_SCOPE=' +
    preparationQuote(scope) +
    "\n";
  if (repo !== null && repo !== undefined) {
    prefix +=
      "export AGENTFLOW_REPOSITORY_ID=" +
      preparationQuote(repo.RepositoryID) +
      "\nexport AGENTFLOW_REPOSITORY_NAME=" +
      preparationQuote(repo.Name) +
      "\nexport AGENTFLOW_REPOSITORY_DIR=" +
      preparationQuote(repo.WorkspaceDir) +
      "\ncd -- " +
      preparationQuote(repo.WorkspaceDir) +
      " || exit $?\n";
  }
  return prefix + script;
}

/**
 * 仅在执行环境发生重建时，按依赖顺序重放已明确标记为工作区重建步骤的脚本，并更新对应沙箱的准备收据。
 * 调用方需保证同一沙箱的准备过程串行执行；源码文件变动不会使已有收据失效。
 *
 * @param {AbortSignal | null} ctx 取消控制上下文信号。
 * @param {Object} sb 目标沙箱实例（`Sandbox`）。
 * @param {Object} wf 工作流定义（`domain.WorkflowDefinition`）。
 * @param {Array<Object>} repositories 仓库上下文列表（`[]domain.RepositoryContext`）。
 * @param {((event: Object) => void) | null} sink 可选遥测事件接收回调（`EventSink`）。
 * @returns {WorkspacePreparationStatus} 准备完成后的工作区准备状态；任意前置校验或脚本执行失败时抛出 `Error`。
 */
function EnsureWorkspacePreparation(ctx, sb, wf, repositories, sink) {
  wf = WorkspacePreparationWorkflow(wf);
  let nodes;
  try {
    nodes = preparationNodes(wf);
    ValidateWorkflowPreparation(wf);
  } catch (err) {
    throw err;
  }
  const epoch = SandboxEnvironmentIdentity(ctx, sb);
  RestoreLegacyWorkspaceAgentConfig(ctx, sb.Workspace(), repositories);
  const old = ReadWorkspacePreparationStatus(sb.Workspace(), sb.ID());
  const prior = {};
  if (old.Environment === epoch) {
    for (const step of old.Steps) {
      prior[step.NodeID] = step;
    }
  }
  const state = new WorkspacePreparationStatus({
    Status: "preparing",
    Steps: [],
    Environment: epoch,
    UpdatedAt: new Date(),
  });
  if (old.Environment === epoch) {
    state.Steps = [...old.Steps];
  }
  const setStep = (step) => {
    for (let i = 0; i < state.Steps.length; i++) {
      if (state.Steps[i].NodeID === step.NodeID) {
        state.Steps[i] = step;
        return i;
      }
    }
    state.Steps.push(step);
    return state.Steps.length - 1;
  };
  const fail = (err) => {
    state.Status = "failed";
    state.Error = err.message;
    state.UpdatedAt = new Date();
    try {
      saveWorkspacePreparationStatus(sb.Workspace(), state, sb.ID());
    } catch (_) {
      // 忽略失败状态落盘时的二次错误
    }
    throw err;
  };
  const emit = (node, status, message) => {
    if (sink !== null && sink !== undefined) {
      sink(
        new TelemetryEvent({
          Category: "workspace",
          Name: "workspace.preparation." + status,
          Message: message,
          Attributes: { preparationNodeId: node.ID, preparationNodeName: node.Name },
        })
      );
    }
  };
  for (const node of nodes) {
    if (ctx && ctx.aborted) {
      return fail(ctx.reason || new Error("context canceled"));
    }
    const fingerprint = preparationFingerprint(node, repositories, wf.SandboxSnapshot);
    const cached = prior[node.ID] || new WorkspacePreparationStep();
    if (old.Environment === epoch && (old.Status === "ready" || old.ReplayBlocked) && cached.Fingerprint === "") {
      const message = `当前环境缺少已完成脚本 ${node.Name} 的执行记录；为避免重复操作，请从该节点正常重跑，或重建工作区后再恢复`;
      state.ReplayBlocked = true;
      setStep(new WorkspacePreparationStep({ NodeID: node.ID, Name: node.Name, Status: "unprepared", Error: message }));
      return fail(new Error(message));
    }
    if (cached.Status === "ready" && cached.Fingerprint === fingerprint) {
      setStep(cached);
      continue;
    }
    const step = new WorkspacePreparationStep({
      NodeID: node.ID,
      Name: node.Name,
      Status: "preparing",
      Fingerprint: fingerprint,
    });
    const at = setStep(step);
    state.StepName = node.Name;
    state.UpdatedAt = new Date();
    try {
      saveWorkspacePreparationStatus(sb.Workspace(), state, sb.ID());
    } catch (err) {
      return fail(err);
    }
    emit(node, "started", "正在恢复工作区环境：" + node.Name);
    let output = "";
    const execute = (repo) => {
      let spec = new CommandSpec({
        Argv: ["sh", "-lc", preparationCommand(node, repo)],
        Provider: "script",
        CredentialBindings: [BindGit, BindMCP],
      });
      // 重建环境严格按正常执行路径绑定节点声明的额外凭证，避免回退读取宿主机环境变量。
      if (node.CredentialEnv && Object.keys(node.CredentialEnv).length > 0) {
        if (typeof sb.CredentialSnapshot === "function") {
          spec = CommandSpecWithCredentialEnv(spec, node.CredentialEnv, sb.CredentialSnapshot());
        } else {
          spec.CredentialBindings = [...spec.CredentialBindings, BindExtra];
          spec.ExtraCredentialEnv = node.CredentialEnv;
        }
      }
      let raw = "";
      let execErr = null;
      try {
        raw = sb.Exec(ctx, spec, null);
      } catch (err) {
        raw = err.output ?? "";
        execErr = err;
      }
      output = tailAtRuneBoundary(output + redactPreparationOutput(sb, raw), preparationOutputLimit);
      if (execErr !== null) {
        throw execErr;
      }
    };
    let stepErr = null;
    try {
      if (node.ExecutionScope === ExecutionScopeRepositories) {
        if (!repositories || repositories.length === 0) {
          throw new Error(`重建步骤 ${node.Name} 需要代码仓库`);
        }
        for (let i = 0; i < repositories.length; i++) {
          execute(repositories[i]);
        }
      } else {
        execute(null);
      }
    } catch (err) {
      stepErr = err;
    }
    state.Steps[at].Output = output;
    state.Steps[at].FinishedAt = new Date();
    if (stepErr !== null) {
      state.Steps[at].Status = "failed";
      let failureMessage = `恢复工作区 ${node.Name}：${stepErr.message}`;
      const detail = preparationFailureDetail(output);
      if (detail !== "") {
        failureMessage = `${failureMessage}\n${detail}`;
      }
      const failure = new Error(failureMessage, { cause: stepErr });
      state.Steps[at].Error = failure.message;
      emit(node, "failed", "工作区环境恢复失败：" + node.Name);
      return fail(failure);
    }
    state.Steps[at].Status = "ready";
    emit(node, "completed", "工作区环境恢复完成：" + node.Name);
  }
  state.Status = "ready";
  state.StepName = "";
  state.UpdatedAt = new Date();
  try {
    saveWorkspacePreparationStatus(sb.Workspace(), state, sb.ID());
  } catch (err) {
    return fail(err);
  }
  return state;
}

/**
 * 登记一次正常调度执行的重建脚本成功记录；本函数不执行任何命令，仅更新工作区准备收据，
 * 以便后续节点识别该步骤已完成而无需重复执行。
 *
 * @param {AbortSignal | null} ctx 取消控制上下文信号。
 * @param {Object} sb 目标沙箱实例（`Sandbox`）。
 * @param {Object} wf 工作流定义（`domain.WorkflowDefinition`）。
 * @param {Array<Object>} repositories 仓库上下文列表（`[]domain.RepositoryContext`）。
 * @param {string} nodeID 已成功执行的节点标识。
 * @param {string} output 该节点的执行输出文本。
 * @returns {WorkspacePreparationStatus} 更新并落盘后的工作区准备状态；节点校验、环境探测或写盘失败时抛出 `Error`。
 */
function RecordWorkspacePreparation(ctx, sb, wf, repositories, nodeID, output) {
  wf = WorkspacePreparationWorkflow(wf);
  let selected = null;
  for (const node of wf.Nodes || []) {
    if (node.ID === nodeID && node.RunOnWorkspaceRebuild) {
      selected = node;
      break;
    }
  }
  if (selected === null) {
    throw new Error(`节点 ${nodeID} 未启用工作区重建执行`);
  }
  if (selected.Type !== "script" && selected.Type !== "command") {
    throw new Error("工作区重建节点必须为脚本");
  }
  const epoch = ReadSandboxEnvironmentIdentity(ctx, sb);
  let state = ReadWorkspacePreparationStatus(sb.Workspace(), sb.ID());
  if (state.Environment !== epoch) {
    state = new WorkspacePreparationStatus({ Steps: [], Environment: epoch });
  }
  if (Buffer.byteLength(output, "utf8") > preparationOutputLimit) {
    output = Buffer.from(output, "utf8").subarray(0, preparationOutputLimit).toString("utf8");
  }
  const step = new WorkspacePreparationStep({
    NodeID: nodeID,
    Name: selected.Name,
    Status: "ready",
    Output: output,
    Fingerprint: preparationFingerprint(selected, repositories, wf.SandboxSnapshot),
    FinishedAt: new Date(),
  });
  let replaced = false;
  for (let i = 0; i < state.Steps.length; i++) {
    if (state.Steps[i].NodeID === nodeID) {
      state.Steps[i] = step;
      replaced = true;
      break;
    }
  }
  if (!replaced) {
    state.Steps.push(step);
  }
  state.Status = "ready";
  state.StepName = "";
  state.Error = "";
  state.ReplayBlocked = false;
  state.UpdatedAt = new Date();
  saveWorkspacePreparationStatus(sb.Workspace(), state, sb.ID());
  return state;
}

/**
 * 判断工作流是否不包含任何工作区重建步骤；若为 `true`，SOP 节点可直接跳过环境准备流程。
 *
 * @param {Object} wf 工作流定义（`domain.WorkflowDefinition`）。
 * @returns {boolean} 无任何重建步骤且依赖图合法时返回 `true`，否则返回 `false`。
 */
function WorkspacePreparationTrivial(wf) {
  try {
    const nodes = preparationNodes(WorkspacePreparationWorkflow(wf));
    return nodes.length === 0;
  } catch (_) {
    return false;
  }
}

/**
 * 判断已有的工作区准备收据在当前环境代际与工作流定义下是否可直接复用。
 *
 * @param {WorkspacePreparationStatus} state 已读取的工作区准备状态。
 * @param {Object} wf 工作流定义（`domain.WorkflowDefinition`）。
 * @param {Array<Object>} repositories 仓库上下文列表。
 * @param {string} epoch 当前沙箱的环境代际标识。
 * @returns {boolean} 当状态为 `"ready"`、环境代际匹配且所有重建步骤指纹一致时返回 `true`，否则返回 `false`。
 */
function WorkspacePreparationReusable(state, wf, repositories, epoch) {
  wf = WorkspacePreparationWorkflow(wf);
  if (state.Status !== "ready" || state.Environment !== epoch) {
    return false;
  }
  let nodes;
  try {
    nodes = preparationNodes(wf);
  } catch (_) {
    return false;
  }
  const cached = {};
  for (const step of state.Steps || []) {
    cached[step.NodeID] = step;
  }
  for (const node of nodes) {
    const step = cached[node.ID];
    if (
      !step ||
      step.Status !== "ready" ||
      step.Fingerprint !== preparationFingerprint(node, repositories, wf.SandboxSnapshot)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 生成可安全对外展示的工作区准备状态副本，清除内部环境代际、重放阻断标记以及各步骤的输出正文与指纹。
 *
 * @param {WorkspacePreparationStatus} state 原始工作区准备状态。
 * @returns {WorkspacePreparationStatus} 脱敏后的公开状态副本。
 */
function PublicWorkspacePreparationStatus(state) {
  const steps = (state.Steps || []).map(
    (step) =>
      new WorkspacePreparationStep({
        ...step,
        Output: "",
        Fingerprint: "",
      })
  );
  return new WorkspacePreparationStatus({
    ...state,
    Environment: "",
    ReplayBlocked: false,
    Steps: steps,
  });
}

module.exports = {
  WorkspacePreparationStep,
  WorkspacePreparationStatus,
  ReadWorkspacePreparationStatus,
  preparationScopeElements,
  saveWorkspacePreparationStatus,
  WorkspacePreparationWorkflow,
  preparationNodes,
  PreparationNodes,
  preparationFingerprint,
  preparationQuote,
  preparationOutputLimit,
  redactPreparationOutput,
  preparationFailureDetail,
  tailAtRuneBoundary,
  preparationCommand,
  EnsureWorkspacePreparation,
  RecordWorkspacePreparation,
  WorkspacePreparationTrivial,
  WorkspacePreparationReusable,
  PublicWorkspacePreparationStatus,
};
