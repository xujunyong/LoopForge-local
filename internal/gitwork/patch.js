/**
 * @file internal/gitwork/patch.js
 * @description 对应 Go 源文件：internal/gitwork/patch.go
 * 作用与职责边界：负责冻结并记录工作区的基线提交 SHA（存放在 `.git/agentflow-baseline`），
 * 选取最近的上游祖先作为比对基准，生成受体积限制的仓库变更清单（repository-patch inventory），
 * 以及解析和渲染 `git diff --name-status` 与 `--numstat` 输出。
 * 语法差异说明：
 * - Go 的 `os.OpenRoot` 在 Node.js 中无内置等价 API，此处使用 `node:fs` 针对工作区路径的 `lstatSync` / `openSync` 直接对应。
 * - Go 的 `sync.Map` 译为 JS `Map`；单线程 JS 无需 `sync.Mutex` 加锁，`lockPatchWorkspace` 保留 1:1 签名并返回空释放函数。
 * - Go 的 `(值, error)` 与 `error` 统一改为成功直接返回值（或无返回值）、失败 `throw err`；
 *   Go 的非错误多返回值（如 `(int, bool)` 等）译为固定长度数组元组。
 * - Go 的 `[]byte` 对应 Node.js `Buffer`；`map[string]*PatchFileSummary` 译为普通对象 `{}`。
 */

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { ExcludePathspecs, StageUntracked, UnquoteLsFilesPath } = require("./exclude.js"); // 对应 Go 同包 exclude.go

// MaxPatchBytes 限制单份仓库变更清单的最大字节数，与控制面产物大小上限一致。
const MaxPatchBytes = 1 << 20;

/**
 * 返回冻结基线 SHA 的存储路径（位于 `.git` 目录内部，避免泄露进工作区补丁）。
 * 使用场景：记录基线或计算补丁清单时定位基线文件。
 *
 * @param {string} workspace - Git 工作区目录路径。
 * @returns {string} `.git/agentflow-baseline` 的完整路径。
 */
function BaselinePath(workspace) {
  return path.join(workspace, ".git", "agentflow-baseline");
}

/**
 * 冻结并记录本次运行用于衡量补丁的初始基线提交 SHA。
 * 若 `.git/agentflow-baseline` 已作为普通文件存在则保持不变，不覆盖既有记录。
 * 使用场景：工作区检出完成后立即调用，使后续节点即使产生新提交也始终相对同一基线统计变更。
 *
 * @param {string} workspace - Git 工作区目录路径。
 * @param {string} baseBranch - 首选基线分支名（可为空字符串）。
 * @returns {void} 无返回值；遇到非法 `.git` 路径、无法解析基线或写入失败时抛出异常。
 */
function RecordBaseline(workspace, baseBranch) {
  // 校验工作区根目录可访问（对应 Go os.OpenRoot(workspace)）。
  fs.readdirSync(workspace);
  const gitDir = path.join(workspace, ".git");
  const baselineFile = path.join(workspace, ".git", "agentflow-baseline");
  const gitInfo = fs.lstatSync(gitDir);
  if (!gitInfo.isDirectory()) {
    throw new Error("repository .git is not a real directory");
  }
  let existingInfo = null;
  try {
    existingInfo = fs.lstatSync(baselineFile);
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw err;
    }
  }
  if (existingInfo !== null) {
    if (!existingInfo.isFile()) {
      throw new Error("repository baseline is not a regular file");
    }
    return;
  }
  let sha;
  try {
    sha = resolveBaselineSHA(workspace, baseBranch);
  } catch (err) {
    throw new Error(`resolve repository baseline: ${err.message}`);
  }
  let fd;
  try {
    fd = fs.openSync(
      baselineFile,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600
    );
  } catch (err) {
    if (err.code === "EEXIST") {
      try {
        const statInfo = fs.lstatSync(baselineFile);
        if (statInfo.isFile()) {
          return;
        }
      } catch {}
    }
    throw new Error(`record repository baseline: ${err.message}`);
  }
  let writeErr = null;
  let closeErr = null;
  try {
    fs.writeSync(fd, sha);
  } catch (err) {
    writeErr = err;
  } finally {
    try {
      fs.closeSync(fd);
    } catch (err) {
      closeErr = err;
    }
  }
  if (writeErr !== null) {
    throw new Error(`record repository baseline: ${writeErr.message}`);
  }
  if (closeErr !== null) {
    throw closeErr;
  }
}

/**
 * 按优先级依次尝试解析基线候选引用：`origin/<baseBranch>`（若指定）、`origin/master`、`origin/main`、`HEAD`。
 * 若全部解析失败，则抛出最后一个候选引用的错误。
 * 使用场景：由 `RecordBaseline` 调用，确定首次冻结的基线提交 SHA。
 *
 * @param {string} workspace - Git 工作区目录路径。
 * @param {string} baseBranch - 首选基线分支名（可为空）。
 * @returns {string} 解析得到的提交对象 ID（SHA）。
 */
function resolveBaselineSHA(workspace, baseBranch) {
  const refs = [];
  const trimmed = baseBranch.trim();
  if (trimmed !== "") {
    refs.push("origin/" + trimmed);
  }
  refs.push("origin/master", "origin/main", "HEAD");
  let lastErr = null;
  for (const ref of refs) {
    try {
      return resolveCommitSHA(workspace, ref);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

/**
 * 将给定引用解析为提交对象 ID；引用通过标准输入传入 `git cat-file`，避免分支名进入命令行参数。
 * 使用场景：由 `resolveBaselineSHA` 调用，安全解析分支或 `HEAD` 对应的提交哈希。
 *
 * @param {string} workspace - Git 工作区目录路径。
 * @param {string} ref - Git 引用名。
 * @returns {string} 40 位或 64 位小写十六进制提交对象 ID。
 */
function resolveCommitSHA(workspace, ref) {
  if (/[\r\n]/.test(ref)) {
    throw new Error(`invalid ref ${JSON.stringify(ref)}`);
  }
  let out;
  try {
    out = execFileSync("git", ["cat-file", "--batch-check=%(objectname)"], {
      cwd: workspace,
      input: ref + "^{commit}\n",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    const combined = `${err.stdout || ""}${err.stderr || ""}`.trim();
    throw new Error(`${err.message}: ${combined}`);
  }
  const sha = out.trim();
  if (!isObjectID(sha)) {
    throw new Error(`resolve ${ref}: ${sha}`);
  }
  return sha;
}

/**
 * 生成工作区相对最近基线的变更文件清单摘要（排除本地密钥与 SOP 交付物，未跟踪源码文件会先以 intent-to-add 纳入统计）。
 * 若工作区未记录基线或无实际变更则返回 `null`。
 * 使用场景：节点执行结束后汇总本阶段仓库变更清单，供后续节点提示词使用。
 *
 * @param {string} workspace - Git 工作区目录路径。
 * @returns {Buffer|null} 文本摘要的 UTF-8 `Buffer`；无基线或无变更时返回 `null`，超过 `MaxPatchBytes` 或命令失败时抛出异常。
 */
function PatchInventory(workspace) {
  // 并行分支同时结束时会盘点同一工作区；StageUntracked 的 git add -N 在 Go 中需要按工作区串行化。
  const unlock = lockPatchWorkspace(workspace);
  try {
    let baseline;
    try {
      baseline = fs.readFileSync(BaselinePath(workspace));
    } catch (err) {
      if (err.code === "ENOENT") {
        return null;
      }
      throw err;
    }
    let sha = baseline.toString("utf8").trim();
    if (sha === "") {
      return null;
    }
    sha = nearestPatchBaseline(workspace, sha);
    StageUntracked(workspace);
    const nameStatus = diffAgainstBaseline(workspace, sha, "--name-status");
    const numstat = diffAgainstBaseline(workspace, sha, "--numstat");
    if (nameStatus.toString("utf8").trim().length === 0 && numstat.toString("utf8").trim().length === 0) {
      return null;
    }
    const summary = Buffer.from(RenderPatchInventory(ParseNameStatusNumstat(nameStatus, numstat)), "utf8");
    if (summary.toString("utf8").trim().length === 0) {
      return null;
    }
    if (summary.length > MaxPatchBytes) {
      throw new Error(`repository-patch exceeds ${MaxPatchBytes} bytes`);
    }
    return summary;
  } finally {
    unlock();
  }
}

/**
 * 相对指定基线 SHA 执行 `git diff` 并附加排除路径规则。
 * 使用场景：由 `PatchInventory` 分别传入 `--name-status` 与 `--numstat` 获取差异明细。
 *
 * @param {string} workspace - Git 工作区目录路径。
 * @param {string} sha - 作为比对基准的提交 SHA。
 * @param {...string} extra - 追加给 `git diff` 的额外选项参数。
 * @returns {Buffer} `git diff` 的标准输出缓冲；退出码大于 1 或非退出错误时抛出异常。
 */
function diffAgainstBaseline(workspace, sha, ...extra) {
  const args = ["-C", workspace, "diff", ...extra, sha, "--", ".", ...ExcludePathspecs];
  try {
    return execFileSync("git", args, {
      encoding: "buffer",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const out = Buffer.concat([
      err.stdout ? Buffer.from(err.stdout) : Buffer.alloc(0),
      err.stderr ? Buffer.from(err.stderr) : Buffer.alloc(0),
    ]);
    if (typeof err.status !== "number" || err.status > 1) {
      throw new Error(`git diff baseline: ${err.message}: ${out.toString("utf8").trim()}`);
    }
    return out;
  }
}

/**
 * 在 `refs/remotes/origin` 中选取距离 `HEAD` 最近的祖先提交作为补丁基线，
 * 避免合入集成分支或主干后把上游历史改动也算入当前节点变更；若找不到更近的上游祖先，则回退为冻结的 `recorded`。
 * 使用场景：由 `PatchInventory` 调用。
 *
 * @param {string} workspace - Git 工作区目录路径。
 * @param {string} recorded - `.git/agentflow-baseline` 中记录的初始提交 SHA。
 * @returns {string} 选定的基线提交 SHA。
 */
function nearestPatchBaseline(workspace, recorded) {
  let headOut;
  try {
    headOut = execFileSync("git", ["-C", workspace, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return recorded;
  }
  const head = headOut.trim();
  let best = recorded.trim();
  let [bestCount, bestOK] = revListCount(workspace, best, head);
  if (!bestOK) {
    bestCount = Number.MAX_SAFE_INTEGER;
  }
  let refs;
  try {
    refs = execFileSync(
      "git",
      ["-C", workspace, "for-each-ref", "--format=%(objectname) %(refname:short)", "refs/remotes/origin"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
  } catch {
    return best;
  }
  for (const line of refs.split("\n")) {
    const trimmed = line.trim();
    const spaceIdx = trimmed.indexOf(" ");
    if (spaceIdx < 0) {
      continue;
    }
    const sha = trimmed.slice(0, spaceIdx);
    const name = trimmed.slice(spaceIdx + 1);
    if (sha === "" || sha === head) {
      continue;
    }
    if (name.toLowerCase() === "origin/head") {
      continue;
    }
    try {
      execFileSync("git", ["-C", workspace, "merge-base", "--is-ancestor", sha, head], {
        stdio: ["ignore", "ignore", "ignore"],
      });
    } catch {
      continue;
    }
    const [n, ok] = revListCount(workspace, sha, head);
    if (!ok) {
      continue;
    }
    if (n < bestCount) {
      best = sha;
      bestCount = n;
    }
  }
  if (best === "") {
    return recorded;
  }
  return best;
}

/**
 * 统计两个提交之间的提交数量（`from..to`）。
 * 使用场景：由 `nearestPatchBaseline` 用于比较各上游候选基线到 `HEAD` 的距离。
 *
 * @param {string} workspace - Git 工作区目录路径。
 * @param {string} from - 起始提交 SHA。
 * @param {string} to - 结束提交 SHA。
 * @returns {[number, boolean]} `[提交数, 是否成功]` 元组。
 */
function revListCount(workspace, from, to) {
  from = from.trim();
  to = to.trim();
  if (from === "" || to === "") {
    return [0, false];
  }
  let out;
  try {
    out = execFileSync("git", ["-C", workspace, "rev-list", "--count", from + ".." + to], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return [0, false];
  }
  const trimmed = out.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return [0, false];
  }
  const n = Number.parseInt(trimmed, 10);
  return [n, !Number.isNaN(n)];
}

/**
 * 表示仓库变更清单中的单个文件摘要项。
 */
class PatchFileSummary {
  /**
   * 构造单个文件变更摘要对象，未提供字段按 Go 零值初始化。
   * 使用场景：解析 `git diff` 输出或构建测试样例时调用。
   *
   * @param {object} [init={}] - 可选初始字段（`Path`、`Status`、`Added`、`Deleted`、`Binary`、`RenameFrom`）。
   * @returns {void} 无返回值。
   */
  constructor(init = {}) {
    this.Path = init.Path ?? "";
    this.Status = init.Status ?? "";
    this.Added = init.Added ?? 0;
    this.Deleted = init.Deleted ?? 0;
    this.Binary = init.Binary ?? false;
    this.RenameFrom = init.RenameFrom ?? "";
  }
}

/**
 * 将文件变更摘要列表渲染为人类与模型易读的文本清单（最多展示前 400 个文件，超出部分折叠计数）。
 * 使用场景：由 `PatchInventory` 将解析后的差异列表格式化为最终产物文本。
 *
 * @param {PatchFileSummary[]} files - 按路径排序的文件变更摘要数组。
 * @returns {string} 渲染后的多行摘要文本。
 */
function RenderPatchInventory(files) {
  let added = 0;
  let deleted = 0;
  for (const f of files) {
    added += f.Added;
    deleted += f.Deleted;
  }
  let b = "";
  b += "repository-patch summary\n";
  b += "full unified diff is not stored; read the workspace with git status / git diff\n";
  b += `files ${files.length}  +${added}/-${deleted}\n`;
  if (files.length === 0) {
    return b.trim();
  }
  b += "\n";
  const maxFiles = 400;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (i === maxFiles) {
      b += `… and ${files.length - maxFiles} more files\n`;
      break;
    }
    let filePath = f.Path;
    if (f.RenameFrom !== "") {
      filePath = f.RenameFrom + " -> " + f.Path;
    }
    if (f.Binary) {
      b += `${f.Status}\t${filePath}\tbinary\n`;
      continue;
    }
    b += `${f.Status}\t${filePath}\t+${f.Added}/-${f.Deleted}\n`;
  }
  return b.trim();
}

/**
 * 合并 `git diff --name-status` 与 `git diff --numstat` 的输出，生成按路径字典序排列的文件变更摘要数组。
 * 使用场景：由 `PatchInventory` 调用，用于将两次 diff 输出聚合为结构化清单。
 *
 * @param {Buffer|string} nameStatus - `git diff --name-status` 的原始输出。
 * @param {Buffer|string} numstat - `git diff --numstat` 的原始输出。
 * @returns {PatchFileSummary[]} 按 `Path` 升序排列的文件摘要数组。
 */
function ParseNameStatusNumstat(nameStatus, numstat) {
  const files = {};
  const nameStatusText = Buffer.isBuffer(nameStatus) ? nameStatus.toString("utf8") : String(nameStatus ?? "");
  const numstatText = Buffer.isBuffer(numstat) ? numstat.toString("utf8") : String(numstat ?? "");
  for (const line of nameStatusText.split("\n")) {
    const [filePath, status, from, ok] = parseNameStatusLine(line);
    if (!ok) {
      continue;
    }
    const f = patchSummaryFor(files, filePath);
    if (f !== null) {
      f.Status = status;
      f.RenameFrom = from;
    }
  }
  for (const line of numstatText.split("\n")) {
    const [filePath, added, deleted, binary, ok] = parseNumstatLine(line);
    if (!ok) {
      continue;
    }
    const f = patchSummaryFor(files, filePath);
    if (f === null) {
      continue;
    }
    if (binary) {
      f.Binary = true;
      if (f.Status === "M") {
        f.Status = "B";
      }
      continue;
    }
    f.Added = added;
    f.Deleted = deleted;
  }
  const out = [];
  for (const key of Object.keys(files)) {
    out.push(new PatchFileSummary(files[key]));
  }
  out.sort((a, b) => (a.Path < b.Path ? -1 : a.Path > b.Path ? 1 : 0));
  return out;
}

/**
 * 获取或按需创建指定规范化路径对应的 `PatchFileSummary` 条目（默认状态为 `"M"`）；路径为空时返回 `null`。
 * 使用场景：由 `ParseNameStatusNumstat` 在合并两份 diff 输出时复用同一路径记录。
 *
 * @param {Record<string, PatchFileSummary>} files - 按路径索引的摘要映射对象。
 * @param {string} rawPath - Git 输出中的原始文件路径（可能包含引号转义）。
 * @returns {PatchFileSummary|null} 对应的摘要对象；若规范化后为空路径则返回 `null`。
 */
function patchSummaryFor(files, rawPath) {
  const normalizedPath = UnquoteLsFilesPath(rawPath).replace(/\\/g, "/");
  if (normalizedPath === "") {
    return null;
  }
  let f;
  if (!Object.prototype.hasOwnProperty.call(files, normalizedPath)) {
    f = new PatchFileSummary({ Path: normalizedPath, Status: "M" });
    files[normalizedPath] = f;
  } else {
    f = files[normalizedPath];
  }
  return f;
}

/**
 * 解析 `git diff --name-status` 的单行文本，提取原始路径、单字母状态及重命名/复制时的源路径。
 * 使用场景：由 `ParseNameStatusNumstat` 逐行解析状态列表时调用。
 *
 * @param {string} line - `--name-status` 的单行内容。
 * @returns {[string, string, string, boolean]} `[路径, 状态字母, 源路径, 是否解析成功]` 元组。
 */
function parseNameStatusLine(line) {
  line = line.replace(/\r+$/, "");
  if (line.trim() === "") {
    return ["", "", "", false];
  }
  const parts = line.split("\t");
  if (parts.length < 2 || parts[0] === "") {
    return ["", "", "", false];
  }
  const status = parts[0][0];
  let filePath = parts[parts.length - 1];
  let from = "";
  if ((status === "R" || status === "C") && parts.length >= 3) {
    from = UnquoteLsFilesPath(parts[1]).replace(/\\/g, "/");
    filePath = parts[2];
  }
  return [filePath, status, from, true];
}

/**
 * 解析 `git diff --numstat` 的单行文本；二进制文件两列为 `"-"`，无法解析的计数按 0 处理。
 * 使用场景：由 `ParseNameStatusNumstat` 逐行解析增删行数时调用。
 *
 * @param {string} line - `--numstat` 的单行内容。
 * @returns {[string, number, number, boolean, boolean]} `[路径, 新增行数, 删除行数, 是否二进制, 是否解析成功]` 元组。
 */
function parseNumstatLine(line) {
  const parts = line.replace(/\r+$/, "").split("\t");
  if (parts.length < 3) {
    return ["", 0, 0, false, false];
  }
  const filePath = parts[parts.length - 1];
  if (parts[0] === "-" || parts[1] === "-") {
    return [filePath, 0, 0, true, true];
  }
  const added = Number.parseInt(parts[0], 10) || 0;
  const deleted = Number.parseInt(parts[1], 10) || 0;
  return [filePath, added, deleted, false, true];
}

// patchWorkspaceLocks：对应 Go 的 sync.Map（规范化绝对路径 -> 锁占位）。
const patchWorkspaceLocks = new Map();

/**
 * 获取工作区补丁盘点的串行锁并返回释放函数。
 * 使用场景：由 `PatchInventory` 调用；单线程 JS 省略 Go 的 `sync.Mutex` 阻塞加锁，仅保留键登记与释放钩子。
 *
 * @param {string} workspace - Git 工作区目录路径。
 * @returns {function(): void} 释放锁的回调函数。
 */
function lockPatchWorkspace(workspace) {
  let key = path.normalize(workspace);
  try {
    key = path.resolve(key);
  } catch {}
  if (!patchWorkspaceLocks.has(key)) {
    patchWorkspaceLocks.set(key, {});
  }
  return () => {};
}

/**
 * 判断字符串是否为合法的 Git 提交对象 ID（40 位 SHA-1 或 64 位 SHA-256 小写十六进制字符串）。
 * 使用场景：由 `resolveCommitSHA` 校验 `git cat-file` 的输出结果。
 *
 * @param {string} s - 待校验字符串。
 * @returns {boolean} 是合法 Git 对象 ID 时返回 `true`，否则返回 `false`。
 */
function isObjectID(s) {
  if (s.length !== 40 && s.length !== 64) {
    return false;
  }
  for (const c of s) {
    if (!"0123456789abcdef".includes(c)) {
      return false;
    }
  }
  return true;
}

module.exports = {
  MaxPatchBytes,
  BaselinePath,
  RecordBaseline,
  PatchInventory,
  PatchFileSummary,
  RenderPatchInventory,
  ParseNameStatusNumstat,
};
