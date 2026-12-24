import { randomBytes } from "node:crypto";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { listenGuardedPipe } from "./pipe-guard.mjs";
import { recordingStatus, statusSnapshot } from "./native-ipc-status.mjs";
import { routeCheck } from "./native-route.mjs";

export const DEFAULT_PIPE = "\\\\.\\pipe\\AudioLens.Live.Ipc.v1";
const MAX_LINE = 65536;
const MAX_PENDING = 16;
const QUEUE_BYTES = 256 * 1024;
const OPS = new Set([
  "hello",
  "status",
  "open",
  "capabilities",
  "devices",
  "command",
  "emergency",
  "diagnose",
  "undo",
  "redo",
  "record",
  "route",
  "stop",
  "quitHost",
  "watch",
]);
const CODES = new Set([
  "PERMISSION_DENIED",
  "DEVICE_BUSY",
  "DEVICE_LOST",
  "UNSUPPORTED",
  "ROUTE_CYCLE",
  "REVISION_CONFLICT",
  "INVALID_PARAM",
  "OVERLOAD",
  "STORAGE_FULL",
  "WRITE_STALL",
  "MODEL_TIMEOUT",
  "APPROVAL_REQUIRED",
  "INCOMPLETE_SESSION",
  "TIMEOUT",
  "INTERNAL",
]);
const MESSAGES = {
  PERMISSION_DENIED: "未授权或来源不被允许",
  DEVICE_BUSY: "设备被占用",
  DEVICE_LOST: "本机原生引擎未运行或已中断",
  UNSUPPORTED: "当前能力或操作未支持",
  ROUTE_CYCLE: "发现回送环，整批拒绝",
  REVISION_CONFLICT: "状态已变化或没有可撤销的已生效更改",
  INVALID_PARAM: "参数或请求格式无效",
  OVERLOAD: "控制队列繁忙，请稍后重试",
  STORAGE_FULL: "存储空间不足",
  WRITE_STALL: "写入停滞",
  MODEL_TIMEOUT: "模型响应超时",
  APPROVAL_REQUIRED: "需要本机确认",
  INCOMPLETE_SESSION: "会话状态不完整或请求无法确认",
  TIMEOUT: "操作超时",
  INTERNAL: "服务端内部错误",
};

function failure(code) {
  if (!CODES.has(code)) throw Object.assign(new Error("INTERNAL"), { ipcCode: "INTERNAL" });
  throw Object.assign(new Error(code), { ipcCode: code });
}

function codeOf(error) {
  if (error && typeof error === "object") {
    if (CODES.has(error.ipcCode)) return error.ipcCode;
    if (typeof error.message === "string" && CODES.has(error.message)) return error.message;
    if (typeof error.code === "string" && CODES.has(error.code)) return error.code;
  }
  return "INTERNAL";
}

function validId(id) {
  return typeof id === "string" && /^[\w-]{1,64}$/.test(id);
}

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const RECORD_ACTIONS = new Map([
  ["start", "startRecording"],
  ["pause", "pauseRecording"],
  ["resume", "resumeRecording"],
  ["stop", "stopRecording"],
]);

function recordingCommand(request, operation) {
  const { sessionId, requestId, epoch, baseRevision, recordingVersion } = request;
  if (
    Object.keys(request).length !== 8 ||
    typeof sessionId !== "string" ||
    !sessionId.trim() ||
    [...sessionId].length > 128 ||
    !sessionId.isWellFormed() ||
    typeof requestId !== "string" ||
    !/^[\w-]{1,80}$/.test(requestId) ||
    !Number.isSafeInteger(epoch) ||
    epoch < 1 ||
    !Number.isSafeInteger(baseRevision) ||
    baseRevision < 0 ||
    !Number.isSafeInteger(recordingVersion) ||
    recordingVersion < 0 ||
    recordingVersion === Number.MAX_SAFE_INTEGER
  )
    failure("INVALID_PARAM");
  // 确认码只能由宿主生成；版本绑定和重复请求也由宿主统一处理。
  return { version: 1, operation, sessionId, requestId, epoch, baseRevision, args: { recordingVersion } };
}

function writeRaw(socket, text) {
  if (socket.destroyed || !socket.writable) return false;
  if (socket.writableLength + Buffer.byteLength(text) + 1 > QUEUE_BYTES) {
    socket.destroy();
    return false;
  }
  try {
    // false 仅表示已进入发送队列，不能在已确认订阅后悄悄丢掉客户端。
    if (!socket.write(text + "\n") && !socket.isPaused()) {
      socket.pause();
      socket.once("drain", () => socket.resume());
    }
    return true;
  } catch {
    socket.destroy();
    return false;
  }
}

function write(socket, value) {
  return writeRaw(socket, JSON.stringify(value));
}

export async function startIpc({ host, origin = "", pipe = DEFAULT_PIPE, diagnose, quitHost } = {}) {
  if (typeof pipe !== "string" || !/^\\\\\.\\pipe\\[A-Za-z0-9_-][\w.-]{0,159}$/.test(pipe))
    throw Error("命名管道路径无效");
  const server = net.createServer({ allowHalfOpen: false, pauseOnConnect: false });
  server.maxConnections = 32;
  const sockets = new Set();
  const watchers = new Map();
  let closing = false;

  function snapshotOrNull() {
    if (!host?.pid) return null;
    try {
      const snapshot = host.engine.snapshot();
      return snapshot && typeof snapshot === "object" ? snapshot : null;
    } catch {
      return null;
    }
  }

  function runningSnapshot() {
    const snapshot = snapshotOrNull();
    if (!snapshot || !["running", "ready"].includes(snapshot.state)) failure("DEVICE_LOST");
    return snapshot;
  }

  function accepted(result) {
    if (result && result.status === "rejected") failure(result.reasonCode ?? "INCOMPLETE_SESSION");
    return result ?? {};
  }

  async function diagnoseDefault(snapshot) {
    const ds = await import("../../src/core/live/diagnostics.ts");
    const input = ds.fromNativeSnapshot(snapshot, performance.now());
    const report = ds.diagnose(input);
    return { report, preview: ds.diagnosticPreview(input) };
  }

  async function execute(socket, request, signal) {
    const { op } = request;
    switch (op) {
      case "hello":
        return {
          protocol: 1,
          host: "AudioLens Live",
          hostPid: process.pid,
          enginePid: host?.pid ?? null,
          active: ["running", "ready"].includes(snapshotOrNull()?.state),
          origin,
        };
      case "status": {
        const snapshot = snapshotOrNull();
        const active = !!snapshot && ["running", "ready"].includes(snapshot.state);
        const enginePid = host?.pid ?? null;
        const loopback = snapshot?.mode === "loopback";
        const media =
          loopback ||
          snapshot?.mode === "playback" ||
          (snapshot?.mode === "silence" && snapshot.playback !== null && snapshot.playback !== undefined);
        const inspect = diagnose ?? (media ? diagnoseDefault : null);
        const diagnostics = snapshot && inspect ? (await inspect(snapshot)).report : null;
        const muteReasons = [];
        if (snapshot?.emergency) muteReasons.push("EMERGENCY");
        if (snapshot?.params?.mute === 1) muteReasons.push("CHANNEL_MUTED");
        if (snapshot?.mode === "silence") muteReasons.push("SILENCE_MODE");
        // 复用逐跳结论。单窗零电平、设备未知和累计欠载都不是静音开关。
        if (media) {
          const sourceBlocks = ["NO_SOURCE", "PAUSED", "ENDED", "OVERLOAD", "INCOMPLETE_SESSION", "PLAYBACK_FAULT"];
          for (const { hop, reasonCode } of diagnostics?.issues ?? []) {
            if (
              (hop === "source" && sourceBlocks.includes(reasonCode)) ||
              reasonCode === "OUTPUT_SUPPRESSED" ||
              reasonCode === "LOOPBACK_SUPPRESSED" ||
              reasonCode === "NO_SEND"
            )
              muteReasons.push(reasonCode);
          }
        }
        const view = snapshot && statusSnapshot(snapshot);
        return {
          active,
          serverPid: process.pid,
          enginePid,
          epoch: view?.epoch ?? null,
          revision: view?.revision ?? null,
          routeState: view?.routeState ?? (active ? view.mode : "inactive"),
          desiredOutput: view?.desiredOutput ?? null,
          activeOutput: loopback ? (diagnostics?.activeOutput ? view.outputId : null) : active ? view.outputId : null,
          presetRevision: view?.presetRevision ?? null,
          muteReasons,
          diagnostics,
          ...(view && { snapshot: view }),
        };
      }
      case "open": {
        if (typeof host?.openDirect !== "function") failure("DEVICE_LOST");
        await host.openDirect();
        return { snapshot: runningSnapshot() };
      }
      case "capabilities": {
        runningSnapshot();
        return await host.engine.capabilities();
      }
      case "devices": {
        runningSnapshot();
        return await host.engine.devices();
      }
      case "command": {
        if (!isObject(request.command) || request.command.operation !== "applyTransaction") failure("INVALID_PARAM");
        runningSnapshot();
        return accepted(await host.engine.command(request.command));
      }
      case "emergency": {
        runningSnapshot();
        return accepted(await host.engine.emergency());
      }
      case "undo":
      case "redo": {
        const s = runningSnapshot();
        if (typeof host.engine[op] !== "function") failure("UNSUPPORTED");
        if (request.sessionId !== undefined && request.sessionId !== s.sessionId) failure("PERMISSION_DENIED");
        if (
          (request.epoch !== undefined && request.epoch !== s.epoch) ||
          (request.baseRevision !== undefined && request.baseRevision !== s.revision)
        )
          failure("REVISION_CONFLICT");
        return accepted(await host.engine[op]());
      }
      case "diagnose": {
        const snapshot = runningSnapshot();
        const fn = diagnose ?? diagnoseDefault;
        const data = await fn(snapshot);
        if (!isObject(data) || !isObject(data.report)) failure("INTERNAL");
        return data;
      }
      case "route": {
        if (request.action !== "check") failure("APPROVAL_REQUIRED");
        const snapshot = runningSnapshot();
        const devices = await host.engine.devices();
        const current = runningSnapshot();
        if (
          snapshot.sessionId !== current.sessionId ||
          snapshot.epoch !== current.epoch ||
          snapshot.revision !== current.revision
        )
          failure("REVISION_CONFLICT");
        return routeCheck(snapshot, devices);
      }
      case "record": {
        const { action = "status" } = request;
        const operation = RECORD_ACTIONS.get(action);
        if (!operation && action !== "status") failure("INVALID_PARAM");
        const snapshot = runningSnapshot();
        const supported = snapshot.canRecord === true && typeof host.engine.record === "function";
        if (action === "status") {
          if (Object.keys(request).length !== (request.action === undefined ? 2 : 3)) failure("INVALID_PARAM");
          return recordingStatus(snapshot, supported);
        }
        if (!supported) failure("UNSUPPORTED");
        const command = recordingCommand(request, operation);
        return accepted(await host.engine.record(command, signal, "pipe"));
      }
      case "quitHost":
      case "stop": {
        if (op === "quitHost" && (typeof quitHost !== "function" || Object.keys(request).length !== 2))
          failure("PERMISSION_DENIED");
        if (op === "quitHost" && typeof host?.quit === "function") {
          const result = await host.quit();
          if (result?.state !== "idle" || result.exitCode !== 0) failure("INCOMPLETE_SESSION");
          // 先返回退出回执，再通过宿主正常退出路径释放资源。
          setTimeout(quitHost, 100).unref();
          return { state: result.state, exitCode: result.exitCode };
        }
        if (typeof host?.stopEngine !== "function") failure("UNSUPPORTED");
        const result = await host.stopEngine();
        if (result?.state !== "idle" || result.exitCode !== 0) failure("INCOMPLETE_SESSION");
        if (op === "quitHost") {
          setTimeout(quitHost, 100).unref();
        }
        return { state: result.state, exitCode: result.exitCode };
      }
      case "watch": {
        const current = runningSnapshot();
        const after = request.after === undefined ? current.sequence : request.after;
        if (!Number.isSafeInteger(after) || after < 0) failure("INVALID_PARAM");
        const previous = watchers.get(socket);
        if (previous) previous();
        let active = true;
        let ready = false;
        const buffered = [];
        const deliver = (event) => {
          if (!active) return;
          const text = JSON.stringify({ event });
          if (!writeRaw(socket, text)) stop();
        };
        const unsubscribe = host.engine.subscribe(after, (event) => {
          if (!active) return;
          if (ready) deliver(event);
          else buffered.push(event);
        });
        const stop = () => {
          if (!active) return;
          active = false;
          try {
            unsubscribe?.();
          } catch {
            /* 忽略取消订阅异常 */
          }
          if (watchers.get(socket) === stop) watchers.delete(socket);
        };
        watchers.set(socket, stop);
        if (!write(socket, { id: request.id, ok: true, data: { protocol: 1, after } })) {
          stop();
          return undefined;
        }
        ready = true;
        for (const event of buffered.splice(0)) deliver(event);
        return undefined; // 已发送首响应与同步补发事件
      }
      default:
        failure("UNSUPPORTED");
    }
  }

  async function handleLine(socket, line, state) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      // 畸形 JSON 属于请求格式错误，不能归类为服务端内部故障。
      write(socket, { id: null, ok: false, error: { code: "INVALID_PARAM", message: MESSAGES.INVALID_PARAM } });
      return;
    }
    if (!isObject(request) || !validId(request.id) || typeof request.op !== "string" || !OPS.has(request.op)) {
      const id = isObject(request) && validId(request.id) ? request.id : null;
      write(socket, { id, ok: false, error: { code: "INVALID_PARAM", message: MESSAGES.INVALID_PARAM } });
      return;
    }
    state.pending++;
    try {
      const data = await execute(socket, request, state.disconnect.signal);
      if (request.op !== "watch" || data !== undefined) write(socket, { id: request.id, ok: true, data });
    } catch (error) {
      const code = codeOf(error);
      write(socket, { id: request.id, ok: false, error: { code, message: MESSAGES[code] ?? code } });
    } finally {
      state.pending--;
    }
  }

  server.on("connection", (socket) => {
    if (closing) return socket.destroy();
    sockets.add(socket);
    const state = { pending: 0, disconnect: new AbortController() };
    let buffer = Buffer.alloc(0);
    const cleanup = () => {
      // 只取消当前连接上仍在等待的录制审批。
      state.disconnect.abort();
      sockets.delete(socket);
      try {
        watchers.get(socket)?.();
      } catch {
        /* 已清理 */
      }
      watchers.delete(socket);
    };
    socket.on("end", cleanup).on("close", cleanup).on("error", cleanup);
    socket.on("data", (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      for (;;) {
        const end = buffer.indexOf(10);
        if (end < 0) {
          if (buffer.length > MAX_LINE) socket.destroy();
          break;
        }
        if (end > MAX_LINE) {
          write(socket, { id: null, ok: false, error: { code: "INVALID_PARAM", message: MESSAGES.INVALID_PARAM } });
          socket.end();
          return;
        }
        const bytes = buffer.subarray(0, end);
        buffer = buffer.subarray(end + 1);
        let line;
        try {
          line = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          write(socket, { id: null, ok: false, error: { code: "INVALID_PARAM", message: MESSAGES.INVALID_PARAM } });
          continue;
        }
        if (!line.trim()) continue;
        if (state.pending >= MAX_PENDING) {
          let id = null;
          try {
            const parsed = JSON.parse(line);
            if (isObject(parsed) && validId(parsed.id)) id = parsed.id;
          } catch {
            /* 交给下一个错误响应 */
          }
          write(socket, { id, ok: false, error: { code: "OVERLOAD", message: MESSAGES.OVERLOAD } });
          continue;
        }
        void handleLine(socket, line, state);
      }
    });
  });

  // 首个实例创建时就限定当前用户，拒绝远程客户。扩展不可用时禁止退回默认 ACL。
  const addonPath = import.meta.url.endsWith("/native-host.mjs")
    ? fileURLToPath(new URL("./audiolens-pipe-guard.node", import.meta.url))
    : undefined;
  server.on("error", () => {
    closing = true;
    for (const socket of sockets) socket.destroy();
    if (host?.close) void host.close().catch(() => undefined);
  });
  const binding = listenGuardedPipe(server, pipe, addonPath);

  return {
    pipe,
    async close() {
      if (closing) return;
      closing = true;
      for (const stop of [...watchers.values()]) {
        try {
          stop();
        } catch {
          /* 清理 */
        }
      }
      watchers.clear();
      for (const socket of [...sockets]) socket.destroy();
      sockets.clear();
      binding.close();
    },
  };
}

export function randomRequestId(prefix = "cli_") {
  return prefix + randomBytes(10).toString("hex");
}
