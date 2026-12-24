// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4173/"}
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nativeClient } from "../../../src/app/live/nativeClient";
import type { NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import type { NativePlayback } from "../../../src/core/live/diagnosticsAdapters";
import { controls, defaults } from "../../../src/core/live/parameters";
import NativeConsole from "../../../src/ui/live/NativeConsole.vue";
import { mediaText as m } from "../../../src/ui/i18n/catalog/nativeMedia";
import { nativeText as n } from "../../../src/ui/i18n/catalog/native";

enableAutoUnmount(afterEach);
const empty: NativePlayback = {
  version: 1,
  source: "none",
  state: "empty",
  position: "0",
  duration: "0",
  loop: false,
  appliedFrame: "0",
  underruns: 0,
  outputSuppressed: true,
  error: null,
};
const song: NativePlayback = {
  ...empty,
  source: "demo",
  state: "playing",
  version: 2,
  duration: "96000",
  position: "24000",
  appliedFrame: "480",
};
const initial: NativeSnapshot = {
  sessionId: "live",
  epoch: 1,
  revision: 5,
  sequence: 1,
  frame: "480",
  rate: 48000,
  state: "running",
  recording: "off",
  emergency: false,
  channelId: "main",
  mode: "silence",
  outputId: "ab".repeat(32),
  inputId: null,
  callbacks: 20,
  periodFrames: 480,
  bufferFrames: 960,
  params: defaults(),
  canRecord: true,
  recordingVersion: 0,
  recordingInfo: null,
  recordFreeBytes: "20000000",
};
const caps = Object.fromEntries(
  controls.map(({ id, min, max }) => [
    id,
    {
      supported: true,
      backend: "native",
      authorization: "not-required",
      range: [min, max],
      reasonCode: null,
    },
  ]),
);
let state: NativeSnapshot;
let sessionOffline = false;
const sockets: Socket[] = [];
class Socket {
  constructor() {
    sockets.push(this);
  }
  close = vi.fn();
  onmessage?: (message: { data: string }) => void;
  notify() {
    this.onmessage?.({
      data: JSON.stringify({
        kind: "playback",
        sequence: state.sequence,
        epoch: state.epoch,
        revision: state.revision,
        frame: state.frame,
        payload: { position: "7" },
      }),
    });
  }
}
function update(p: NativePlayback) {
  state = { ...state, playback: p, sequence: state.sequence + 1, mode: p.state === "empty" ? "silence" : "playback" };
  delete state.levels;
  if (p.state !== "empty")
    state.levels = [
      [0.5, 0, 1, 1],
      [0.25, 0, 0.5, 0],
      [0, 0, 0, 0],
    ];
}
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
type Command = {
  requestId: string;
  operation: string;
  args: { source?: "file" | "demo"; position?: string; loop?: boolean; edits?: { param: string; value: number }[] };
};
function apply({ requestId, operation, args }: Command) {
  const receipt = { status: "applied", requestId, epoch: 1, revision: state.revision, appliedFrame: state.frame };
  if (operation === "applyTransaction") {
    const effectiveValues = Object.fromEntries(args.edits!.map(({ param, value }) => [param, value]));
    state = { ...state, revision: state.revision + 1, params: { ...state.params, ...effectiveValues } };
    return reply({ ...receipt, revision: state.revision, effectiveValues });
  }
  const p = state.playback!;
  const next: NativePlayback = { ...p, version: p.version + 1, appliedFrame: state.frame };
  switch (operation) {
    case "loadMedia":
      Object.assign(next, { source: args.source, state: "playing", duration: "96000", position: "0", loop: false });
      break;
    case "pauseMedia":
      next.state = "paused";
      break;
    case "playMedia":
      next.state = "playing";
      break;
    case "seekMedia":
      next.position = args.position!;
      break;
    case "loopMedia":
      next.loop = args.loop!;
      break;
    case "unloadMedia":
      Object.assign(next, { source: "none", state: "empty", duration: "0", position: "0", loop: false });
      break;
    default:
      throw Error(operation);
  }
  update(operation === "loadMedia" ? { ...next, position: "24000" } : next);
  return reply({ ...receipt, effectiveValues: { playback: next } });
}
const commands = vi.fn(async (c: Command) => apply(c));
const network = vi.fn(async (url: string, init: RequestInit) => {
  switch (new URL(url).pathname.replace("/api/live/v1", "")) {
    case "/authorize":
      return reply({ token: "mock", sessionId: "live", expiresIn: 60 });
    case "/sessions/live":
      if (sessionOffline) throw Error("offline");
      return reply(state);
    case "/devices":
      return reply([{ id: initial.outputId, label: "主扬声器", kind: "audiooutput" }]);
    case "/capabilities":
      return reply(caps);
    case "/commands":
      return commands(JSON.parse(String(init.body)) as Command);
    case "/emergency":
      state = { ...state, emergency: true };
      return reply({});
    case "/disconnect":
      return reply({});
    default:
      throw Error(url);
  }
});
const reads = () => network.mock.calls.filter(([url]) => url.endsWith("/sessions/live")).length;
const audio = vi.fn();
const mic = vi.fn();
const meta = document.createElement("meta");
let client: ReturnType<typeof nativeClient>;
beforeEach(() => {
  sessionOffline = false;
  state = { ...initial, playback: empty };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubGlobal("fetch", network);
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("AudioContext", audio);
  vi.stubGlobal("Audio", audio);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: mic } });
  meta.name = "audiolens-native";
  meta.content = "1";
  document.head.append(meta);
  client = nativeClient();
});
afterEach(() => {
  client.close();
  sockets.length = 0;
  meta.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const byId = (id: string) => `[data-testid="${id}"]`;
async function open() {
  const ui = mount(NativeConsole);
  const get = (id: string) => ui.get(byId(id));
  const click = async (id: string) => {
    await get(id).trigger("click");
    await flushPromises();
  };
  await click("mode-native");
  await click("native-authorize");
  return { ui, get, click };
}
it("仅用户点击发起播放，读取真实进度、三路表头，并在卸载后允许返回工作室", async () => {
  const { ui, get, click } = await open();
  expect(commands).not.toHaveBeenCalled();
  expect(get("native-media").text()).toContain(m.suppressed);
  expect(get("native-active-output").text()).toContain("主扬声器");
  expect(get("native-media-play").attributes("disabled")).toBeDefined();
  await click("native-media-demo");
  expect(commands).toHaveBeenCalledWith({
    version: 1,
    requestId: expect.stringMatching(/^[A-F0-9]{32}$/),
    sessionId: "live",
    epoch: 1,
    baseRevision: 5,
    operation: "loadMedia",
    args: { source: "demo", playbackVersion: 1 },
  });
  expect(get("native-media-state").text()).toBe(m.states.playing);
  expect(get("native-media").text()).toContain("00:00:00.500 / 总时长 00:00:02.000");
  expect(ui.text()).toContain(n.record.source.playback);
  for (const rms of ["-6.0", "-12.0", "−∞"]) expect(get("native-media").text()).toContain(`RMS ${rms} dBFS`);
  expect(get("live-back").attributes("disabled")).toBeDefined();
  await click("native-media-pause");
  expect(get("native-media-state").text()).toBe(m.states.paused);
  await get("native-media-seek").setValue("48000");
  await flushPromises();
  expect(state.playback).toMatchObject({ position: "48000", state: "paused" });
  await click("native-media-loop");
  expect(get("native-media-loop").attributes("aria-pressed")).toBe("true");
  await click("native-media-play");
  await click("native-media-file");
  expect(commands.mock.calls.at(-1)?.[0].args).toEqual({ source: "file", playbackVersion: 6 });
  expect(get("native-media").text()).toContain(m.sources.file);
  expect(get("native-media").find("input[type=file],audio,video").exists()).toBe(false);
  expect(get("native-media").text()).not.toContain(m.unconfirmed);
  await click("native-media-unload");
  expect(get("native-media-state").text()).toBe(m.states.empty);
  expect(get("live-back").attributes("disabled")).toBeUndefined();
  expect(commands).toHaveBeenCalledTimes(7);
  expect(audio).not.toHaveBeenCalled();
  expect(mic).not.toHaveBeenCalled();
});
it("同一参数事务实现音色、单项复位、原声旁路和预设", async () => {
  update(song);
  const { get, ui } = await open();
  for (const id of ["speech", "bass", "treble", "width"]) expect(ui.findAll(byId(`live-${id}`))).toHaveLength(1);
  await get("live-bass").setValue("3");
  await flushPromises();
  expect(commands.mock.calls[0]?.[0].args.edits).toEqual([{ channelId: "main", param: "bass", value: 3 }]);
  await get("native-media").get('[aria-label="复位低音更足"]').trigger("click");
  await flushPromises();
  expect(state.params.bass).toBe(0);
  await get("native-media")
    .findAll("button")
    .find((el) => el.text() === "旁路增强")!
    .trigger("click");
  await flushPromises();
  expect(get("native-media").text()).toContain(m.original);
  await get("native-presets").get("select").setValue("pop");
  await flushPromises();
  expect(state.params).toMatchObject({ bass: 1.5, speech: 2.5, bypass: 0, "input.gainDb": -4.2, "g10.1": 1.5 });
  expect(commands).toHaveBeenCalledTimes(4);
});
it("事件只触发回读，100 ms 轮询不推算，不接受回退的播放版本", async () => {
  await client.authorize();
  await vi.advanceTimersByTimeAsync(100);
  expect(reads()).toBe(1);
  update(song);
  sockets.at(-1)!.notify();
  await flushPromises();
  expect(client.snapshot.value?.playback).toEqual(song);
  update({ ...song, position: "48000" });
  await vi.advanceTimersByTimeAsync(99);
  expect(reads()).toBe(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(reads()).toBe(3);
  expect(client.snapshot.value?.playback?.position).toBe("48000");
  update(empty);
  await vi.advanceTimersByTimeAsync(100);
  expect(client.snapshot.value?.mode).toBe("playback");
  update({ ...empty, version: 3 });
  await vi.advanceTimersByTimeAsync(100);
  expect(client.snapshot.value?.mode).toBe("silence");
  await vi.advanceTimersByTimeAsync(500);
  expect(reads()).toBe(5);
  expect(commands).not.toHaveBeenCalled();
});
it("文件选择期间锁定交接与开始录音，紧急静音走独立请求，失败不重发", async () => {
  let reject!: (e: Error) => void;
  commands.mockImplementationOnce(
    () =>
      new Promise((_, fail) => {
        reject = fail;
      }),
  );
  const { get, click, ui } = await open();
  await click("native-media-file");
  for (const id of ["live-back", "native-startRecording", "native-media-demo"])
    expect(get(id).attributes("disabled")).toBeDefined();
  await click("native-emergency");
  expect(state.emergency).toBe(true);
  reject(Error("cancelled"));
  await flushPromises();
  await vi.advanceTimersByTimeAsync(2100);
  expect(ui.text()).toContain(m.unconfirmed);
  expect(commands).toHaveBeenCalledOnce();
});
it("旧版宿主不渲染播放入口，断开播放控制后仍须确认已停流", async () => {
  state = initial;
  const { ui, get } = await open();
  expect(ui.find(byId("native-media")).exists()).toBe(false);
  update(song);
  state = { ...state, epoch: 2 };
  sockets.at(-1)!.notify();
  await flushPromises();
  expect(get("native-media").text()).toContain("RMS");
  sessionOffline = true;
  await vi.advanceTimersByTimeAsync(499);
  expect(get("native-media").text()).toContain("RMS");
  await vi.advanceTimersByTimeAsync(1);
  expect(get("native-media").text()).not.toContain("RMS");
  await ui
    .findAll("button")
    .find((el) => el.text() === n.disconnect)!
    .trigger("click");
  expect(get("live-back").attributes("disabled")).toBeDefined();
  await get("native-take-confirm").setValue(true);
  expect(get("live-back").attributes("disabled")).toBeUndefined();
});
it("无效回执仅回读，关闭后旧请求不得覆盖新会话或重复提交", async () => {
  await client.authorize();
  const load = { operation: "loadMedia", source: "demo" } as const;
  commands.mockImplementationOnce(async () => reply({ status: "applied" }));
  await client.media(load);
  expect(client.mediaError.value).toBe("UNCONFIRMED");
  expect(client.snapshot.value?.playback).toEqual(empty);
  expect(reads()).toBe(2);
  let complete!: (response: Response) => void;
  commands.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        complete = resolve;
      }),
  );
  const late = client.media(load);
  await client.media(load);
  client.close();
  await client.authorize();
  complete(reply({}, 202));
  await late;
  expect(client.mediaPending.value).toBeUndefined();
  expect(client.mediaError.value).toBe("");
  expect(commands).toHaveBeenCalledTimes(2);
  expect(reads()).toBe(3);
});
