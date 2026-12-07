// exclude.js —— 对应 Go 文件：internal/gitwork/exclude.go
//
// 文件作用与职责边界：
// 定义工作区变更集与补丁采集时必须排除的文件规则：涵盖 SOP 交付物与控制目录、
// 多语言依赖与编译产物、测试报告/覆盖率缓存、敏感凭据文件，以及对应 Git `:(exclude)` pathspec
// 与未跟踪源码文件的意图暂存（`StageUntracked`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `map[string]bool` 集合统一译为普通对象 `{}`；
// - Go 的 `strconv.Unquote` 用于反转义 `git ls-files` 八进制 C 风格引号路径，JS 中按八进制 UTF-8 字节序列解码实现。

"use strict";

const { spawnSync } = require("node:child_process");
const path = require("node:path");

const PatchExcludeBasenames = {
  "mcporter.json": true,
  "e2e-cases.md": true,
  "e2e-report.md": true,
  "test-report.md": true,
  "fix-plan.md": true,
  "fix-report.md": true,
  "review-report.md": true,
  "mr-body.md": true,
  "checkers-report.md": true,
  "comments-report.md": true,
  "closeout.md": true,
  "change-report.md": true,
  "tech-design.md": true,
  "knowledge.md": true,
  "deploy-report.md": true,
  "delivery-closeout.md": true,
  "plan.json": true,
  "human-context.md": true,
  "decision.md": true,
};

const ExcludePathspecs = [
  ":(exclude)config/mcporter.json",
  ":(exclude)**/mcporter.json",
  ":(exclude).agentflow/**",
  // Go & PHP & Rust & Ruby
  ":(exclude)vendor/**",
  ":(exclude)**/vendor/**",
  ":(exclude)pkg/mod/**",
  ":(exclude)**/pkg/mod/**",
  // Node & Frontend
  ":(exclude)node_modules/**",
  ":(exclude)**/node_modules/**",
  ":(exclude)node-modules/**",
  ":(exclude)**/node-modules/**",
  ":(exclude).pnpm-store/**",
  ":(exclude)**/.pnpm-store/**",
  ":(exclude).yarn/**",
  ":(exclude)**/.yarn/**",
  ":(exclude)bower_components/**",
  ":(exclude)**/bower_components/**",
  ":(exclude).turbo/**",
  ":(exclude)**/.turbo/**",
  ":(exclude).next/**",
  ":(exclude)**/.next/**",
  ":(exclude).nuxt/**",
  ":(exclude)**/.nuxt/**",
  ":(exclude).output/**",
  ":(exclude)**/.output/**",
  ":(exclude).parcel-cache/**",
  ":(exclude)**/.parcel-cache/**",
  ":(exclude).svelte-kit/**",
  ":(exclude)**/.svelte-kit/**",
  // Python
  ":(exclude)venv/**",
  ":(exclude)**/venv/**",
  ":(exclude).venv/**",
  ":(exclude)**/.venv/**",
  ":(exclude)env/**",
  ":(exclude)**/env/**",
  ":(exclude)site-packages/**",
  ":(exclude)**/site-packages/**",
  ":(exclude)dist-packages/**",
  ":(exclude)**/dist-packages/**",
  ":(exclude)__pycache__/**",
  ":(exclude)**/__pycache__/**",
  ":(exclude).pytest_cache/**",
  ":(exclude)**/.pytest_cache/**",
  ":(exclude).mypy_cache/**",
  ":(exclude)**/.mypy_cache/**",
  ":(exclude).ruff_cache/**",
  ":(exclude)**/.ruff_cache/**",
  ":(exclude).tox/**",
  ":(exclude)**/.tox/**",
  ":(exclude)*.egg-info/**",
  ":(exclude)**/*.egg-info/**",
  ":(exclude).eggs/**",
  ":(exclude)**/.eggs/**",
  // Java & JVM
  ":(exclude).gradle/**",
  ":(exclude)**/.gradle/**",
  ":(exclude).m2/**",
  ":(exclude)**/.m2/**",
  // Rust & Java
  ":(exclude)target/**",
  ":(exclude)**/target/**",
  // C / C++
  ":(exclude)vcpkg_installed/**",
  ":(exclude)**/vcpkg_installed/**",
  ":(exclude).conan/**",
  ":(exclude)**/.conan/**",
  ":(exclude)CMakeFiles/**",
  ":(exclude)**/CMakeFiles/**",
  ":(exclude)cmake-build-*/**",
  ":(exclude)**/cmake-build-*/**",
  ":(exclude).deps/**",
  ":(exclude)**/.deps/**",
  ":(exclude).libs/**",
  ":(exclude)**/.libs/**",
  // Swift / iOS / macOS
  ":(exclude)Pods/**",
  ":(exclude)**/Pods/**",
  ":(exclude)Carthage/**",
  ":(exclude)**/Carthage/**",
  ":(exclude)DerivedData/**",
  ":(exclude)**/DerivedData/**",
  ":(exclude).build/**",
  ":(exclude)**/.build/**",
  ":(exclude).swiftpm/**",
  ":(exclude)**/.swiftpm/**",
  ":(exclude)*.framework/**",
  ":(exclude)**/*.framework/**",
  ":(exclude)*.xcframework/**",
  ":(exclude)**/*.xcframework/**",
  ":(exclude)*.dSYM/**",
  ":(exclude)**/*.dSYM/**",
  // Android
  ":(exclude).cxx/**",
  ":(exclude)**/.cxx/**",
  // .NET / C#
  ":(exclude)obj/**",
  ":(exclude)**/obj/**",
  ":(exclude).nuget/**",
  ":(exclude)**/.nuget/**",
  // Ruby
  ":(exclude).bundle/**",
  ":(exclude)**/.bundle/**",
  // Elixir / Erlang
  ":(exclude)deps/**",
  ":(exclude)**/deps/**",
  ":(exclude)_build/**",
  ":(exclude)**/_build/**",
  ":(exclude).rebar3/**",
  ":(exclude)**/.rebar3/**",
  // Dart / Flutter
  ":(exclude).dart_tool/**",
  ":(exclude)**/.dart_tool/**",
  // Terraform / IaC
  ":(exclude).terraform/**",
  ":(exclude)**/.terraform/**",
  ":(exclude).terragrunt-cache/**",
  ":(exclude)**/.terragrunt-cache/**",
  // Binaries / compiled artifacts
  ":(exclude)*.o",
  ":(exclude)**/*.o",
  ":(exclude)*.obj",
  ":(exclude)**/*.obj",
  ":(exclude)*.a",
  ":(exclude)**/*.a",
  ":(exclude)*.lib",
  ":(exclude)**/*.lib",
  ":(exclude)*.so",
  ":(exclude)**/*.so",
  ":(exclude)*.dylib",
  ":(exclude)**/*.dylib",
  ":(exclude)*.dll",
  ":(exclude)**/*.dll",
  ":(exclude)*.exe",
  ":(exclude)**/*.exe",
  ":(exclude)*.out",
  ":(exclude)**/*.out",
  ":(exclude)*.pdb",
  ":(exclude)**/*.pdb",
  ":(exclude)*.pch",
  ":(exclude)**/*.pch",
  ":(exclude)*.gch",
  ":(exclude)**/*.gch",
  ":(exclude)*.class",
  ":(exclude)**/*.class",
  ":(exclude)*.jar",
  ":(exclude)**/*.jar",
  ":(exclude)*.war",
  ":(exclude)**/*.war",
  ":(exclude)*.ear",
  ":(exclude)**/*.ear",
  ":(exclude)*.aar",
  ":(exclude)**/*.aar",
  ":(exclude)*.apk",
  ":(exclude)**/*.apk",
  ":(exclude)*.aab",
  ":(exclude)**/*.aab",
  ":(exclude)*.dex",
  ":(exclude)**/*.dex",
  ":(exclude)*.pyc",
  ":(exclude)**/*.pyc",
  ":(exclude)*.pyo",
  ":(exclude)**/*.pyo",
  ":(exclude)*.pyd",
  ":(exclude)**/*.pyd",
  ":(exclude)*.rlib",
  ":(exclude)**/*.rlib",
  ":(exclude)*.rmeta",
  ":(exclude)**/*.rmeta",
  ":(exclude)*.beam",
  ":(exclude)**/*.beam",
  ":(exclude)*.nupkg",
  ":(exclude)**/*.nupkg",
  ":(exclude)*.gem",
  ":(exclude)**/*.gem",
  // Test artifacts, test reports & coverage data
  // PHPUnit & tooling caches
  ":(exclude).phpunit.result.cache",
  ":(exclude)**/.phpunit.result.cache",
  ":(exclude)*.phpunit.result.cache",
  ":(exclude)**/*.phpunit.result.cache",
  ":(exclude).phpunit.cache/**",
  ":(exclude)**/.phpunit.cache/**",
  ":(exclude).pest.cache/**",
  ":(exclude)**/.pest.cache/**",
  ":(exclude).php-cs-fixer.cache",
  ":(exclude)**/.php-cs-fixer.cache",
  ":(exclude).php_cs.cache",
  ":(exclude)**/.php_cs.cache",
  // Test reports & results
  ":(exclude)coverage_clover.xml",
  ":(exclude)**/coverage_clover.xml",
  ":(exclude)clover.xml",
  ":(exclude)**/clover.xml",
  ":(exclude)cobertura.xml",
  ":(exclude)**/cobertura.xml",
  ":(exclude)jacoco.xml",
  ":(exclude)**/jacoco.xml",
  ":(exclude)jacoco.exec",
  ":(exclude)**/jacoco.exec",
  ":(exclude)junit_unit_test.xml",
  ":(exclude)**/junit_unit_test.xml",
  ":(exclude)junit.xml",
  ":(exclude)**/junit.xml",
  ":(exclude)junit-report.xml",
  ":(exclude)**/junit-report.xml",
  ":(exclude)*junit*.xml",
  ":(exclude)**/*junit*.xml",
  ":(exclude)*clover*.xml",
  ":(exclude)**/*clover*.xml",
  ":(exclude)test-results.xml",
  ":(exclude)**/test-results.xml",
  ":(exclude)test-report.xml",
  ":(exclude)**/test-report.xml",
  ":(exclude)test-results/**",
  ":(exclude)**/test-results/**",
  ":(exclude)tests/_output/**",
  ":(exclude)**/tests/_output/**",
  // Coverage reports & profiles
  ":(exclude)coverage.xml",
  ":(exclude)**/coverage.xml",
  ":(exclude)coverage.json",
  ":(exclude)**/coverage.json",
  ":(exclude)coverage.lcov",
  ":(exclude)**/coverage.lcov",
  ":(exclude)coverage.out",
  ":(exclude)**/coverage.out",
  ":(exclude)coverage.txt",
  ":(exclude)**/coverage.txt",
  ":(exclude)profile.out",
  ":(exclude)**/profile.out",
  ":(exclude)lcov.info",
  ":(exclude)**/lcov.info",
  ":(exclude)lcov.dat",
  ":(exclude)**/lcov.dat",
  ":(exclude).coverage",
  ":(exclude)**/.coverage",
  ":(exclude).coverage.*",
  ":(exclude)**/.coverage.*",
  ":(exclude)coverage/**",
  ":(exclude)**/coverage/**",
  ":(exclude)coverage-report/**",
  ":(exclude)**/coverage-report/**",
  ":(exclude)coverage-reports/**",
  ":(exclude)**/coverage-reports/**",
  ":(exclude)coverage-xml/**",
  ":(exclude)**/coverage-xml/**",
  ":(exclude)coverage-html/**",
  ":(exclude)**/coverage-html/**",
  ":(exclude)htmlcov/**",
  ":(exclude)**/htmlcov/**",
  ":(exclude).nyc_output/**",
  ":(exclude)**/.nyc_output/**",
  // Compiler coverage counters (gcov/lcov)
  ":(exclude)*.gcda",
  ":(exclude)**/*.gcda",
  ":(exclude)*.gcno",
  ":(exclude)**/*.gcno",
  ":(exclude)*.gcov",
  ":(exclude)**/*.gcov",
];

const dependencyDirNames = {
  vendor: true,
  node_modules: true,
  "node-modules": true,
  ".pnpm-store": true,
  ".yarn": true,
  bower_components: true,
  ".turbo": true,
  ".next": true,
  ".nuxt": true,
  ".output": true,
  ".parcel-cache": true,
  ".svelte-kit": true,
  venv: true,
  ".venv": true,
  env: true,
  "site-packages": true,
  "dist-packages": true,
  __pycache__: true,
  ".pytest_cache": true,
  ".mypy_cache": true,
  ".ruff_cache": true,
  ".tox": true,
  ".eggs": true,
  ".gradle": true,
  ".m2": true,
  target: true,
  vcpkg_installed: true,
  ".conan": true,
  CMakeFiles: true,
  ".deps": true,
  ".libs": true,
  Pods: true,
  Carthage: true,
  DerivedData: true,
  ".build": true,
  ".swiftpm": true,
  ".cxx": true,
  obj: true,
  ".nuget": true,
  ".bundle": true,
  deps: true,
  _build: true,
  ".rebar3": true,
  ".dart_tool": true,
  ".terraform": true,
  ".terragrunt-cache": true,
};

const dependencyOrBinaryExtensions = {
  ".o": true,
  ".obj": true,
  ".a": true,
  ".lib": true,
  ".so": true,
  ".dylib": true,
  ".dll": true,
  ".exe": true,
  ".out": true,
  ".pdb": true,
  ".idb": true,
  ".pch": true,
  ".gch": true,
  ".rlib": true,
  ".rmeta": true,
  ".class": true,
  ".jar": true,
  ".war": true,
  ".ear": true,
  ".nar": true,
  ".aar": true,
  ".apk": true,
  ".aab": true,
  ".dex": true,
  ".pyc": true,
  ".pyo": true,
  ".pyd": true,
  ".beam": true,
  ".nupkg": true,
  ".snupkg": true,
  ".gem": true,
};

/**
 * 判断工作区相对路径是否属于依赖目录或编译二进制产物路径。
 * 使用场景：`Excluded` 与补丁过滤判断路径是否应从仓库变更集中剔除。
 *
 * @param {string} rel 工作区相对路径。
 * @returns {boolean} 是否为依赖或编译产物路径。
 */
function IsDependencyPath(rel) {
  rel = UnquoteLsFilesPath(rel).replace(/\\/g, "/").replace(/^\.\//, "");
  const ext = path.extname(rel).toLowerCase();
  if (dependencyOrBinaryExtensions[ext]) {
    return true;
  }
  for (const part of rel.split("/")) {
    if (
      dependencyDirNames[part] ||
      part.startsWith("cmake-build-") ||
      part.endsWith(".egg-info") ||
      part.endsWith(".framework") ||
      part.endsWith(".xcframework") ||
      part.endsWith(".dSYM")
    ) {
      return true;
    }
  }
  if (rel.includes("/pkg/mod/") || rel.startsWith("pkg/mod/")) {
    return true;
  }
  return false;
}

/**
 * 判断相对路径是否属于 SOP 交付物文档或 AgentFlow/CodeBuddy 控制目录文件。
 * 使用场景：`Excluded` 判断是否应排除出仓库提交与补丁。
 *
 * @param {string} rel 工作区相对路径。
 * @returns {boolean} 是否为 SOP 交付物或控制文件。
 */
function IsSOPDeliverableOrControlFile(rel) {
  rel = UnquoteLsFilesPath(rel).replace(/\\/g, "/");
  if (rel === ".agentflow" || rel.startsWith(".agentflow/")) {
    return true;
  }
  if (rel === ".codebuddy" || rel.startsWith(".codebuddy/")) {
    return true;
  }
  return Boolean(PatchExcludeBasenames[path.posix.basename(rel)]);
}

const testArtifactBasenames = {
  "coverage_clover.xml": true,
  "clover.xml": true,
  "cobertura.xml": true,
  "jacoco.xml": true,
  "jacoco.exec": true,
  "junit_unit_test.xml": true,
  "junit.xml": true,
  "junit-report.xml": true,
  "test-results.xml": true,
  "test-report.xml": true,
  "coverage.xml": true,
  "coverage.json": true,
  "coverage.lcov": true,
  "coverage.out": true,
  "coverage.txt": true,
  "profile.out": true,
  "lcov.info": true,
  "lcov.dat": true,
  ".coverage": true,
  ".phpunit.result.cache": true,
  ".php-cs-fixer.cache": true,
  ".php_cs.cache": true,
};

const testArtifactDirNames = {
  ".phpunit.cache": true,
  ".pest.cache": true,
  coverage: true,
  "coverage-report": true,
  "coverage-reports": true,
  "coverage-xml": true,
  "coverage-html": true,
  htmlcov: true,
  ".nyc_output": true,
  "test-results": true,
};

const testArtifactExtensions = {
  ".gcda": true,
  ".gcno": true,
  ".gcov": true,
};

const protectedSourceExtensions = {
  ".go": true,
  ".php": true,
  ".py": true,
  ".js": true,
  ".ts": true,
  ".jsx": true,
  ".tsx": true,
  ".java": true,
  ".rs": true,
  ".c": true,
  ".cc": true,
  ".cpp": true,
  ".cxx": true,
  ".h": true,
  ".hpp": true,
  ".cs": true,
  ".rb": true,
  ".swift": true,
  ".kt": true,
  ".dart": true,
};

/**
 * 判断相对路径是否属于测试报告、覆盖率数据或测试工具缓存（同时显式保护常见源码后缀与 `phpunit.xml` 配置）。
 * 使用场景：`Excluded` 过滤不应提交进仓库的测试产物。
 *
 * @param {string} rel 工作区相对路径。
 * @returns {boolean} 是否为测试产物或缓存路径。
 */
function IsTestArtifactOrCachePath(rel) {
  rel = UnquoteLsFilesPath(rel).replace(/\\/g, "/").replace(/^\.\//, "");
  const base = path.posix.basename(rel);
  const lowerBase = base.toLowerCase();
  const ext = path.extname(rel).toLowerCase();

  // 1. 显式保护测试配置文件不被误排除
  if (lowerBase === "phpunit.xml" || lowerBase === "phpunit.xml.dist") {
    return false;
  }

  // 2. 显式保护源码文件
  if (protectedSourceExtensions[ext]) {
    return false;
  }

  // 3. 精确匹配已知测试产物与覆盖率文件名
  if (testArtifactBasenames[base] || testArtifactBasenames[lowerBase]) {
    return true;
  }

  // 4. 测试产物扩展名（如 gcov/lcov 计数器）
  if (testArtifactExtensions[ext]) {
    return true;
  }

  // 5. 文件名模式匹配
  if (lowerBase.endsWith(".phpunit.result.cache") || lowerBase.endsWith(".phpunit.cache")) {
    return true;
  }
  if (lowerBase.startsWith(".coverage.")) {
    return true;
  }
  if (lowerBase.endsWith(".xml")) {
    if (
      lowerBase.includes("junit") ||
      lowerBase.includes("clover") ||
      lowerBase.startsWith("coverage") ||
      lowerBase.endsWith("_coverage.xml") ||
      lowerBase.endsWith("-coverage.xml")
    ) {
      return true;
    }
  }

  // 6. 检查目录段
  const parts = rel.split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (testArtifactDirNames[part]) {
      return true;
    }
    if (part === "_output" && i > 0 && parts[i - 1] === "tests") {
      return true;
    }
  }
  return false;
}

/**
 * 综合判断工作区相对路径是否应被排除在提交和变更清单之外（SOP 控制文件、依赖、测试产物、敏感凭据）。
 * 使用场景：`StageUntracked`、补丁过滤与变更盘点统一入口。
 *
 * @param {string} rel 工作区相对路径。
 * @returns {boolean} 是否应排除该路径。
 */
function Excluded(rel) {
  return (
    IsSOPDeliverableOrControlFile(rel) ||
    IsDependencyPath(rel) ||
    IsTestArtifactOrCachePath(rel) ||
    IsCredentialFile(rel)
  );
}

/**
 * 判断相对路径是否属于常见存放密钥/令牌的凭据文件（如 `.env`、`.npmrc`、`.git-credentials` 等），
 * 排除 `.example` / `.sample` / `.template` 示例文件。
 * 使用场景：防止 Agent 写入的凭据文件被自动暂存并推送到工作分支。
 *
 * @param {string} rel 工作区相对路径。
 * @returns {boolean} 是否为凭据文件。
 */
function IsCredentialFile(rel) {
  const base = path.posix.basename((rel ?? "").replace(/\\/g, "/"));
  switch (base) {
    case ".env":
    case ".npmrc":
    case ".pypirc":
    case ".netrc":
    case ".git-credentials":
    case ".dockercfg":
      return true;
    default:
      break;
  }
  return (
    base.startsWith(".env.") &&
    !base.endsWith(".example") &&
    !base.endsWith(".sample") &&
    !base.endsWith(".template")
  );
}

/**
 * 反转义不带 `-z` 的 `git ls-files` 输出的 C 风格双引号路径（含八进制 UTF-8 字节转义）。
 * 使用场景：路径过滤前还原真实 UTF-8 文件路径。
 *
 * @param {string} rel 原始路径字符串。
 * @returns {string} 还原后的 UTF-8 路径字符串。
 */
function UnquoteLsFilesPath(rel) {
  rel = (rel ?? "").trim();
  if (rel.length >= 2 && rel[0] === '"' && rel[rel.length - 1] === '"') {
    const inner = rel.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === "\\" && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (next >= "0" && next <= "7" && i + 3 < inner.length) {
          const oct = inner.slice(i + 1, i + 4);
          if (/^[0-7]{3}$/.test(oct)) {
            bytes.push(Number.parseInt(oct, 8));
            i += 3;
            continue;
          }
        }
        const escapes = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34 };
        if (Object.prototype.hasOwnProperty.call(escapes, next)) {
          bytes.push(escapes[next]);
          i += 1;
          continue;
        }
        return rel;
      }
      const chunk = Buffer.from(inner[i], "utf8");
      for (const b of chunk) {
        bytes.push(b);
      }
    }
    return Buffer.from(bytes).toString("utf8");
  }
  return rel;
}

/**
 * 使用 `git add -N` 对未被 `Excluded` 排除的未跟踪源码文件执行意图暂存，使其出现在后续 `git diff` 与 `git add -u` 中。
 * 使用场景：`StageChanges` 与补丁采集前纳入新增源码文件。
 *
 * @param {string} workspace 工作区目录路径。
 * @returns {void} 无返回值。
 */
function StageUntracked(workspace) {
  const listRes = spawnSync("git", ["-C", workspace, "ls-files", "-z", "--others", "--exclude-standard"]);
  const out = Buffer.concat([listRes.stdout ?? Buffer.alloc(0), listRes.stderr ?? Buffer.alloc(0)]);
  if (listRes.error || listRes.status !== 0) {
    const err = listRes.error ?? new Error(`exit status ${listRes.status}`);
    throw new Error(`list untracked files: ${err.message}: ${out.toString("utf8").trim()}`, { cause: err });
  }
  const files = [];
  for (const rawRel of out.toString("utf8").split("\x00")) {
    const rel = UnquoteLsFilesPath(rawRel).replace(/\\/g, "/");
    if (rel === "" || Excluded(rel)) {
      continue;
    }
    files.push(rel);
  }
  if (files.length === 0) {
    return;
  }
  const payload = files.join("\x00") + "\x00";
  const addRes = spawnSync("git", ["-C", workspace, "add", "-N", "--pathspec-from-file=-", "--pathspec-file-nul"], {
    input: payload,
  });
  if (addRes.error || addRes.status !== 0) {
    const addOut = Buffer.concat([addRes.stdout ?? Buffer.alloc(0), addRes.stderr ?? Buffer.alloc(0)]);
    const err = addRes.error ?? new Error(`exit status ${addRes.status}`);
    throw new Error(`intent-add untracked files: ${err.message}: ${addOut.toString("utf8").trim()}`, { cause: err });
  }
}

module.exports = {
  PatchExcludeBasenames,
  ExcludePathspecs,
  IsDependencyPath,
  IsSOPDeliverableOrControlFile,
  IsTestArtifactOrCachePath,
  Excluded,
  IsCredentialFile,
  UnquoteLsFilesPath,
  StageUntracked,
};
