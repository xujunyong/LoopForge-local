// outputs.js —— 对应 Go 文件：internal/runner/outputs.go
//
// 文件作用与职责边界：
// 负责在 Runner 侧执行任务前准备调用工作区（恢复归档产物、清理旧门禁结果、写入上游输入文件），
// 以及在任务结束（无论成功或失败）后收集声明的输出文件、尝试找回错放位置的输出文件、
// 汇总各仓库补丁清单（patch inventory）并探测前端工作区事实。
//
// Go 与 JS 语法差异说明：
// - Go 的 `var invocationWorkspaceLocks sync.Map` 译为 `new Map()`；因 JS 单线程执行，
//   `lockInvocationWorkspace` 保留路径归一化与释放回调结构，锁本身为空操作；
// - Go 的 `defer unlock()` 译为 `try ... finally`；
// - Go 的多返回值 `(files, tooLarge)` 译为二元组 `[files, tooLarge]`；
// - Go 的 `filepath.WalkDir` 译为基于 `fs.readdirSync(..., { withFileTypes: true })` 的遍历逻辑。

"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { DetectFrontendProject } = require("../domain/preview_detect.js");
const {
  SafeWorkspaceRelPath,
  RunnerTaskOutputs,
  RunnerWorkspaceFacts,
} = require("../domain/runner.js");
const { PatchInventory } = require("../gitwork/patch.js");
const { RestoreMissingWorkspaceArtifacts } = require("../runtime/workspace_artifacts.js");

/**
 * 为当前节点准备调用工作区：恢复缺失的归档产物、清理上一次调用残留的门禁结果文件并写入上游输入文件。
 * 使用场景：Runner 在启动执行器进程或沙箱命令前调用。
 *
 * @param {string} workspace 任务工作区根目录路径。
 * @param {Object | null} inv 任务调用配置（`*domain.RunnerInvocation`）。
 * @returns {void} 无返回值；遇到非法路径或文件写入失败时抛出异常。
 */
function prepareInvocationWorkspace(workspace, inv) {
  if (inv == null) {
    return;
  }
  // 并行分支消费同一上游产物时会写入同一输入文件，通过工作区锁避免 chmod/write/chmod 交错。
  const unlock = lockInvocationWorkspace(workspace);
  try {
    try {
      RestoreMissingWorkspaceArtifacts(workspace, inv.ArchivedFiles);
    } catch (err) {
      throw new Error(`restore archived outputs: ${err.message}`, { cause: err });
    }
    const rel = (inv.GateResultPath ?? "").trim();
    if (rel !== "") {
      if (!SafeWorkspaceRelPath(rel)) {
        throw new Error(`unsafe gate result path ${JSON.stringify(rel)}`);
      }
      try {
        fs.rmSync(path.join(workspace, ...rel.split("/")), { recursive: true, force: true });
      } catch (err) {
        throw new Error(`clear gate result: ${err.message}`, { cause: err });
      }
    }
    for (const input of inv.Inputs ?? []) {
      writeInputFile(workspace, input);
    }
  } finally {
    unlock();
  }
}

// 对应 Go `sync.Map`：规范化绝对工作区路径 -> 锁占位对象。
const invocationWorkspaceLocks = new Map();

/**
 * 获取指定工作区路径的互斥锁并返回解锁函数（单线程 JS 中保留路径键登记，加锁/解锁为空操作）。
 * 使用场景：`prepareInvocationWorkspace` 串行化同一工作区的输入文件写入操作。
 *
 * @param {string} workspace 工作区目录路径。
 * @returns {Function} 释放工作区锁的无参回调函数。
 */
function lockInvocationWorkspace(workspace) {
  let key = path.normalize(workspace);
  try {
    key = path.resolve(key);
  } catch {
    // 无法转为绝对路径时保留归一化路径。
  }
  if (!invocationWorkspaceLocks.has(key)) {
    invocationWorkspaceLocks.set(key, {});
  }
  return () => {};
}

/**
 * 校验输入文件相对路径安全性并将其以只读权限（先 0600 写入，后 0444 锁定）写入 `.agentflow/inputs/` 目录。
 * 使用场景：`prepareInvocationWorkspace` 逐个落地控制面解析好的上游输入文件。
 *
 * @param {string} workspace 工作区根目录路径。
 * @param {Object} input 输入文件定义（`domain.RunnerInputFile`，含 `Path` 与 `Content`）。
 * @returns {void} 无返回值；路径不合法、目标非普通文件或 I/O 失败时抛出异常。
 */
function writeInputFile(workspace, input) {
  if (!SafeWorkspaceRelPath(input.Path) || !input.Path.startsWith(".agentflow/inputs/")) {
    throw new Error(`unsafe input path ${JSON.stringify(input.Path)}`);
  }
  const target = path.join(workspace, ...input.Path.split("/"));
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
  } catch (err) {
    throw new Error(`create input directory: ${err.message}`, { cause: err });
  }
  let info = null;
  try {
    info = fs.lstatSync(target);
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw err;
    }
  }
  if (info != null) {
    if (!info.isFile()) {
      throw new Error(`input path is not a regular file: ${input.Path}`);
    }
    fs.chmodSync(target, 0o600);
  }
  try {
    fs.writeFileSync(target, Buffer.from(input.Content ?? "", "utf8"), { mode: 0o600 });
  } catch (err) {
    throw new Error(`write input ${input.Path}: ${err.message}`, { cause: err });
  }
  fs.chmodSync(target, 0o444);
}

/**
 * 收集任务声明的输出文件、各仓库检出目录的补丁清单及前端项目探测事实；无论成功还是失败都会执行以保留诊断信息。
 * 使用场景：Runner 在节点执行完毕准备向控制面上报任务结果时调用。
 *
 * @param {string} workspace 任务工作区根目录路径。
 * @param {Object | null} inv 任务调用配置（`*domain.RunnerInvocation`）。
 * @returns {RunnerTaskOutputs | null} 任务输出汇总对象；未开启输出上报时返回 `null`。
 */
function collectTaskOutputs(workspace, inv) {
  if (inv == null || !inv.ReportOutputs) {
    return null;
  }
  const out = new RunnerTaskOutputs();
  if (inv.RecoverOutputs) {
    out.Recovered = recoverOutputFiles(workspace, inv.OutputFiles);
  }
  const [files, tooLarge] = readOutputFiles(workspace, inv.OutputFiles);
  out.Files = files;
  out.TooLarge = tooLarge;
  out.Patches = collectPatchInventories(workspace, patchInventoryDirs(inv));
  const [frontend, evidence] = DetectFrontendProject(workspace);
  out.Facts = new RunnerWorkspaceFacts({ Frontend: frontend, FrontendEvidence: evidence });
  return out;
}

/**
 * 读取所有路径安全、为普通文件且未超出上传字节上限的输出文件；超限文件仅记录其相对路径。
 * 使用场景：`collectTaskOutputs` 读取待回传控制面的文本输出产物。
 *
 * @param {string} workspace 任务工作区根目录路径。
 * @param {string[]} rels 期望收集的相对路径列表。
 * @returns {[Object.<string, string> | null, string[] | null]} 返回 `[files, tooLarge]` 二元组；无命中项时对应元素保持 `null`。
 */
function readOutputFiles(workspace, rels) {
  const { maxArtifactUploadBytes } = require("./daemon.js"); // 待翻译
  let files = null;
  let tooLarge = null;
  for (const rel of rels ?? []) {
    if (!SafeWorkspaceRelPath(rel)) {
      continue;
    }
    const full = path.join(workspace, ...rel.split("/"));
    let info;
    try {
      info = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (!info.isFile()) {
      continue;
    }
    if (info.size > maxArtifactUploadBytes) {
      if (tooLarge == null) {
        tooLarge = [];
      }
      tooLarge.push(rel);
      continue;
    }
    let data;
    try {
      data = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }
    if (files == null) {
      files = {};
    }
    files[rel] = data;
  }
  return [files, tooLarge];
}

/**
 * 列出需要采集补丁清单的工作区相对检出目录：无仓库配置时返回 `[""]`（工作区根目录），否则返回各仓库的相对检出目录。
 * 使用场景：`collectTaskOutputs` 决定需要扫描 Git 变更补丁的目录列表。
 *
 * @param {Object | null} inv 任务调用配置（`*domain.RunnerInvocation`）。
 * @returns {string[]} 以正斜杠表示的工作区相对目录数组。
 */
function patchInventoryDirs(inv) {
  const { invocationRepositoryContexts, safeRunnerRepoDir } = require("./daemon.js"); // 待翻译
  const repositories = invocationRepositoryContexts(inv);
  if ((repositories ?? []).length === 0) {
    return [""];
  }
  const dirs = [];
  for (const repository of repositories) {
    dirs.push(safeRunnerRepoDir(repository.WorkspaceDir).split(path.sep).join("/"));
  }
  return dirs;
}

/**
 * 为每个存在非空 Git 变更补丁的目录采集补丁清单文本；若所有目录均无变更则返回 `null`。
 * 使用场景：`collectTaskOutputs` 汇总本次任务在各仓库产生的变更补丁。
 *
 * @param {string} workspace 任务工作区根目录路径。
 * @param {string[]} dirs 待扫描的工作区相对目录列表。
 * @returns {Object.<string, string> | null} 目录相对路径到补丁清单文本的映射；无变更时返回 `null`。
 */
function collectPatchInventories(workspace, dirs) {
  let patches = null;
  for (const dir of dirs ?? []) {
    let patch;
    try {
      patch = PatchInventory(path.join(workspace, ...dir.split("/")));
    } catch {
      continue;
    }
    if (patch == null || patch.length === 0) {
      continue;
    }
    if (patches == null) {
      patches = {};
    }
    patches[dir] = Buffer.isBuffer(patch) ? patch.toString("utf8") : String(patch);
  }
  return patches;
}

/**
 * 当 Agent 将声明的输出文件写到了工作区其他子目录而非目标路径时，按同名文件搜索并复制回目标位置。
 * 使用场景：`collectTaskOutputs` 在开启 `RecoverOutputs` 时执行产物自动归位。
 *
 * @param {string} workspace 任务工作区根目录路径。
 * @param {string[]} outputs 声明的输出文件相对路径列表。
 * @returns {string[] | null} 成功归位的记录列表（格式：`<目标路径> ← <来源路径>`）；无归位项时返回 `null`。
 */
function recoverOutputFiles(workspace, outputs) {
  const { maxArtifactUploadBytes } = require("./daemon.js"); // 待翻译
  let recovered = null;
  for (const rel of outputs ?? []) {
    if (!SafeWorkspaceRelPath(rel)) {
      continue;
    }
    const dest = path.join(workspace, ...rel.split("/"));
    try {
      fs.lstatSync(dest);
      continue;
    } catch {
      // 目标文件不存在，继续尝试搜索同名文件。
    }
    const src = findNamedFile(workspace, path.posix.basename(rel), 4);
    if (src === "" || src === dest) {
      continue;
    }
    let info;
    try {
      info = fs.lstatSync(src);
    } catch {
      continue;
    }
    if (!info.isFile() || info.size > maxArtifactUploadBytes) {
      continue;
    }
    let data;
    try {
      data = fs.readFileSync(src);
    } catch {
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o755 });
      fs.writeFileSync(dest, data, { mode: 0o644 });
    } catch {
      continue;
    }
    const from = path.relative(workspace, src);
    if (recovered == null) {
      recovered = [];
    }
    recovered.push(`${rel} ← ${from.split(path.sep).join("/")}`);
  }
  return recovered;
}

/**
 * 在指定根目录下按最大深度限制遍历查找首个同名普通文件，跳过 `.git`、`node_modules`、`.agentflow` 目录。
 * 使用场景：`recoverOutputFiles` 查找 Agent 错放位置的输出文件。
 *
 * @param {string} root 搜索根目录路径。
 * @param {string} name 目标文件名（不含目录）。
 * @param {number} maxDepth 允许深入的最大目录层级数。
 * @returns {string} 找到的文件完整路径；未找到时返回空字符串。
 */
function findNamedFile(root, name, maxDepth) {
  let found = "";
  const walk = (dir) => {
    if (found !== "") {
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of entries) {
      if (found !== "") {
        return;
      }
      const p = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (d.name === ".git" || d.name === "node_modules" || d.name === ".agentflow") {
          continue;
        }
        const rel = path.relative(root, p);
        const depth = rel.split(path.sep).length;
        if (depth >= maxDepth) {
          continue;
        }
        walk(p);
        continue;
      }
      if (d.name === name && d.isFile()) {
        found = p;
        return;
      }
    }
  };
  walk(root);
  return found;
}

module.exports = {
  prepareInvocationWorkspace,
  lockInvocationWorkspace,
  writeInputFile,
  collectTaskOutputs,
  readOutputFiles,
  patchInventoryDirs,
  collectPatchInventories,
  recoverOutputFiles,
  findNamedFile,
};
