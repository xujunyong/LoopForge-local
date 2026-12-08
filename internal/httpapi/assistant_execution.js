"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_execution.go
 * 职责边界：解析与校验助手会话的执行目标（云端池或个人执行机器）、判断执行机器本机登录态，
 * 并提供会话运行模式（标准/工作区）切换 HTTP 处理器。
 */

const { AssistantExecutionTarget, AssistantModeWorkspace } = require("../domain/assistant.js");
const { ExecutionModeCloud, ExecutionModeRunner } = require("../domain/observability.js");
const {
  Runner,
  RunnerVersionConversationCLI,
  RuntimeAuthLocal,
  SupportsRunnerLogin,
} = require("../domain/runner.js");
const { RunnerWorkspaceRequest } = require("../domain/runner_workspace.js");
const { ConversationSandboxDriver } = require("../domain/assets.js");

/**
 * 解析草稿会话的执行目标：若云端目标由平台分配，在首轮启动时清除旧 runnerID 以便重新按池分配。
 * @param {object} old 已保存的会话对象（domain.AssistantSession）。
 * @param {AssistantExecutionTarget|null} requested 客户端请求的执行目标。
 * @returns {AssistantExecutionTarget|null} 规范化后的执行目标。
 */
function draftExecutionTarget(old, requested) {
  if (!requested) {
    requested = old.ExecutionTarget;
  }
  const oldExec = old && typeof old.Execution === "function" ? old.Execution() : null;
  if (
    requested &&
    old &&
    old.ID !== "" &&
    oldExec &&
    requested.Pool === oldExec.Pool &&
    requested.RunnerID === oldExec.RunnerID &&
    requested.Pool === ExecutionModeCloud
  ) {
    return new AssistantExecutionTarget({ Pool: ExecutionModeCloud });
  }
  return requested;
}

/**
 * 为新建或首轮启动的会话解析并校验执行目标（云端由平台分配，个人机器需校验归属与版本）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {number} userID 当前用户 ID。
 * @param {string} projectID 关联项目 ID。
 * @param {AssistantExecutionTarget|null} requested 请求的执行目标。
 * @returns {AssistantExecutionTarget} 校验并分配后的执行目标；校验失败时抛出错误。
 */
function newExecutionTarget(userID, projectID, requested) {
  const target = requested
    ? new AssistantExecutionTarget({ ...requested })
    : new AssistantExecutionTarget({ Pool: ExecutionModeCloud });
  switch (target.Pool) {
    case ExecutionModeCloud:
      if (target.RunnerID !== "") {
        throw new Error("云端机器由平台分配");
      }
      if (this.engine) {
        target.RunnerID = this.engine.ConversationCloudRunner(projectID);
      }
      break;
    case ExecutionModeRunner: {
      const [runner, ok] = this.repo.Runner(target.RunnerID);
      if (!ok || runner.OwnerUserID !== userID) {
        throw new Error("无权使用此执行机器");
      }
      if (!runner.SupportsConversationCLI()) {
        throw new Error(`执行机器需升级至 ${RunnerVersionConversationCLI} 才能执行对话`);
      }
      break;
    }
    default:
      throw new Error("无效的执行机器");
  }
  return target;
}

/**
 * 判断当前会话是否使用归属者个人执行机器上的本机 CLI 登录态。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {number} userID 当前用户 ID。
 * @param {AssistantExecutionTarget|null} target 会话执行目标。
 * @param {string} engine CLI 引擎标识。
 * @returns {boolean} 是否启用执行机器本机登录。
 */
function assistantUsesRunnerLogin(userID, target, engine) {
  return this.assistantLoginRunner(userID, target, engine).ID !== "";
}

/**
 * 返回可用于本机 CLI 登录的个人执行机器；若不满足条件则返回空 Runner 对象。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {number} userID 当前用户 ID。
 * @param {AssistantExecutionTarget|null} target 会话执行目标。
 * @param {string} engine CLI 引擎标识。
 * @returns {Runner} 满足条件的 Runner 对象或零值 Runner。
 */
function assistantLoginRunner(userID, target, engine) {
  if (!target || target.Pool !== ExecutionModeRunner) {
    return new Runner();
  }
  const [runner, ok] = this.repo.Runner(target.RunnerID);
  if (ok && runner.OwnerUserID === userID && runnerUsesLocalLogin(runner, engine)) {
    return runner;
  }
  return new Runner();
}

/**
 * 判断指定执行机器对某引擎是否配置了本机登录认证模式。
 * @param {Runner} runner 执行机器对象。
 * @param {string} engine CLI 引擎标识。
 * @returns {boolean} 是否启用本机登录。
 */
function runnerUsesLocalLogin(runner, engine) {
  return assistantSupportsRunnerLogin(engine) && runner.RuntimeAuthMode(engine) === RuntimeAuthLocal;
}

/**
 * 判断指定引擎是否支持执行机器本机登录模式。
 * @param {string} engine CLI 引擎标识。
 * @returns {boolean} 是否支持。
 */
function assistantSupportsRunnerLogin(engine) {
  return SupportsRunnerLogin(engine);
}

/**
 * 切换会话运行模式（如进入工作区模式前校验运行中状态、执行机器一致性、权限与沙箱驱动）。
 * 跨文件方法，供 assistantHandlers 原型挂载。
 * @param {object} c Gin 请求上下文。
 * @returns {void} 无返回值。
 */
function sessionMode(c) {
  const { decode } = require("./server.js"); // 尚未转写的同包文件，保留未来路径
  const { conversationMayBind, sopStopped } = require("./assistant_workspace.js"); // 尚未转写的同包文件，保留未来路径
  const [user, ok] = this.requestUser(c.Request, true);
  if (!ok) {
    c.JSON(401, { error: "请先登录" });
    return;
  }
  let owner;
  try {
    [owner] = this.conversationScope(c, c.Param("id"), "", "", user.ID);
  } catch (err) {
    c.JSON(403, { error: err.message });
    return;
  }
  let [saved, exists] = this.repo.AssistantSession(owner, c.Param("id"));
  if (!exists) {
    c.JSON(404, { error: "会话不存在" });
    return;
  }
  const [g, hasGen] = this.readGeneration(owner, saved.ID);
  if (hasGen && g.Status === "running") {
    c.JSON(409, { error: "请先停止当前生成再切换模式" });
    return;
  }
  const body = { mode: "" };
  if (!decode(c, body)) {
    return;
  }
  if (body.mode === AssistantModeWorkspace) {
    let runID = saved.WorkspaceRunID;
    if (saved.RunID !== "") {
      runID = saved.RunID;
    }
    const [run, runExists] = this.repo.RunState(runID);
    if (!runExists || run.ExecutionContext.ExecutionRunnerID !== saved.Execution().RunnerID) {
      c.JSON(409, { error: "工作区与会话不在同一执行机器" });
      return;
    }
    if (run.IsPersonalWorkspace() && (user.ID !== saved.UserID || !conversationMayBind(saved, run, saved.ProjectID))) {
      c.JSON(403, { error: "无权访问个人工作区" });
      return;
    }
    if (!run.IsWorkspace() && !sopStopped(run)) {
      c.JSON(409, { error: "请先暂停或接管 SOP，再进入工作区模式" });
      return;
    }
    if (!this.engine) {
      c.JSON(409, { error: "工作区引擎不可用" });
      return;
    }
    let request = null;
    let trustedErr = null;
    try {
      request = this.engine.TrustedWorkspaceRequest(runID, new RunnerWorkspaceRequest());
    } catch (err) {
      trustedErr = err;
    }
    if (trustedErr !== null || !request || !request.Sandbox || !ConversationSandboxDriver(request.Sandbox.Profile.Driver)) {
      c.JSON(409, { error: "对话工作区只支持 Docker 或 native 沙箱" });
      return;
    }
  }
  try {
    this.repo.SetAssistantRuntimeMode(owner, saved.ID, saved.ProjectID, body.mode);
  } catch (err) {
    c.JSON(409, { error: err.message });
    return;
  }
  [saved] = this.repo.AssistantSession(owner, saved.ID);
  c.JSON(200, saved);
}

/**
 * 将本文件的执行目标与模式切换方法挂载到 assistantHandlers 原型上。
 * @param {Function} HandlersClass assistantHandlers 构造函数。
 * @returns {void} 无返回值。
 */
function attachAssistantExecutionMethods(HandlersClass) {
  HandlersClass.prototype.newExecutionTarget = newExecutionTarget;
  HandlersClass.prototype.assistantUsesRunnerLogin = assistantUsesRunnerLogin;
  HandlersClass.prototype.assistantLoginRunner = assistantLoginRunner;
  HandlersClass.prototype.sessionMode = sessionMode;
}

module.exports = {
  draftExecutionTarget,
  runnerUsesLocalLogin,
  assistantSupportsRunnerLogin,
  attachAssistantExecutionMethods,
};
