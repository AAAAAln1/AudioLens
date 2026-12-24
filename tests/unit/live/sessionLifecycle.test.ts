import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveSession } from "../../../src/app/live/session";
import { calibrate } from "../../../src/app/live/output";
import { errorName } from "../../../src/app/live/sources";
import { defaults } from "../../../src/core/live/parameters";
import { Transactions, type Command } from "../../../src/core/live/protocol";
import type { Take } from "../../../src/core/live/segments";

vi.mock("../../../src/app/sample-loader", () => ({ loadSampleAsset: () => new File([], "demo") }));

// 仅替换浏览器端口。WebGraph 仍校验本地 WASM 摘要并调用同版内核预检场景。
const binary = readFileSync("src/workers/live/audiolens_live.wasm");
const local = vi.fn(() => new Response(binary));
const link = () => ({ connect: vi.fn(), disconnect: vi.fn() });
class Context {
  sampleRate = 48000;
  currentTime = 1;
  state = "running";
  audioWorklet = { addModule: vi.fn() };
  resume = vi.fn();
  close = vi.fn(() => (this.state = "closed"));
  createGain = () => ({
    ...link(),
    gain: { cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
  });
  createMediaStreamSource = link;
  createMediaElementSource = link;
  sinkId = "";
  async setSinkId(id: string) {
    this.sinkId = id;
  }
}
class Media extends EventTarget {
  paused = true;
  onloadeddata!: () => void;
  set src(url: string) {
    if (!url.startsWith("blob:")) throw Error("INVALID_PARAM");
    queueMicrotask(this.onloadeddata);
  }
  play() {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
  }
  pause() {
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
  removeAttribute = vi.fn();
  load = vi.fn();
}
function stream() {
  const audio = { stop: vi.fn(), getSettings: () => ({}), onended: null as null | (() => void) };
  const video = { stop: vi.fn(), getSettings: () => ({ displaySurface: "browser" }) };
  return {
    audio,
    video,
    getTracks: () => [audio, video],
    getAudioTracks: () => [audio],
    getVideoTracks: () => [video],
  };
}
const devices = {
  getUserMedia: vi.fn(stream),
  getDisplayMedia: vi.fn(async () => stream()),
  enumerateDevices: vi.fn(),
};
type Message = { id: number; kind: string; index: number; take?: Take };
let session: LiveSession, worker: Analyzer, port: Port;
class Analyzer {
  constructor() {
    installAnalyzer(this);
  }
  terminate = vi.fn();
  onmessage!: (event: { data: unknown }) => void;
  emit(data: unknown) {
    this.onmessage({ data });
  }
  take!: Take;
  postMessage = vi.fn((msg: Message) => {
    if (msg.take) this.take = msg.take;
    if (msg.id) this.emit({ id: msg.id });
  });
}
function installAnalyzer(value: Analyzer) {
  worker = value;
}
class Port {
  onmessage!: (event: { data: unknown }) => void;
  close = vi.fn();
  frame = "9007199254740993";
  status: Take["status"] = "complete";
  postMessage = vi.fn((msg: Message | null) => {
    if (msg?.kind === "record") {
      const take = msg.index === 2 ? { ...worker.take, status: this.status } : undefined;
      worker.emit({ id: msg.id, take });
    } else this.onmessage({ data: msg ? { ...msg, frame: this.frame, ok: true } : "ready" });
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("navigator", { mediaDevices: devices, storage: { getDirectory: vi.fn() } });
  vi.stubGlobal("fetch", local);
  vi.stubGlobal("Audio", Media);
  vi.stubGlobal("AudioContext", Context);
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal("MessageChannel", class {});
  vi.stubGlobal("Worker", Analyzer);
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      port = (port = new Port());
      connect = vi.fn();
      disconnect = vi.fn();
    },
  );
  session = new LiveSession();
});
afterEach(async () => {
  try {
    await session.close();
    vi.advanceTimersByTime(25);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  }
});
const scene = () => Array.from({ length: 4 }, (_, i) => ({ ...defaults(), level: -i - 1 }));
const context = () => session.graph!.context as unknown as Context;
function command() {
  const { sessionId, epoch, revision } = session.getSnapshot();
  const tx = new Transactions(sessionId, epoch, 48000, "input1");
  tx.revision = revision;
  return tx.command({ mute: 1 }, "request-1");
}
// 暂扣单条回执，允许并发的停止、摘除和紧急静音独立完成。
function hold() {
  const send = port.postMessage.getMockImplementation()!;
  let release!: () => void;
  port.postMessage.mockImplementationOnce((msg) => {
    release = () => send(msg);
  });
  return () => release();
}

it("T13 空闲探测不加载资源，合并启动并在关闭后屏蔽旧图事件", async () => {
  const states: string[] = [];
  const off = session.subscribe((s) => states.push(s.state));
  expect(Object.values(session.capabilities()).every((c) => c.supported)).toBe(true);
  expect(local).not.toHaveBeenCalled();
  expect(devices.getUserMedia).not.toHaveBeenCalled();
  await Promise.all([session.open(), session.open()]);
  expect(states).toEqual(["preparing", "ready"]);
  expect(local).toHaveBeenCalledTimes(1);
  await session.open();
  expect(context().resume).toHaveBeenCalledTimes(2);
  const stale = worker;
  const closing = session.close();
  await Promise.all([session.close(), expect(session.open()).rejects.toThrow("DEVICE_BUSY"), closing]);
  off();
  await session.open();
  stale.emit({ kind: "reading", reading: { frame: 3 }, recorded: 6 });
  stale.emit({ kind: "error", code: "OVERLOAD" });
  expect(session).toMatchObject({ state: "ready", reading: null, recorded: 0, error: "" });
  expect(states).toEqual(["preparing", "ready", "stopping", "idle"]);
});

it("F02 摘要错误释放共享轨并允许重开，取消启动不复活旧图", async () => {
  const tab = stream();
  devices.getDisplayMedia.mockResolvedValueOnce(tab);
  local.mockReturnValueOnce(new Response("damaged"));
  await expect(session.load("tab")).rejects.toThrow("INVALID_PARAM");
  expect(session).toMatchObject({ state: "faulted", graph: null });
  for (const t of tab.getTracks()) expect(t.stop).toHaveBeenCalledOnce();
  const opening = session.open();
  await session.close();
  await expect(opening).rejects.toThrow("DEVICE_LOST");
  expect(session.state).toBe("idle");
  await session.open();
  expect(session.state).toBe("ready");
});

it.each([
  ["NotAllowedError", "PERMISSION_DENIED"],
  ["NotFoundError", "DEVICE_LOST"],
  ["NotReadableError", "DEVICE_BUSY"],
])("F06 %s 后演示无需再次申请麦克风", async (name, code) => {
  devices.getUserMedia.mockImplementationOnce(() => {
    throw new DOMException("", name);
  });
  await expect(session.load("mic", undefined, "usb").catch(errorName)).resolves.toBe(code);
  expect(session.mask).toBe(0);
  await session.load("demo");
  expect(session.current?.media?.loop).toBe(true);
  expect(devices.getUserMedia).toHaveBeenCalledTimes(1);
});

it("F06 切源失败保留旧路，成功交叉淡化并隔离旧播放事件", async () => {
  await session.load("demo");
  await session.apply({ mute: 1 });
  const old = session.current!,
    before = session.getSnapshot();
  await expect(session.load("file")).rejects.toThrow("INVALID_PARAM");
  expect(session.getSnapshot()).toEqual(before);
  expect(session.current).toBe(old);
  old.media!.pause();
  expect(worker.postMessage).toHaveBeenLastCalledWith({ kind: "paused", step: 1 });
  await session.load("file", new File([], "local"));
  expect(old.gain.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0, 1.02);
  expect(session.current!.gain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 1.02);
  expect(session.history).toEqual([]);
  expect(session.getSnapshot()).toMatchObject({ epoch: before.epoch + 1, revision: 0, params: { mute: 1 } });
  worker.postMessage.mockClear();
  old.media!.play();
  vi.advanceTimersByTime(24);
  expect(old.gain.disconnect).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(old.gain.disconnect).toHaveBeenCalledOnce();
  expect(worker.postMessage).not.toHaveBeenCalled();
});

it("F06 等待共享时关闭，迟到的音视频轨均释放", async () => {
  await session.open();
  const tab = stream();
  let grant!: () => void;
  devices.getDisplayMedia.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        grant = () => resolve(tab);
      }),
  );
  const loading = session.load("tab");
  await session.close();
  grant();
  await expect(loading).rejects.toThrow("DEVICE_LOST");
  for (const t of tab.getTracks()) expect(t.stop).toHaveBeenCalledOnce();
});

it("F06 在途切源排斥重复打开与场景，取消后释放迟到设备", async () => {
  await session.load("demo");
  let grant!: () => void, started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const mic = stream();
  vi.spyOn(navigator.mediaDevices, "getUserMedia").mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        grant = () => resolve(mic as unknown as MediaStream);
        started();
      }),
  );
  const pending = session.load("mic");
  await waiting;
  await expect(session.load("demo")).rejects.toThrow("DEVICE_BUSY");
  await expect(session.applyScene(scene())).rejects.toThrow("DEVICE_LOST");
  await session.close();
  grant();
  await expect(pending).rejects.toThrow();
  expect(mic.audio.stop).toHaveBeenCalled();
  expect(session.mask).toBe(0);
});

it("F01 真实版本、请求重放、整批拒绝与无损帧号", async () => {
  await session.load("mic");
  const c = command();
  port.postMessage.mockClear();
  const receipt = await session.applyTransaction(c);
  expect(receipt).toMatchObject({ revision: 1, appliedFrame: "9007199254740993", effectiveValues: { mute: 1 } });
  expect(await session.applyTransaction(structuredClone(c))).toEqual(receipt);
  const before = session.getSnapshot();
  const edit = c.args.edits[0]!;
  for (const change of [
    { version: 2 },
    { args: { edits: [{ ...edit, value: 0 }] } },
    { args: { edits: [edit, edit] } },
    { args: { edits: [edit, { ...edit, param: "pan", value: 2 }] } },
  ]) {
    await expect(session.applyTransaction({ ...c, ...change } as Command)).rejects.toThrow("INVALID_PARAM");
  }
  for (const change of [{ baseRevision: 0 }, { epoch: c.epoch - 1 }, { sessionId: "other" }]) {
    await expect(session.applyTransaction({ ...command(), requestId: "next", ...change })).rejects.toThrow(
      "REVISION_CONFLICT",
    );
  }
  expect(port.postMessage).toHaveBeenCalledOnce();
  port.frame = "9007199254740992";
  await expect(session.apply({ pan: 1 })).rejects.toThrow("REVISION_CONFLICT");
  expect(session.getSnapshot()).toEqual(before);
  expect(session.history).toEqual([]);
});

it.each(["scene", "transaction"])("F01 %s 等待块边界时互斥，摘除后丢弃回执", async (kind) => {
  await session.load("mic");
  const release = hold();
  const pending = kind === "scene" ? session.applyScene(scene()) : session.apply({ mute: 1 });
  for (const p of [session.apply({ pan: 1 }), session.sink("usb"), session.applyScene(scene())])
    await expect(p).rejects.toThrow("REVISION_CONFLICT");
  await session.detach(0);
  release();
  await expect(pending).rejects.toThrow("REVISION_CONFLICT");
  expect(session.getSnapshot()).toMatchObject({ revision: 0, state: "ready", params: defaults() });
  expect(session.history).toEqual([]);
});

it("F15 静音先锁定，跨通道撤销重做与整图提交不解锁", async () => {
  await session.panic(true);
  await session.load("mic");
  expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: "emergency", index: 1 }));
  await expect(session.monitor(0)).rejects.toThrow("INVALID_PARAM");
  await session.apply({ bypass: 1, mute: 1 });
  await session.select(3);
  await session.undo();
  expect(session.selected).toBe(0);
  expect(session.params).toMatchObject({ mute: 0, bypass: 0 });
  await session.undo(true);
  expect(session.params).toMatchObject({ mute: 1, bypass: 1 });
  const bad = scene();
  Object.assign(bad[3]!, { duck: 1, side: 1 });
  await expect(session.applyScene(bad)).rejects.toThrow("ROUTE_CYCLE");
  await expect(session.applyScene([])).rejects.toThrow("INVALID_PARAM");
  await session.applyScene(scene());
  await session.undo();
  expect(session.channel(3).level).toBe(0);
  await session.undo(true);
  expect(session.channel(3).level).toBe(-4);
  expect(session.emergency).toBe(true);
  const release = hold(),
    unlocking = session.panic(false);
  expect(session.emergency).toBe(true);
  release();
  await unlocking;
  await session.monitor(2);
  expect(session.listening).toBe(2);
});

it("F25 多路录制保留监听作用域，暂停续录，重复停止只封存一次", async () => {
  await session.load("mic");
  await session.select(3);
  await session.load("tab");
  expect(session.capabilities().tab.authorization).toBe("granted");
  expect(session.capabilities().microphone.authorization).toBe("granted");
  await session.sink("usb");
  const patch = { ...defaults(), "input.gainDb": -3 };
  await calibrate(session, patch);
  const states: string[] = [];
  session.subscribe((s) => states.push(s.recording));
  const start = session.startRecording();
  expect(session.recording).toBe("arming");
  await expect(session.startRecording()).rejects.toThrow("DEVICE_BUSY");
  await start;
  const take = worker.take;
  expect(take).toMatchObject({
    version: 2,
    rate: 48000,
    mask: 9,
    epoch: session.getSnapshot().epoch,
    monitor: { scope: "headphones", params: patch },
  });
  expect(take.tracks.map((t) => t.tap)).toEqual([0, 3, 4, 5]);
  expect(take.initial[3]!["input.gainDb"]).toBe(0);
  for (const action of [
    () => session.detach(0),
    () => session.load("mic"),
    () => session.sink("b"),
    () => calibrate(session, patch),
  ])
    await expect(action()).rejects.toThrow("DEVICE_BUSY");
  await expect(session.remove(take)).rejects.toThrow("INVALID_PARAM");
  await session.pauseRecording();
  await session.pauseRecording();
  const release = hold(),
    stop = session.stopRecording();
  await session.stopRecording();
  expect(session.recording).toBe("finalizing");
  release();
  await stop;
  expect(states).toEqual(["arming", "active", "paused", "active", "finalizing", "off"]);
  expect(session.recentTakeId).toBe(take.id);
  expect(session.saved?.status).toBe("complete");
  expect(port.postMessage.mock.calls.flatMap(([m]) => (m?.kind === "record" ? [m.index] : []))).toEqual([1, 0, 1, 2]);
});

it.each([true, false])("F25 断线停止录制且保留独立通道，暂停=%s", async (paused) => {
  const mic = stream();
  devices.getUserMedia.mockReturnValueOnce(mic);
  await session.load("mic");
  await session.select(1);
  await session.load("demo");
  await session.monitor(1);
  await session.startRecording();
  if (paused) await session.pauseRecording();
  worker.emit({ kind: "reading", reading: { frame: 812 }, recorded: 420 });
  expect(session.recorded).toBe(420);
  const detached = new Promise<void>((resolve) =>
    session.subscribe((s) => {
      if (s.epoch === 4) resolve();
    }),
  );
  const ended = mic.audio.onended!;
  ended();
  await detached;
  expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: "device", step: 812 }));
  expect(session).toMatchObject({
    state: "degraded",
    error: "DEVICE_LOST",
    mask: 2,
    recording: "off",
    reading: null,
    listening: -1,
  });
  ended();
  expect(mic.audio.stop).toHaveBeenCalledOnce();
  await session.select(0);
  await session.load("demo");
  expect(session.state).toBe("running");
});

it("F25 预备失败可重试，封存不完整或过载进入可恢复状态", async () => {
  await session.load("demo");
  worker.postMessage.mockImplementationOnce(() => worker.emit({ kind: "error", code: "STORAGE_FULL" }));
  await expect(session.startRecording()).rejects.toThrow("STORAGE_FULL");
  expect(session.recording).toBe("off");
  await session.startRecording();
  port.status = "incomplete";
  await session.stopRecording();
  expect(session).toMatchObject({ recording: "recoverable", recentTakeId: "" });
  worker.emit({ kind: "error", code: "OVERLOAD" });
  expect(session).toMatchObject({ state: "faulted", listening: -1, recording: "recoverable" });
});

it("F25 停止写盘超时仍释放图和设备", async () => {
  await session.load("mic");
  await session.startRecording();
  hold();
  const failed = expect(session.close()).rejects.toThrow("WRITE_STALL");
  await vi.advanceTimersByTimeAsync(15000);
  await failed;
  expect(session).toMatchObject({ state: "idle", mask: 0, recording: "off", graph: null });
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it("F15 输出切换复位设备 EQ，同端点幂等，校准期间失联清除补偿", async () => {
  await session.load("demo");
  await session.apply({ "g10.1": 2, pan: 1 });
  await session.sink("usb");
  expect(session.params).toMatchObject({ "g10.1": 0, pan: 1 });
  expect(session.history).toEqual([]);
  const before = session.getSnapshot();
  await session.sink("usb");
  expect(session.getSnapshot()).toEqual(before);
  await expect(calibrate(session, { ...defaults(), "g10.1": 6 })).rejects.toThrow("OVERLOAD");
  await session.monitor(0);
  const release = hold(),
    pending = calibrate(session, defaults());
  context().sinkId = "lost";
  release();
  await expect(pending).rejects.toThrow("DEVICE_LOST");
  expect(session.listening).toBe(-1);
  expect(session.graph!.calibration).toBeNull();
  await expect(calibrate(session, defaults())).rejects.toThrow("DEVICE_LOST");
  await session.apply({ "g31.1": 2 });
  await session.close();
  expect(session.params["g31.1"]).toBe(0);
  expect(session.output).toBe("");
});

it.each(["ok", "wrong", "error"])("F15 输出回读不符，回滚 %s", async (mode) => {
  await session.load("demo");
  await session.sink("a");
  const ctx = context();
  const set = vi.spyOn(ctx, "setSinkId").mockImplementationOnce(async () => {
    ctx.sinkId = "unexpected";
  });
  if (mode === "wrong") set.mockResolvedValueOnce(undefined);
  if (mode === "error") set.mockRejectedValueOnce(Error("DEVICE_BUSY"));
  await expect(session.sink("b")).rejects.toThrow("DEVICE_LOST");
  expect(set.mock.calls).toEqual([["b"], ["a"]]);
  if (mode === "ok") {
    expect(ctx.sinkId).toBe("a");
    expect(session).toMatchObject({ state: "running", output: "a" });
  } else expect(session).toMatchObject({ state: "idle", graph: null, output: "" });
});
