"use strict";

/**
 * 对应 Go 源文件：internal/httpapi/assistant_workspace_build.go
 * 职责边界：为工作区 Docker 镜像构建注册进度观察器，将构建步骤与完成状态实时推送到助手事件流。
 */

const { DockerBuildProgressObserver, WithDockerBuildProgress } = require("../runtime/sandbox_docker_progress.js");
const { assistantStreamEvent } = require("./assistant_stream.js");

/** 工作区 Docker 镜像构建在事件流中的工具名称。 */
const assistantDockerBuildTool = "workspace_docker_build";

/**
 * 为上下文注入工作区 Docker 镜像构建进度回调；若会话无通知回调或上下文已有观察器则原样返回。
 * @param {object} ctx - 上下文对象。
 * @param {object} session - 当前工具会话（AgentToolSession）。
 * @returns {object} 注入了构建进度观察器的上下文对象。
 */
function withAssistantDockerBuildProgress(ctx, session) {
  if (session.Notify == null || DockerBuildProgressObserver(ctx) != null) {
    return ctx;
  }
  return WithDockerBuildProgress(ctx, (update) => {
    if ((ctx && typeof ctx.Err === "function" && ctx.Err() != null) || !update || update.ID === "") {
      return;
    }
    const id = "docker-build-" + update.ID;
    const at = new Date();
    if (update.Done) {
      session.Notify("thought", new assistantStreamEvent({ Kind: "toolDone", ID: id, At: at, Failed: update.Failed }));
      return;
    }
    session.Notify("thought", new assistantStreamEvent({ Kind: "tool", Tool: assistantDockerBuildTool, ID: id, At: at, Detail: update.Step }));
  });
}

module.exports = {
  assistantDockerBuildTool,
  withAssistantDockerBuildProgress,
};
