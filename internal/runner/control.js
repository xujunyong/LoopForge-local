// control.js —— 对应 Go 文件：internal/runner/control.go
//
// 文件作用与职责边界：
// 负责维护 Runner 与控制面之间的长连接出站控制 WebSocket 通道，处理自动重连退避、心跳读超时续期、
// 服务端下发的任务控制信号（`task.control`）、工作区操作请求与取消（`workspace.request` / `workspace.cancel`）
// 以及对话 Agent 工具调用的双向转发与响应投递（`agent_tool.request` / `agent_tool.response`）。
//
// Go 与 JS 语法差异说明：
// - Go 的 `goroutine` / `select` / `chan` 在此文件涉及真实并发控制循环与请求并发派发，译为 `async`/`Promise` 与并发槽位计数；
// - Go 的 `sync.Mutex` / `sync.RWMutex` 锁在单线程 JS 中直接略去；
// - Go 的 `context.Context` / `context.WithCancel` 译为 `AbortSignal` / `AbortController`；
// - Go 的 `time.Duration` 译为毫秒数；`defer` 译为 `try ... finally`；
// - Go 的 `(d *Daemon)` 方法通过 `Daemon.prototype` 挂载，避免循环依赖使用函数内或顶层 `require("./daemon.js")`。

"use strict";

const {
  IsCancelableRunnerWorkspaceOperation,
  RunnerToolRequest,
  RunnerWorkspaceOperationMaintenance,
  RunnerWorkspaceResponse,
} = require("../domain/runner_workspace.js");
const { WithDockerBuildProgress } = require("../runtime/docker_build_progress.js");
const websocket = require("github.com/gorilla/websocket"); // 对应 Go 第三方包 github.com/gorilla/websocket
const { ErrUnauthorized } = require("./client.js");
const { Daemon } = require("./daemon.js");

const controlReconnectMin = 1000;
const controlReconnectMax = 30 * 1000;

// controlReadTimeout 略长于两个服务端 Ping 周期（30s），防止半开连接导致 ReadJSON 永久阻塞。
let controlReadTimeout = 75 * 1000;

let controlWriteTimeout = 10 * 1000;

/**
 * 控制通道 WebSocket 帧消息结构（对应 Go `controlMessage` 结构体）。
 * 承载 `hello`、任务控制、工作区请求/响应/取消/镜像构建进度及 Agent 工具调用转发消息。
 */
class controlMessage {
  /**
   * 构造 `controlMessage` 实例，按 Go 零值初始化各字段。
   * 使用场景：构造待发送的控制通道 JSON 消息或解析收到的控制消息。
   *
   * @param {Partial<controlMessage>} [init={}] 可选初始字段值。
   * @returns {controlMessage} 新的 `controlMessage` 实例。
   */
  constructor(init = {}) {
    this.ToolRequest = init.ToolRequest ?? null;
    this.ToolResponse = init.ToolResponse ?? null;
    this.Type = init.Type ?? "";
    this.TaskID = init.TaskID ?? "";
    this.DesiredState = init.DesiredState ?? "";
    this.ActiveTaskIDs = init.ActiveTaskIDs ?? [];
    this.RequestID = init.RequestID ?? "";
    this.WorkspaceRequest = init.WorkspaceRequest ?? null;
    this.WorkspaceResponse = init.WorkspaceResponse ?? null;
    this.ObserveImageBuild = init.ObserveImageBuild ?? false;
    this.ImageBuildProgress = init.ImageBuildProgress ?? null;
  }
}

/**
 * 维护唯一一条出站控制 WebSocket 连接的主循环，断线后按指数退避自动重连并在 401 时触发重新注册。
 * 使用场景：`Daemon.prototype.Run` 启动后台控制通道协程时调用。
 *
 * @param {AbortSignal | null} ctx Daemon 生命周期取消信号（`context.Context`）。
 * @returns {Promise<void>} 上下文取消后结束，无返回值。
 */
Daemon.prototype.controlLoop = async function controlLoop(ctx) {
  let backoff = controlReconnectMin;
  while (!(ctx && ctx.aborted)) {
    let conn;
    try {
      conn = this.client.OpenControl(ctx);
    } catch (err) {
      console.log(`control websocket connect: ${err.message}`);
      if (err === ErrUnauthorized) {
        try {
          this.reregister(ctx);
        } catch (registerErr) {
          console.log(`control re-register: ${registerErr.message}`);
        }
      }
      if (!(await waitContext(ctx, backoff))) {
        return;
      }
      backoff *= 2;
      if (backoff > controlReconnectMax) {
        backoff = controlReconnectMax;
      }
      continue;
    }

    this.wsOnline = true;
    backoff = controlReconnectMin;
    let err = null;
    try {
      conn.SetWriteDeadline(new Date(Date.now() + controlWriteTimeout));
      conn.WriteJSON(new controlMessage({ Type: "hello", ActiveTaskIDs: this.activeTaskIDs() }));
      await this.readControls(ctx, conn);
    } catch (e) {
      err = e;
    }
    this.wsOnline = false;
    try {
      conn.Close();
    } catch {
      // 忽略关闭连接时的错误
    }
    if (!(ctx && ctx.aborted) && err != null) {
      console.log(`control websocket disconnected: ${err.message}`);
    }
    if (!(await waitContext(ctx, backoff))) {
      return;
    }
  }
};

/**
 * 在已建立的控制 WebSocket 连接上持续读取并分发服务端控制消息，直至连接断开或上下文取消。
 * 使用场景：`Daemon.prototype.controlLoop` 完成 `hello` 握手后调用。
 *
 * @param {AbortSignal | null} daemonCtx Daemon 级上下文取消信号。
 * @param {Object} conn 已建立的 WebSocket 连接对象（`*websocket.Conn`）。
 * @returns {Promise<void>} 正常结束无返回值；读取或写入失败时抛出错误。
 */
Daemon.prototype.readControls = async function readControls(daemonCtx, conn) {
  const controller = new AbortController();
  const ctx = controller.signal;
  const cancel = () => controller.abort();
  const onDaemonAbort = () => {
    cancel();
    try {
      conn.Close();
    } catch {
      // 忽略关闭连接错误
    }
  };
  if (daemonCtx) {
    if (daemonCtx.aborted) {
      onDaemonAbort();
    } else {
      daemonCtx.addEventListener("abort", onDaemonAbort, { once: true });
    }
  }

  const pendingRequests = new Set();
  const workspaceCancels = {};
  const writeMessage = (message) => {
    try {
      conn.SetWriteDeadline(new Date(Date.now() + controlWriteTimeout));
      conn.WriteJSON(message);
    } catch (err) {
      cancel();
      throw err;
    }
  };

  if (this.conversationReplies == null) {
    this.conversationReplies = {};
  }
  this.conversationForward = (callCtx, token, body) => {
    return this.forwardConversationTool(ctx, callCtx, writeMessage, token, body);
  };

  let activeSlots = 0;
  const maxSlots = 8;

  try {
    conn.SetReadDeadline(new Date(Date.now() + controlReadTimeout));
    conn.SetPingHandler((data) => {
      conn.SetReadDeadline(new Date(Date.now() + controlReadTimeout));
      try {
        conn.WriteControl(websocket.PongMessage, Buffer.from(data), new Date(Date.now() + 10 * 1000));
      } catch (err) {
        if (err === websocket.ErrCloseSent) {
          return;
        }
        if (err && typeof err.Timeout === "function" && err.Timeout()) {
          return;
        }
        throw err;
      }
    });

    while (true) {
      const message = new controlMessage(conn.ReadJSON());
      conn.SetReadDeadline(new Date(Date.now() + controlReadTimeout));

      if (message.Type === "agent_tool.response" && message.ToolResponse != null) {
        this.deliverConversationReply(message.RequestID, message.ToolResponse);
        continue;
      }
      if (message.Type === "workspace.cancel") {
        const stop = workspaceCancels[message.RequestID];
        if (stop != null) {
          stop();
        }
        continue;
      }
      if (message.Type === "task.control") {
        this.signalTaskControl(message.TaskID, message.DesiredState);
        continue;
      }
      if (message.Type === "workspace.request" && message.WorkspaceRequest != null) {
        if (activeSlots >= maxSlots) {
          const response = new RunnerWorkspaceResponse({ Status: 429, Error: "too many workspace requests" });
          writeMessage(
            new controlMessage({
              Type: "workspace.response",
              RequestID: message.RequestID,
              WorkspaceResponse: response,
            }),
          );
          continue;
        }
        activeSlots++;
        let requestCtx = ctx;
        let stopRequest = () => {};
        if (IsCancelableRunnerWorkspaceOperation(message.WorkspaceRequest.Operation)) {
          const reqController = new AbortController();
          const onParentAbort = () => reqController.abort();
          if (ctx.aborted) {
            reqController.abort();
          } else {
            ctx.addEventListener("abort", onParentAbort, { once: true });
          }
          requestCtx = reqController.signal;
          stopRequest = () => {
            ctx.removeEventListener("abort", onParentAbort);
            reqController.abort();
          };
          workspaceCancels[message.RequestID] = stopRequest;
        }

        const taskPromise = (async (msg, reqCtx, stopReq) => {
          try {
            let response;
            let startUpdate = null;
            if (msg.WorkspaceRequest.Operation === RunnerWorkspaceOperationMaintenance) {
              [response, startUpdate] = this.maintenanceResponse(reqCtx, daemonCtx, msg.WorkspaceRequest.Maintenance);
            } else {
              if (msg.ObserveImageBuild) {
                reqCtx = WithDockerBuildProgress(reqCtx, (progress) => {
                  if (!(reqCtx && reqCtx.aborted)) {
                    try {
                      writeMessage(
                        new controlMessage({
                          Type: "workspace.image_progress",
                          RequestID: msg.RequestID,
                          ImageBuildProgress: progress,
                        }),
                      );
                    } catch {
                      // 忽略进度帧发送失败
                    }
                  }
                });
              }
              response = this.readRunnerWorkspace(reqCtx, msg.WorkspaceRequest);
            }
            let writeErr = null;
            try {
              writeMessage(
                new controlMessage({
                  Type: "workspace.response",
                  RequestID: msg.RequestID,
                  WorkspaceResponse: response,
                }),
              );
            } catch (e) {
              writeErr = e;
            }
            if (startUpdate != null) {
              startUpdate();
            }
            if (writeErr != null) {
              try {
                conn.Close();
              } catch {
                // 忽略关闭错误
              }
            }
          } finally {
            stopReq();
            delete workspaceCancels[msg.RequestID];
            activeSlots--;
          }
        })(message, requestCtx, stopRequest);

        pendingRequests.add(taskPromise);
        taskPromise.finally(() => pendingRequests.delete(taskPromise));
      }
    }
  } finally {
    if (daemonCtx) {
      daemonCtx.removeEventListener("abort", onDaemonAbort);
    }
    cancel();
    try {
      conn.Close();
    } catch {
      // 忽略关闭连接错误
    }
    await Promise.allSettled(pendingRequests);
    if (this.checkpointTransfers && typeof this.checkpointTransfers.Close === "function") {
      this.checkpointTransfers.Close();
    }
  }
};

/**
 * 等待指定毫秒数，若在此期间上下文被取消则提前返回 `false`。
 * 使用场景：控制连接重连退避等待。
 *
 * @param {AbortSignal | null} ctx 上下文取消信号。
 * @param {number} duration 等待时长（毫秒）。
 * @returns {Promise<boolean>} 正常等到期返回 `true`，被取消返回 `false`。
 */
function waitContext(ctx, duration) {
  if (ctx && ctx.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      if (ctx) {
        ctx.removeEventListener("abort", onAbort);
      }
      resolve(true);
    }, duration);
    if (ctx) {
      ctx.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * 为指定任务注册控制信号接收通道；若此前已收到暂存的 `pendingControls` 状态则立即写入通道。
 * 使用场景：`Daemon.prototype.executeTask` 开始执行任务前调用。
 *
 * @param {string} taskID 任务 ID。
 * @returns {Object} 容量为 1 的控制通道对象（支持 `send(state)` 与 `recv()`）。
 */
Daemon.prototype.registerTaskControl = function registerTaskControl(taskID) {
  const queue = [];
  const waiters = [];
  const ch = {
    send(state) {
      if (waiters.length > 0) {
        const resolve = waiters.shift();
        resolve(state);
        return true;
      }
      if (queue.length < 1) {
        queue.push(state);
        return true;
      }
      return false;
    },
    recv() {
      if (queue.length > 0) {
        return Promise.resolve(queue.shift());
      }
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
  this.controls[taskID] = ch;
  const desiredState = this.pendingControls[taskID];
  if (desiredState) {
    ch.send(desiredState);
    delete this.pendingControls[taskID];
  }
  return ch;
};

/**
 * 注销指定任务的控制通道并清理其尚未消费的暂存控制状态。
 * 使用场景：`Daemon.prototype.executeTask` 退出清理时调用。
 *
 * @param {string} taskID 任务 ID。
 * @returns {void} 无返回值。
 */
Daemon.prototype.unregisterTaskControl = function unregisterTaskControl(taskID) {
  delete this.controls[taskID];
  delete this.pendingControls[taskID];
};

/**
 * 获取指定任务当前已注册的控制信号接收通道。
 * 使用场景：任务执行器监听服务端下发的取消/暂停信号时调用。
 *
 * @param {string} taskID 任务 ID。
 * @returns {Object | null} 控制通道对象；未注册时返回 `null`。
 */
Daemon.prototype.taskControl = function taskControl(taskID) {
  return this.controls[taskID] ?? null;
};

/**
 * 向指定任务投递控制目标状态；若任务尚未注册控制通道则暂存至 `pendingControls`。
 * 使用场景：`readControls` 收到 `task.control` 消息时调用。
 *
 * @param {string} taskID 任务 ID。
 * @param {string} desiredState 目标控制状态（如 `canceled`）。
 * @returns {void} 无返回值。
 */
Daemon.prototype.signalTaskControl = function signalTaskControl(taskID, desiredState) {
  const ch = this.controls[taskID];
  if (ch == null) {
    this.pendingControls[taskID] = desiredState;
    return;
  }
  ch.send(desiredState);
};

/**
 * 返回当前正在执行且已注册控制通道的全部任务 ID 列表。
 * 使用场景：控制通道建连后发送 `hello` 握手消息时上报活跃任务。
 *
 * @returns {string[]} 活跃任务 ID 数组。
 */
Daemon.prototype.activeTaskIDs = function activeTaskIDs() {
  return Object.keys(this.controls);
};

/**
 * 通过控制连接发送一次 `agent_tool.request` 并等待匹配的 `agent_tool.response`；
 * 当调用方 `callCtx` 或控制连接 `connCtx` 提前结束时立即中止等待并按需发送取消帧。
 * 使用场景：原生对话进程执行平台侧工具调用时通过控制通道转发请求。
 *
 * @param {AbortSignal | null} connCtx 控制连接级上下文取消信号。
 * @param {AbortSignal | null} callCtx 单次工具调用级上下文取消信号。
 * @param {function(controlMessage): void} write 向控制连接发送消息的写入函数。
 * @param {string} token 工具调用鉴权令牌。
 * @param {Buffer | string | Object} body 工具调用原始 JSON 载荷（`json.RawMessage`）。
 * @returns {Promise<Buffer | string | Object>} 工具调用响应原始 JSON 载荷；失败或取消时抛出错误。
 */
Daemon.prototype.forwardConversationTool = async function forwardConversationTool(connCtx, callCtx, write, token, body) {
  if (callCtx && callCtx.aborted) {
    throw callCtx.reason ?? new Error("context canceled");
  }
  this.conversationToolSeq = (this.conversationToolSeq ?? 0) + 1;
  const id = `tool-${this.conversationToolSeq}`;

  let resolveReply;
  const replyPromise = new Promise((resolve) => {
    resolveReply = resolve;
  });
  this.conversationReplies[id] = resolveReply;

  try {
    write(
      new controlMessage({
        Type: "agent_tool.request",
        RequestID: id,
        ToolRequest: new RunnerToolRequest({ Token: token, Body: body, SupportsCancel: true }),
      }),
    );

    return await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (callCtx) {
          callCtx.removeEventListener("abort", onCallAbort);
        }
        if (connCtx) {
          connCtx.removeEventListener("abort", onConnAbort);
        }
      };
      const onCallAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        if (!(connCtx && connCtx.aborted)) {
          try {
            write(new controlMessage({ Type: "agent_tool.cancel", RequestID: id }));
          } catch {
            // 忽略取消帧发送失败
          }
        }
        reject(callCtx.reason ?? new Error("context canceled"));
      };
      const onConnAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(connCtx.reason ?? new Error("context canceled"));
      };

      if (callCtx) {
        if (callCtx.aborted) {
          onCallAbort();
          return;
        }
        callCtx.addEventListener("abort", onCallAbort, { once: true });
      }
      if (connCtx) {
        if (connCtx.aborted) {
          onConnAbort();
          return;
        }
        connCtx.addEventListener("abort", onConnAbort, { once: true });
      }

      replyPromise.then((response) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        if (response && response.Error !== "") {
          reject(new Error(response.Error));
          return;
        }
        resolve(response ? response.Body : null);
      });
    });
  } finally {
    delete this.conversationReplies[id];
  }
};

/**
 * 将收到的 `agent_tool.response` 投递给正在等待该 `requestID` 的 `forwardConversationTool` 调用；
 * 未知或已应答的请求 ID 会被静默丢弃而不阻塞读取循环。
 * 使用场景：`readControls` 收到 `agent_tool.response` 控制帧时调用。
 *
 * @param {string} requestID 工具请求 ID。
 * @param {Object} response 工具响应对象（`domain.RunnerToolResponse`）。
 * @returns {void} 无返回值。
 */
Daemon.prototype.deliverConversationReply = function deliverConversationReply(requestID, response) {
  const reply = this.conversationReplies ? this.conversationReplies[requestID] : null;
  if (typeof reply === "function") {
    delete this.conversationReplies[requestID];
    reply(response);
  }
};

module.exports = {
  controlReconnectMin,
  controlReconnectMax,
  controlReadTimeout,
  controlWriteTimeout,
  controlMessage,
  waitContext,
};
