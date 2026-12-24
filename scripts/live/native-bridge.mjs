import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { once } from "node:events";
import path from "node:path";
import { read, root } from "./io.mjs";
import { validateInput, verifyShortPeriod } from "./native-route.mjs";
import { nativeLaunch } from "./native-system.mjs";
import { frame, recordingGate, recordingUpdate } from "./native-recording.mjs";
import {
  editValidator,
  validCommand,
  capabilitiesFor,
  checkedApplied,
  validMuteReceipt,
  validEndReceipt,
} from "./native-commands.mjs";
import { mediaLink, playbackUpdate } from "./native-media-link.mjs";

// 发行包和源码模式都按模块自身的位置定位，不从调用者的工作目录读取字典。
const packaged = new URL("./contracts/live/parameters.v1.json", import.meta.url);
const dict = read(existsSync(packaged) ? packaged : path.join(root, "contracts/live/parameters.v1.json")).parameters;
const validEdit = editValidator(dict);
const codes = { 2: "INVALID_PARAM", 3: "PERMISSION_DENIED", 4: "REVISION_CONFLICT", 5: "DEVICE_LOST", 6: "TIMEOUT" };
const fault = (reason) => new Error(reason);

// 只有原生确认过的状态才能进入共享快照。事件序号与参数 revision 独立。
export class PublishedSession {
  #events = [];
  #listeners = new Set();
  #state;
  #limit;
  #lastApplied = -1n;
  #past = [];
  #future = [];
  #pending;
  #lastReading = performance.now();

  constructor(snapshot, limit = 256) {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      !frame(snapshot.frame) ||
      snapshot.revision !== 0 ||
      !validateInput(snapshot) ||
      snapshot.state !== "running" ||
      snapshot.recording !== "off" ||
      !Number.isSafeInteger(snapshot.callbacks) ||
      snapshot.callbacks < 1 ||
      !Number.isSafeInteger(snapshot.epoch) ||
      snapshot.epoch < 1 ||
      ![44100, 48000, 96000].includes(snapshot.rate) ||
      !snapshot.sessionId ||
      snapshot.channelId !== "main" ||
      typeof snapshot.emergency !== "boolean" ||
      !snapshot.params ||
      !Object.keys(snapshot.params).length ||
      !Object.entries(snapshot.params).every(([id, v]) => validEdit(id, v, snapshot.rate))
    )
      throw fault("INCOMPLETE_SESSION");
    recordingUpdate(null, snapshot, false);
    playbackUpdate(null, snapshot, false);
    this.#limit = limit;
    this.#state = { ...structuredClone(snapshot), sequence: 1 };
  }
  snapshot() {
    const signal = this.#state.levels;
    const fresh = this.#state.state === "running" && performance.now() - this.#lastReading < 500;
    return {
      ...this.#state,
      params: { ...this.#state.params },
      ...(this.#state.apo && { apo: { ...this.#state.apo } }),
      ...(this.#state.playback && { playback: { ...this.#state.playback } }),
      ...(this.#state.recordingInfo && { recordingInfo: { ...this.#state.recordingInfo } }),
      ...(signal && { levels: fresh ? structuredClone(signal) : null }),
    };
  }
  #event(kind, payload) {
    const { sequence, epoch, revision, frame } = this.#state;
    return { sequence, epoch, revision, frame, kind, payload };
  }
  #publish(kind, payload, at) {
    this.#state.sequence++;
    const event = this.#event(kind, payload);
    if (at !== undefined) event.frame = at;
    Object.freeze(event.payload);
    this.#events.push(Object.freeze(event));
    if (this.#events.length > this.#limit) this.#events.shift();
    for (const send of this.#listeners) {
      try {
        send(event);
      } catch {
        this.#listeners.delete(send);
      }
    }
  }
  subscribe(after, send) {
    if (!Number.isSafeInteger(after) || after < 0) throw fault("INVALID_PARAM");
    if (this.#listeners.size >= 32) throw fault("OVERLOAD");
    const oldest = this.#events[0]?.sequence ?? this.#state.sequence + 1;
    if (after < oldest - 1 || after > this.#state.sequence) send(this.#event("snapshot", this.snapshot()));
    else for (const event of this.#events) if (event.sequence > after) send(event);
    this.#listeners.add(send);
    return () => this.#listeners.delete(send);
  }
  applied(receipt) {
    const s = this.#state;
    const pending = this.#pending;
    const { before, match } = checkedApplied(s, receipt, this.#lastApplied, pending, validEdit);
    this.#lastApplied = BigInt(receipt.appliedFrame);
    this.#pending = undefined;
    const undo = match && pending.kind === "undo";
    if (match) {
      const from = undo ? this.#past : this.#future;
      from.pop();
      // 逆向提交也会递增 revision，剩余历史的栈顶需绑定新的生效版本。
      if (from.length) from.at(-1).revision = receipt.revision;
    } else {
      this.#future.length = 0;
    }
    const to = undo ? this.#future : this.#past;
    to.push({ revision: receipt.revision, values: before });
    if (to.length > 64) to.shift();
    Object.assign(s.params, receipt.effectiveValues);
    if (s.mode !== "silence" && s.mode !== "apo") s.levels = null;
    s.revision = receipt.revision;
    if (BigInt(receipt.appliedFrame) > BigInt(s.frame)) s.frame = receipt.appliedFrame;
    this.#publish(
      "applied",
      { ...receipt, effectiveValues: Object.freeze({ ...receipt.effectiveValues }) },
      receipt.appliedFrame,
    );
  }
  // 仅用当前已应用事务的逆向值构造命令；冲突时由服务端版本检查拒绝。
  #move(requestId, kind) {
    const s = this.#state;
    const stack = kind === "undo" ? this.#past : this.#future;
    const entry = stack.at(-1);
    if (this.#pending) throw fault("REVISION_CONFLICT");
    if (!entry || entry.revision !== s.revision || s.state !== "running") return undefined;
    if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(requestId)) throw fault("INVALID_PARAM");
    const edits = Object.entries(entry.values).map(([param, value]) => ({ channelId: s.channelId, param, value }));
    if (!edits.length) return undefined;
    this.#pending = { id: requestId, kind, expected: { ...entry.values } };
    return {
      version: 1,
      requestId,
      sessionId: s.sessionId,
      epoch: s.epoch,
      baseRevision: s.revision,
      operation: "applyTransaction",
      args: { edits },
    };
  }
  undoCommand(requestId) {
    return this.#move(requestId, "undo");
  }
  redoCommand(requestId) {
    return this.#move(requestId, "redo");
  }
  rejectMove(requestId) {
    if (this.#pending?.id === requestId) this.#pending = undefined;
  }
  refresh(snapshot, event = false) {
    const s = this.#state;
    const apo = s.mode === "apo";
    // APO 紧急静音只允许在组件确认已解除（实际模式非静音、锁存位清除）后由快照解除。
    const apoCleared =
      apo &&
      snapshot.apo?.attached === true &&
      snapshot.apo?.emergencyLatched === false &&
      snapshot.apo?.actualMode !== 2 &&
      snapshot.apo?.desiredMode !== 2;
    const retarget =
      s.mode === "loopback" &&
      s.takeover === true &&
      snapshot.mode === "loopback" &&
      snapshot.takeover === true &&
      snapshot.inputId === s.inputId &&
      snapshot.inputRate === s.inputRate &&
      snapshot.inputChannels === s.inputChannels &&
      snapshot.inputPeriodFrames === s.inputPeriodFrames &&
      snapshot.outputSuppressed === s.outputSuppressed &&
      snapshot.micId === s.micId &&
      snapshot.micGainDb === s.micGainDb &&
      snapshot.rate === s.rate;
    if (
      s.sessionId !== snapshot.sessionId ||
      snapshot.epoch !== s.epoch ||
      snapshot.revision !== s.revision ||
      !frame(snapshot.frame) ||
      BigInt(snapshot.frame) < BigInt(s.frame) ||
      !validateInput(snapshot) ||
      (apo && snapshot.mode !== "apo") ||
      snapshot.inputId !== s.inputId ||
      snapshot.inputRate !== s.inputRate ||
      snapshot.inputChannels !== s.inputChannels ||
      snapshot.inputPeriodFrames !== s.inputPeriodFrames ||
      snapshot.takeover !== s.takeover ||
      snapshot.outputSuppressed !== s.outputSuppressed ||
      snapshot.micId !== s.micId ||
      snapshot.micGainDb !== s.micGainDb ||
      snapshot.state !== "running" ||
      snapshot.rate !== s.rate ||
      (!retarget &&
        (snapshot.outputId !== s.outputId ||
          snapshot.periodFrames !== s.periodFrames ||
          snapshot.bufferFrames !== s.bufferFrames)) ||
      !Number.isSafeInteger(snapshot.callbacks) ||
      snapshot.callbacks < s.callbacks ||
      (s.emergency && !snapshot.emergency && !apoCleared) ||
      !snapshot.params ||
      Object.keys(snapshot.params).length !== Object.keys(s.params).length ||
      Object.entries(s.params).some(([id, v]) => snapshot.params[id] !== v)
    )
      throw fault("INCOMPLETE_SESSION");
    if (retarget) {
      s.outputId = snapshot.outputId;
      s.periodFrames = snapshot.periodFrames;
      s.bufferFrames = snapshot.bufferFrames;
    }
    const update = recordingUpdate(s, snapshot, event === true);
    const player = playbackUpdate(s, snapshot, event === "playback");
    const changed = s.recording !== snapshot.recording;
    s.frame = snapshot.frame;
    if (snapshot.callbacks > s.callbacks) this.#lastReading = performance.now();
    s.callbacks = snapshot.callbacks;
    if (player) Object.assign(s, player);
    if (apo) {
      s.mode = snapshot.mode;
      s.emergency = snapshot.emergency;
      s.apo = structuredClone(snapshot.apo);
      delete s.levels;
    } else if (s.mode !== "silence") s.levels = structuredClone(snapshot.levels);
    else delete s.levels;
    if (update) Object.assign(s, update);
    if (changed) this.#publish("recording", update);
    if (event === "playback") this.#publish("playback", player);
  }
  mute(result) {
    if (!validMuteReceipt(this.#state, result)) throw fault("INCOMPLETE_SESSION");
    if (this.#state.emergency) return;
    this.#state.emergency = true;
    if (this.#state.mode !== "silence" && this.#state.mode !== "apo") this.#state.levels = null;
    if (BigInt(result.appliedFrame) > BigInt(this.#state.frame)) this.#state.frame = result.appliedFrame;
    this.#publish("emergency", { ...result }, result.appliedFrame);
  }
  lost(reasonCode) {
    if (this.#state.state !== "running") return;
    delete this.#state.takeover;
    this.#state.state = "degraded";
    this.#state.emergency = true;
    if (this.#state.recording !== "off" && this.#state.recordingInfo) {
      this.#state.recording = "recoverable";
      this.#state.recordingInfo = { ...this.#state.recordingInfo, failure: reasonCode };
    }
    this.#publish("error", { reasonCode });
    this.#listeners.clear();
  }
  ended(result) {
    if (!validEndReceipt(this.#state, result)) throw fault("INCOMPLETE_SESSION");
    delete this.#state.takeover;
    this.#state.state = "idle";
    this.#state.recording = "off";
    this.#state.frame = result.frame;
    this.#publish("state", { state: "idle" });
    this.#listeners.clear();
  }
}

export function defaultEngineExe() {
  return existsSync(packaged)
    ? path.join(path.dirname(process.execPath), "audiolens-engine.exe")
    : path.join(root, "native/target/release/audiolens-engine.exe");
}

export function openNative({
  exe = defaultEngineExe(),
  outputId,
  inputId,
  confirmed = false,
  observe,
  short = false,
  recordDir,
  approveRecording,
  playback,
  loopback,
  apo,
} = {}) {
  if (recordDir && (!path.isAbsolute(recordDir) || typeof approveRecording !== "function"))
    throw fault("INVALID_PARAM");
  const sessionId = randomBytes(16).toString("hex");
  const launch = nativeLaunch(sessionId, { outputId, inputId, confirmed, short, playback, loopback, apo });
  const takeover = launch.env.AUDIOLENS_TAKEOVER === "1";
  const child = spawn(exe, launch.args, {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      SystemRoot: process.env.SystemRoot,
      ...(recordDir && { AUDIOLENS_TAKES: recordDir }),
      ...launch.env,
    },
  });
  const ready = Promise.withResolvers();
  const closed = once(child, "close").catch(() => [null]);
  const requests = new Map();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let journal,
    heartbeat,
    stopping,
    ipcId = 0,
    terminal,
    reason,
    refreshing = false;
  // 诊断只记录进程、时序和枚举值。禁止序列化管道消息、审批信息和原始端点。
  function report(kind, details = {}) {
    if (!observe) return;
    const state = journal?.snapshot();
    try {
      observe({
        kind,
        pid: child.pid,
        frame: state?.frame,
        revision: state?.revision,
        callbacks: state?.callbacks,
        ...details,
      });
    } catch {
      // 观测器故障不能影响音频进程的控制和回收。
    }
  }
  const media = mediaLink(playback, exe, () => journal.snapshot(), rpc);
  const recording = recordingGate({
    dir: recordDir,
    approve: approveRecording,
    snapshot: () => journal.snapshot(),
    send: (command) => rpc("record", { command }),
  });
  const timeout = setTimeout(() => fail("TIMEOUT", "startup"), takeover ? 25000 : 12500);
  function fail(code, source) {
    if (terminal) return;
    if (takeover && (journal || source !== "exit") && journal?.snapshot().state !== "idle") code = "INCOMPLETE_SESSION";
    terminal = code;
    recording.cancel();
    media.cancel();
    if (journal?.snapshot().state !== "idle") report("fault", { source, code, pending: requests.size });
    clearInterval(heartbeat);
    clearTimeout(timeout);
    journal?.lost(code);
    ready.reject(fault(code));
    for (const item of requests.values()) {
      clearTimeout(item.timer);
      item.reject(fault(code));
    }
    requests.clear();
    child.stdin.end();
    if (!takeover && child.exitCode === null && !child.signalCode && child.pid) {
      const reap = setTimeout(() => child.kill(), 3000);
      closed.then(() => clearTimeout(reap));
    }
  }
  function rpc(op, fields = {}) {
    if (terminal || stopping) return Promise.reject(fault(terminal ?? "DEVICE_LOST"));
    // 预留紧急静音与关流名额，限制迟缓客户端可占用的写入数。
    if (requests.size >= ({ close: 32, emergency: 31 }[op] ?? 29)) return Promise.reject(fault("OVERLOAD"));
    if (op === "command") {
      if (!validCommand(fields.command)) return Promise.reject(fault("INVALID_PARAM"));
      recording.parameter(fields.command.requestId);
    }
    if (op === "clearEmergencyMute" && fields.confirm !== true) return Promise.reject(fault("INVALID_PARAM"));
    if (op === "command" || op === "record") media.other(fields.command.requestId);
    if (op === "emergency" || op === "close") {
      recording.cancel();
      media.cancel();
    }
    const id = ++ipcId;
    const text = JSON.stringify({ id, op, ...fields }) + "\n";
    if (Buffer.byteLength(text) > 65536) return Promise.reject(fault("INVALID_PARAM"));
    const { resolve, reject, promise } = Promise.withResolvers();
    const timer = setTimeout(
      () => fail("TIMEOUT", op),
      { devices: 5000, record: 120000, close: 120000, prepareMedia: 95000 }[op] ?? 2500,
    );
    requests.set(id, { op, timer, resolve, reject });
    child.stdin.write(text);
    return promise;
  }
  async function close() {
    if (stopping) return stopping;
    clearInterval(heartbeat);
    const response = rpc("close");
    stopping = (async () => {
      const final = await response.catch(() => null);
      child.stdin.end();
      if (takeover) {
        if (final?.restored !== true || final.state !== "idle") throw fault("INCOMPLETE_SESSION");
        const [exitCode] = await closed;
        if (exitCode !== 0) throw fault("INCOMPLETE_SESSION");
        return { exitCode, frame: final.frame, state: "idle", restored: true };
      }
      const kill = setTimeout(() => child.kill(), 3000);
      const [exitCode] = await closed;
      clearTimeout(kill);
      return { exitCode, frame: final?.frame, state: final?.state };
    })();
    return stopping;
  }
  function terminate() {
    clearInterval(heartbeat);
    clearTimeout(timeout);
    for (const item of requests.values()) clearTimeout(item.timer);
    requests.clear();
    try {
      child.stdin.destroy();
    } catch {
      /* 已关闭 */
    }
    try {
      if (child.exitCode === null) child.kill();
    } catch {
      /* 已退出 */
    }
    try {
      journal?.lost("DEVICE_LOST");
    } catch {
      /* 已失联 */
    }
  }
  function start(data) {
    if (
      journal ||
      data.snapshot.sessionId !== sessionId ||
      !launch.matches(data.snapshot) ||
      !Array.isArray(data.enabled) ||
      (short && !verifyShortPeriod(data.snapshot)) ||
      Boolean(data.snapshot.canRecord) !== !!recordDir
    )
      throw fault("INCOMPLETE_SESSION");
    journal = new PublishedSession(data.snapshot);
    report("ready");
    clearTimeout(timeout);
    heartbeat = setInterval(
      () => {
        if (refreshing || requests.size >= 28) return;
        refreshing = true;
        rpc("snapshot")
          .catch(() => {})
          .finally(() => {
            refreshing = false;
          });
      },
      inputId || playback || loopback ? 50 : 250,
    );
    async function move(redo) {
      const id = (redo ? "r_" : "u_") + randomBytes(10).toString("hex");
      const command = redo ? journal.redoCommand(id) : journal.undoCommand(id);
      if (!command) throw fault("REVISION_CONFLICT");
      try {
        const result = await rpc("command", { command });
        if (result.status === "rejected") journal.rejectMove(id);
        return result;
      } catch (error) {
        journal.rejectMove(id);
        throw error;
      }
    }
    ready.resolve({
      pid: child.pid,
      closed,
      close,
      terminate,
      // APO 接入状态随组件实际回写变化，能力按当前快照实时计算。
      capabilities: () => capabilitiesFor(dict, { enabled: data.enabled, snapshot: journal.snapshot() }),
      snapshot: () => ({ ...journal.snapshot(), ...(recordDir && { recordFreeBytes: recording.free() }) }),
      record: (command, signal, source) => {
        media.other(command?.requestId);
        return recording.record(command, signal, source);
      },
      media: media.media,
      subscribe: (after, send) => journal.subscribe(after, send),
      devices: async () => (await rpc("devices")).map((d) => ({ ...d, label: d.label ?? "" })),
      command: (command) => rpc("command", { command }),
      emergency: () => rpc("emergency"),
      // 仅用于用户明确确认后的紧急静音解除；普通命令、预设、助手和撤销路径永不调用。
      clearEmergencyMute: (confirm) => rpc("clearEmergencyMute", { confirm: confirm === true }),
      undo: () => move(false),
      redo: () => move(true),
    });
  }
  lines.on("line", (line) => {
    if (terminal) return;
    let source = "decode";
    try {
      const data = JSON.parse(line);
      if (data.event === "ready" || data.event === "applied") source = data.event;
      if (data.event === "ready") return start(data);
      if (data.event === "applied") return journal.applied(data.receipt);
      if (data.event === "recording") return journal.refresh(data.snapshot, true);
      if (data.event === "playback") return journal.refresh(data.snapshot, "playback");
      const pending = requests.get(data.id);
      if (!pending) throw fault("INCOMPLETE_SESSION");
      source = pending.op;
      const { result } = data;
      if (result.status !== "rejected") {
        if (pending.op === "snapshot") journal.refresh(result);
        if (pending.op === "emergency") journal.mute(result);
        if (pending.op === "close") journal.ended(result);
      }
      requests.delete(data.id);
      clearTimeout(pending.timer);
      if (pending.op !== "command" && result.status === "rejected") pending.reject(fault(result.reasonCode));
      else pending.resolve(result);
    } catch {
      fail("INCOMPLETE_SESSION", source);
    }
  });
  createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", (line) => {
    try {
      const code = JSON.parse(line).reasonCode;
      if (typeof code === "string" && /^[A-Z_]{2,32}$/.test(code)) reason = code;
    } catch {
      /* 非结构化诊断不转发给浏览器。 */
    }
  });
  child.stdin.on("error", () => fail("DEVICE_LOST", "stdin"));
  child.stdout.on("error", () => fail("DEVICE_LOST", "stdout"));
  closed.then(([code, signal]) => {
    report("exit", { exitCode: code, signal, reason });
    fail(reason ?? codes[code] ?? "DEVICE_LOST", "exit");
  });
  return ready.promise;
}
