// client.js —— 对应 Go 文件：internal/runner/client.go
//
// 文件作用与职责边界：
// 实现 Runner 与 AgentFlow 控制面之间的出站 HTTPS / WebSocket 客户端（`Client`），
// 覆盖注册、心跳、注销/离线、任务预检与领取、任务启动/租约续期/事件上报/完成、
// 控制信道 WebSocket 建连以及预览包上传与完成等全部控制面接口。
//
// Go 与 JS 语法差异说明：
// - Go 的 `sync.RWMutex` 锁在单线程 JS 中直接略去；
// - Go 的 `time.Time` 译为 `Date`（零值 `null`）；`time.Duration` 译为毫秒数；
// - Go 的 `(val, error)` / `(val1, val2, error)` 译为成功返回值（或二元组）、失败 `throw Error`；
// - 第三方包 `github.com/gorilla/websocket` 保留原始包路径 `require`，HTTP 请求形状保留与 Go `http.Client` 一致的结构。

"use strict";

const { RunnerTask } = require("../domain/runner.js");
const {
  RunnerSSHKnownHostsWireLimit,
  RunnerSSHHostKeyProbeHeader,
} = require("../domain/runner_workspace.js");
const websocket = require("github.com/gorilla/websocket"); // 对应 Go 第三方包 github.com/gorilla/websocket

const ErrUnauthorized = new Error("runner session rejected by server");
const ErrTaskLeaseLost = new Error("task lease lost");

const runnerTaskClaimPath = "/runners/tasks/claim";

/**
 * Runner 出站控制面 HTTP/WebSocket 客户端（对应 Go `Client` 结构体）。
 * Runner 从不开启监听端口，所有控制面交互均通过本客户端出站发起。
 */
class Client {
  /**
   * 创建控制面客户端实例，按 Go 零值初始化字段。
   *
   * @param {Partial<Client>} [init={}] 可选初始字段值。
   * @returns {Client} 新的 `Client` 实例。
   */
  constructor(init = {}) {
    this.base = init.base ?? "";
    this.http = init.http ?? null;
    this.session = init.session ?? "";
  }

  /**
   * 设置当前 Runner 会话鉴权令牌（Bearer Token）。
   * 使用场景：注册成功或加载本地凭据后更新会话令牌。
   *
   * @param {string} token 会话令牌字符串。
   * @returns {void} 无返回值。
   */
  SetSession(token) {
    this.session = token;
  }

  /**
   * 读取当前保存的会话鉴权令牌。
   * 使用场景：发送控制面 HTTP 请求或建立控制 WebSocket 连接时填充 Authorization 头。
   *
   * @returns {string} 当前会话令牌。
   */
  sessionToken() {
    return this.session;
  }

  /**
   * 发送通用 JSON HTTP 请求，统一处理鉴权头、401/204/409 状态码、响应体字节上限与 JSON 解码。
   * 使用场景：`Client` 内部各控制面端点的公共请求通道。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号（`context.Context`）。
   * @param {string} method HTTP 方法（如 `"POST"`、`"GET"`）。
   * @param {string} reqPath 相对服务端 `base` 的接口路径。
   * @param {any} body 可选请求体对象，非空时 JSON 序列化发送。
   * @param {Object | null} out 可选输出容器对象，若非空则将响应 JSON 浅拷贝写入其中。
   * @returns {void} 无返回值。
   */
  do(ctx, method, reqPath, body, out) {
    let rawBody = null;
    const headers = {};
    if (body != null) {
      rawBody = Buffer.from(JSON.stringify(body), "utf8");
      headers["Content-Type"] = "application/json";
    }
    const session = this.sessionToken();
    if (session !== "") {
      headers["Authorization"] = "Bearer " + session;
    }
    const resp = this.http.Do({
      ctx,
      method,
      url: this.base + reqPath,
      headers,
      body: rawBody,
    });
    try {
      if (resp.StatusCode === 401) {
        throw ErrUnauthorized;
      }
      if (resp.StatusCode === 204) {
        return;
      }
      let responseLimit = 8 << 20;
      if (reqPath === runnerTaskClaimPath) {
        responseLimit += RunnerSSHKnownHostsWireLimit;
      }
      const payload = resp.ReadLimited ? resp.ReadLimited(responseLimit) : Buffer.from(resp.Body ?? "");
      if (resp.StatusCode >= 400) {
        if (resp.StatusCode === 409) {
          try {
            const detail = JSON.parse(payload.toString("utf8"));
            if (detail && detail.error === ErrTaskLeaseLost.message) {
              throw ErrTaskLeaseLost;
            }
          } catch (parseErr) {
            if (parseErr === ErrTaskLeaseLost) {
              throw parseErr;
            }
          }
        }
        throw new Error(`${method} ${reqPath}: ${payload.toString("utf8").trim()}`);
      }
      if (out != null && payload.length > 0) {
        try {
          Object.assign(out, JSON.parse(payload.toString("utf8")));
        } catch (err) {
          throw new Error(`decode ${method} ${reqPath} response: ${err.message}`, { cause: err });
        }
      }
    } finally {
      if (resp.Body && typeof resp.Body.Close === "function") {
        resp.Body.Close();
      }
    }
  }

  /**
   * 使用引导令牌（Bootstrap Token）向控制面注册 Runner 实例。
   * 使用场景：首次安装或重新绑定 Runner 时换取持久 `RunnerID` 与 `SessionToken`。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} bootstrapToken 一次性引导注册令牌。
   * @param {RegisterRequest} req 注册请求负载。
   * @returns {RegisterResponse} 注册响应对象。
   */
  Register(ctx, bootstrapToken, req) {
    const raw = Buffer.from(JSON.stringify(req), "utf8");
    const resp = this.http.Do({
      ctx,
      method: "POST",
      url: this.base + "/runners/register",
      headers: {
        "Content-Type": "application/json",
        "X-Bootstrap-Token": bootstrapToken,
      },
      contentLength: raw.length,
      body: raw,
    });
    try {
      const payload = resp.ReadLimited ? resp.ReadLimited(1 << 20) : Buffer.from(resp.Body ?? "");
      if (resp.StatusCode !== 200) {
        throw new Error(`register: ${payload.toString("utf8").trim()}`);
      }
      let parsed;
      try {
        parsed = JSON.parse(payload.toString("utf8"));
      } catch (err) {
        throw new Error(`decode register response: ${err.message}`, { cause: err });
      }
      return new RegisterResponse({
        RunnerID: parsed.runnerId ?? "",
        SessionToken: parsed.sessionToken ?? "",
        ExpiresAt: parsed.expiresAt ? new Date(parsed.expiresAt) : null,
        HeartbeatInterval: parsed.heartbeatInterval ?? 0,
        LeaseTTL: parsed.leaseTTL ?? 0,
      });
    } finally {
      if (resp.Body && typeof resp.Body.Close === "function") {
        resp.Body.Close();
      }
    }
  }

  /**
   * 上报 Runner 心跳状态、运行中任务数与可用运行时清单。
   * 使用场景：Daemon 定时心跳循环中调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {HeartbeatRequest} req 心跳请求负载。
   * @returns {HeartbeatResponse} 包含最新会话过期时间的响应对象。
   */
  Heartbeat(ctx, req) {
    const out = {};
    this.do(ctx, "POST", "/runners/heartbeat", req, out);
    return new HeartbeatResponse({
      ExpiresAt: out.expiresAt ? new Date(out.expiresAt) : null,
    });
  }

  /**
   * 永久从平台注销当前机器注册记录；仅用于显式卸载，不用于普通停机或重启。
   * 使用场景：`uninstall` 命令清理 Runner 注册时调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @returns {void} 无返回值。
   */
  Deregister(ctx) {
    this.do(ctx, "POST", "/runners/deregister", {}, null);
  }

  /**
   * 将当前机器标记为离线但保留注册记录；用于普通守护进程优雅停机。
   * 使用场景：Daemon 收到停机信号退出前调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @returns {void} 无返回值。
   */
  Disconnect(ctx) {
    this.do(ctx, "POST", "/runners/disconnect", {}, null);
  }

  /**
   * 以预检（preflight）方式长轮询控制面确认是否有待执行任务而不立即持有租约；
   * 兼容忽略 preflight 的旧服务端（若服务端直接下发任务则一并返回）。
   * 使用场景：更新就绪或准备领取前探查是否存在待执行任务。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {ClaimRequest} req 领取请求参数。
   * @returns {[boolean, RunnerTask | null]} 二元组 `[taskAvailable, leasedTask]`。
   */
  WaitForTask(ctx, req) {
    const body = { ...req, Preflight: true, SupportsGitSSHKnownHosts: true };
    const out = {};
    this.do(ctx, "POST", runnerTaskClaimPath, body, out);
    const task = out.task ? new RunnerTask(out.task) : new RunnerTask();
    if (task.ID !== "") {
      return [true, task];
    }
    return [Boolean(out.taskAvailable), null];
  }

  /**
   * 长轮询控制面领取一个可执行任务；服务端返回 204 表示当前无任务，返回 `[null, false]`。
   * 使用场景：Daemon 任务领取循环。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号（超时应大于服务端长轮询时长）。
   * @param {ClaimRequest} req 领取请求参数。
   * @returns {[RunnerTask | null, boolean]} 二元组 `[task, ok]`。
   */
  Claim(ctx, req) {
    const body = { ...req, SupportsGitSSHKnownHosts: true };
    const out = {};
    this.do(ctx, "POST", runnerTaskClaimPath, body, out);
    const task = out.task ? new RunnerTask(out.task) : new RunnerTask();
    if (task.ID === "") {
      return [null, false];
    }
    return [task, true];
  }

  /**
   * 通知控制面某任务已正式进入执行阶段。
   * 使用场景：Runner 领取任务后准备运行之前调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} taskID 任务 ID。
   * @returns {void} 无返回值。
   */
  StartTask(ctx, taskID) {
    this.do(ctx, "POST", "/runners/tasks/" + taskID + "/start", {}, null);
  }

  /**
   * 续期正在执行任务的租约并获取期望状态（如是否请求取消）。
   * 使用场景：任务执行期间的租约续期心跳。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} taskID 任务 ID。
   * @returns {RenewResponse} 新租约截止时间及期望状态。
   */
  RenewLease(ctx, taskID) {
    const out = {};
    this.do(ctx, "POST", "/runners/tasks/" + taskID + "/lease/renew", {}, out);
    return new RenewResponse({
      LeaseUntil: out.leaseUntil ? new Date(out.leaseUntil) : null,
      DesiredState: out.desiredState ?? "",
    });
  }

  /**
   * 主动查询单个任务的最新控制状态（如取消或暂停信号）。
   * 使用场景：收到控制面通知或轮询任务控制状态时调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} taskID 任务 ID。
   * @returns {RenewResponse} 最新租约与期望状态。
   */
  TaskControl(ctx, taskID) {
    const out = {};
    this.do(ctx, "GET", "/runners/tasks/" + taskID + "/control", null, out);
    return new RenewResponse({
      LeaseUntil: out.leaseUntil ? new Date(out.leaseUntil) : null,
      DesiredState: out.desiredState ?? "",
    });
  }

  /**
   * 建立 Runner 到控制面的单条服务端推送控制 WebSocket 通道；仅承载低延迟控制信号，任务数据仍走持久化 HTTP API。
   * 使用场景：Daemon 控制信道维护循环建立长连接。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @returns {Object} 建立成功的 WebSocket 连接对象（`*websocket.Conn`）。
   */
  OpenControl(ctx) {
    const u = new URL(this.base);
    switch (u.protocol) {
      case "http:":
        u.protocol = "ws:";
        break;
      case "https:":
        u.protocol = "wss:";
        break;
      default:
        throw new Error(`unsupported runner server scheme "${u.protocol.replace(/:$/, "")}"`);
    }
    u.pathname = u.pathname.replace(/\/+$/, "") + "/runners/connect";
    const header = {
      [RunnerSSHHostKeyProbeHeader]: "1",
    };
    const session = this.sessionToken();
    if (session !== "") {
      header["Authorization"] = "Bearer " + session;
    }
    try {
      const [conn] = websocket.DefaultDialer.DialContext(ctx, u.toString(), header);
      return conn;
    } catch (err) {
      const resp = err?.resp ?? null;
      if (resp != null && resp.StatusCode === 401) {
        throw ErrUnauthorized;
      }
      if (resp != null) {
        try {
          const payload = resp.ReadLimited ? resp.ReadLimited(64 << 10) : Buffer.from(resp.Body ?? "");
          throw new Error(`control websocket handshake (${resp.Status}): ${payload.toString("utf8").trim()}`, {
            cause: err,
          });
        } finally {
          if (resp.Body && typeof resp.Body.Close === "function") {
            resp.Body.Close();
          }
        }
      }
      throw err;
    }
  }

  /**
   * 批量上报任务执行过程中产生的流式事件。
   * 使用场景：任务执行器定时或按批刷新遥测/输出事件到控制面。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} taskID 任务 ID。
   * @param {Array<Object>} events 事件列表（`[]domain.RunnerTaskEvent`）。
   * @returns {void} 无返回值。
   */
  SendEvents(ctx, taskID, events) {
    this.do(ctx, "POST", "/runners/tasks/" + taskID + "/events", { events }, null);
  }

  /**
   * 上报任务最终执行结果、退出码、产物路径与输出摘要。
   * 使用场景：任务执行结束时调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} taskID 任务 ID。
   * @param {CompleteRequest} req 完成请求负载。
   * @returns {void} 无返回值。
   */
  Complete(ctx, taskID, req) {
    this.do(ctx, "POST", "/runners/tasks/" + taskID + "/complete", req, null);
  }

  /**
   * 以流式二进制上传静态预览归档包到控制面，超时时间固定为 15 分钟。
   * 使用场景：任务生成前端静态预览产物后上传归档。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} previewID 预览记录 ID。
   * @param {string} token 上传鉴权令牌。
   * @param {Object} body 二进制归档流（`io.Reader`）。
   * @returns {void} 无返回值。
   */
  UploadPreview(ctx, previewID, token, body) {
    const headers = {
      "Content-Type": "application/octet-stream",
      "X-Preview-Upload-Token": token,
    };
    const session = this.sessionToken();
    if (session !== "") {
      headers["Authorization"] = "Bearer " + session;
    }
    const resp = this.http.Do({
      ctx,
      method: "PUT",
      url: this.base + "/runners/previews/" + previewID + "/content",
      headers,
      body,
      timeout: 15 * 60 * 1000,
    });
    try {
      const payload = resp.ReadLimited ? resp.ReadLimited(64 << 10) : Buffer.from(resp.Body ?? "");
      if (resp.StatusCode >= 400) {
        throw new Error(`upload preview: ${payload.toString("utf8").trim()}`);
      }
    } finally {
      if (resp.Body && typeof resp.Body.Close === "function") {
        resp.Body.Close();
      }
    }
  }

  /**
   * 通知控制面指定预览归档上传已完成并可进入发布状态。
   * 使用场景：`UploadPreview` 成功返回后调用。
   *
   * @param {AbortSignal | null} ctx 上下文取消信号。
   * @param {string} previewID 预览记录 ID。
   * @returns {void} 无返回值。
   */
  CompletePreview(ctx, previewID) {
    this.do(ctx, "POST", "/runners/previews/" + previewID + "/complete", {}, null);
  }
}

/**
 * 创建指向指定服务端基础地址的新 Runner 控制面客户端（默认超时 60 秒）。
 * 使用场景：Runner 启动或命令行子命令初始化客户端时调用。
 *
 * @param {string} serverURL 控制面服务 URL（会自动去除首尾空白及末尾 `/`）。
 * @returns {Client} 新的 `Client` 实例。
 */
function NewClient(serverURL) {
  return new Client({
    base: (serverURL ?? "").trim().replace(/\/+$/, ""),
    http: { Timeout: 60 * 1000 },
  });
}

/**
 * Runner 注册请求负载（对应 Go `RegisterRequest` 结构体）。
 */
class RegisterRequest {
  /**
   * 创建注册请求对象，按 Go 零值初始化字段。
   *
   * @param {Partial<RegisterRequest>} [init={}] 可选初始字段值。
   * @returns {RegisterRequest} 新的 `RegisterRequest` 实例。
   */
  constructor(init = {}) {
    this.RunnerID = init.RunnerID ?? "";
    this.Name = init.Name ?? "";
    this.OS = init.OS ?? "";
    this.Arch = init.Arch ?? "";
    this.Version = init.Version ?? "";
    this.Labels = init.Labels ?? [];
    this.MaxConcurrency = init.MaxConcurrency ?? 0;
    this.Runtimes = init.Runtimes ?? [];
    this.NativeSandboxAvailable = init.NativeSandboxAvailable ?? false;
  }
}

/**
 * Runner 注册响应负载（对应 Go `RegisterResponse` 结构体）。
 */
class RegisterResponse {
  /**
   * 创建注册响应对象，按 Go 零值初始化字段。
   *
   * @param {Partial<RegisterResponse>} [init={}] 可选初始字段值。
   * @returns {RegisterResponse} 新的 `RegisterResponse` 实例。
   */
  constructor(init = {}) {
    this.RunnerID = init.RunnerID ?? "";
    this.SessionToken = init.SessionToken ?? "";
    this.ExpiresAt = init.ExpiresAt ?? null;
    this.HeartbeatInterval = init.HeartbeatInterval ?? 0;
    this.LeaseTTL = init.LeaseTTL ?? 0;
  }
}

/**
 * Runner 心跳请求负载（对应 Go `HeartbeatRequest` 结构体）。
 */
class HeartbeatRequest {
  /**
   * 创建心跳请求对象，按 Go 零值初始化字段。
   *
   * @param {Partial<HeartbeatRequest>} [init={}] 可选初始字段值。
   * @returns {HeartbeatRequest} 新的 `HeartbeatRequest` 实例。
   */
  constructor(init = {}) {
    this.Status = init.Status ?? "";
    this.RunningTasks = init.RunningTasks ?? 0;
    this.Version = init.Version ?? "";
    this.Runtimes = init.Runtimes ?? [];
    this.NativeSandboxAvailable = init.NativeSandboxAvailable ?? false;
  }
}

/**
 * Runner 心跳响应负载（对应 Go `HeartbeatResponse` 结构体）。
 */
class HeartbeatResponse {
  /**
   * 创建心跳响应对象，按 Go 零值初始化字段。
   *
   * @param {Partial<HeartbeatResponse>} [init={}] 可选初始字段值。
   * @returns {HeartbeatResponse} 新的 `HeartbeatResponse` 实例。
   */
  constructor(init = {}) {
    this.ExpiresAt = init.ExpiresAt ?? null;
  }
}

/**
 * Runner 任务预检/领取请求负载（对应 Go `ClaimRequest` 结构体）。
 */
class ClaimRequest {
  /**
   * 创建任务领取请求对象，按 Go 零值初始化字段。
   *
   * @param {Partial<ClaimRequest>} [init={}] 可选初始字段值。
   * @returns {ClaimRequest} 新的 `ClaimRequest` 实例。
   */
  constructor(init = {}) {
    this.AvailableRuntimes = init.AvailableRuntimes ?? [];
    this.Capacity = init.Capacity ?? 0;
    this.Preflight = init.Preflight ?? false;
    this.NoWait = init.NoWait ?? false;
    this.SupportsGitSSHKnownHosts = init.SupportsGitSSHKnownHosts ?? false;
  }
}

/**
 * 任务租约续期与控制状态响应负载（对应 Go `RenewResponse` 结构体）。
 */
class RenewResponse {
  /**
   * 创建租约响应对象，按 Go 零值初始化字段。
   *
   * @param {Partial<RenewResponse>} [init={}] 可选初始字段值。
   * @returns {RenewResponse} 新的 `RenewResponse` 实例。
   */
  constructor(init = {}) {
    this.LeaseUntil = init.LeaseUntil ?? null;
    this.DesiredState = init.DesiredState ?? "";
  }
}

/**
 * 任务完成上报请求负载（对应 Go `CompleteRequest` 结构体）。
 */
class CompleteRequest {
  /**
   * 创建任务完成请求对象，按 Go 零值初始化字段。
   *
   * @param {Partial<CompleteRequest>} [init={}] 可选初始字段值。
   * @returns {CompleteRequest} 新的 `CompleteRequest` 实例。
   */
  constructor(init = {}) {
    this.Status = init.Status ?? "";
    this.ExitCode = init.ExitCode ?? null;
    this.Result = init.Result ?? "";
    this.Error = init.Error ?? "";
    this.Artifacts = init.Artifacts ?? {};
    this.Outputs = init.Outputs ?? null;
  }
}

module.exports = {
  ErrUnauthorized,
  ErrTaskLeaseLost,
  Client,
  NewClient,
  RegisterRequest,
  RegisterResponse,
  HeartbeatRequest,
  HeartbeatResponse,
  ClaimRequest,
  RenewResponse,
  CompleteRequest,
};
