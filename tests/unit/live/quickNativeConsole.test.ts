// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4173/"}
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import type { NativeDevice } from "../../../src/app/live/nativeSources";
import { controls, defaults } from "../../../src/core/live/parameters";
import { nativeText as n } from "../../../src/ui/i18n/catalog/native";
import { systemSourcesText as sources } from "../../../src/ui/i18n/catalog/systemSources";
import NativeConsole from "../../../src/ui/live/NativeConsole.vue";

const api = `${location.origin}/api/live/v1`;
const speaker = "a".repeat(64);
const phones = "b".repeat(64);
const mic = "c".repeat(64);
const probe = { supported: true, mix: { rate: 48000, channels: 2, float32: true, bits: 32 } };
const devices: NativeDevice[] = [
  { id: phones, kind: "audiooutput", label: "有线耳机", roles: ["console"], probe },
  { id: speaker, kind: "audiooutput", label: "桌面音箱", roles: ["multimedia"], probe },
  { id: mic, kind: "audioinput", label: "会议麦克风", roles: ["multimedia"], probe },
];
const caps = Object.fromEntries(
  controls.map(({ id, min, max }) => [
    id,
    { supported: true, backend: "native", authorization: "granted", range: [min, max], reasonCode: null },
  ]),
);
const lease = { sessionId: "live", token: "fixture-one", expiresIn: 300 };
const takeId = `take-${"d".repeat(32)}`;
const route = { kind: "loopback", inputId: speaker, outputId: null, micId: null, micGainDb: 0 };

// 独立于前端请求构造宿主快照，避免把错误的选路原样回显成成功。
function snapshot(overrides: Partial<NativeSnapshot> = {}): NativeSnapshot {
  return {
    sessionId: lease.sessionId,
    epoch: 2,
    revision: 5,
    sequence: 7,
    frame: "4800",
    rate: 48000,
    state: "running",
    recording: "off",
    recordingVersion: 0,
    recordingInfo: null,
    recordFreeBytes: "20000000",
    canRecord: true,
    emergency: false,
    channelId: "main",
    mode: "loopback",
    inputId: speaker,
    inputRate: 48000,
    inputChannels: 2,
    inputPeriodFrames: 480,
    outputId: speaker,
    outputSuppressed: true,
    micId: null,
    micGainDb: 0,
    callbacks: 10,
    periodFrames: 480,
    bufferFrames: 960,
    params: defaults(),
    levels: [
      [0.1, 0.2, 0.25, 0.5],
      [0.1, 0, 0.25, 0],
      [0, 0, 0, 0],
    ],
    ...overrides,
  };
}

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const authorize = vi.fn(async () => reply(lease));
const renew = vi.fn(async () => reply({ ...lease, token: "fixture-two" }));
const stop = vi.fn(async () => reply({ state: "idle" }));
const command = vi.fn<() => Promise<Response>>();
const blocked = vi.fn(() => {
  throw Error("禁止访问浏览器音频和设备");
});
let state: NativeSnapshot;
let offline: boolean;
const sockets: Socket[] = [];
class Socket {
  constructor(readonly url: string) {
    sockets.push(this);
  }
  onopen?: () => void;
  close = vi.fn();
  send = vi.fn();
}
const network = vi.fn(async (url: string, init: RequestInit) => {
  switch (url) {
    case `${api}/sources`:
      return reply(devices);
    case `${api}/authorize`:
      return authorize();
    case `${api}/sessions/live`:
      if (offline) throw Error("offline");
      return reply(state);
    case `${api}/devices`:
      return reply(devices.map(({ kind, id }) => ({ kind, id, label: id })));
    case `${api}/capabilities`:
      return reply(caps);
    case `${api}/commands`:
      return command();
    case `${api}/emergency`:
      state = { ...state, emergency: true, sequence: state.sequence + 1 };
      return reply({});
    case `${api}/renew`:
      return renew();
    case `${api}/stop`:
      return stop();
    case `${api}/disconnect`:
      return reply({});
    default:
      throw Error(`未配置的宿主请求 ${url} ${init.method}`);
  }
});
const calls = (path: string) => network.mock.calls.filter(([url]) => url === api + path).map(([, init]) => init);
const body = (path: string) => JSON.parse(String(calls(path).at(-1)?.body));
const authHeader = (path: string) => new Headers(calls(path).at(-1)?.headers).get("Authorization");

// 手动放行一次请求，模拟等待窗口确认、迟到的响应和写操作互锁。
function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function holdCommand() {
  const pending = deferred();
  command.mockReturnValueOnce(pending.promise);
  return (effectiveValues: object, revision: number, recordingVersion?: number) => {
    pending.resolve(
      reply({
        status: "applied",
        requestId: body("/commands").requestId,
        epoch: 2,
        revision,
        appliedFrame: "4800",
        effectiveValues,
        recordingVersion,
      }),
    );
    return flushPromises();
  };
}

const tags = ["audiolens-native", "audiolens-quick"].map((name) =>
  Object.assign(document.createElement("meta"), { name, content: "1" }),
);
let unmount: (() => void) | undefined;
beforeEach(() => {
  state = snapshot();
  offline = false;
  document.head.append(...tags);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.stubGlobal("fetch", network);
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("Audio", blocked);
  vi.stubGlobal("AudioContext", blocked);
  vi.stubGlobal("navigator", {
    mediaDevices: { enumerateDevices: blocked, getUserMedia: blocked, getDisplayMedia: blocked },
  });
});
afterEach(() => {
  unmount?.();
  unmount = undefined;
  tags.forEach((tag) => tag.remove());
  sockets.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  expect(blocked).not.toHaveBeenCalled();
  vi.clearAllMocks();
});

async function open() {
  const ui = mount(NativeConsole, { attachTo: document.body });
  unmount = () => ui.unmount();
  await flushPromises();
  const selector = (id: string) => `[data-testid="${id}"]`;
  const get = (id: string) => ui.get(selector(id));
  const has = (id: string) => ui.find(selector(id)).exists();
  const disabled = (id: string) => get(id).attributes("disabled") !== undefined;
  const click = async (id: string) => {
    await get(id).trigger("click");
    await flushPromises();
  };
  const button = (text: string) => ui.findAll("button").find((b) => b.text() === text)!;
  return { ui, get, has, disabled, click, button };
}

it("同源读取音源，点击才启动，等待期间不显示核对码，取消后忽略迟到的授权", async () => {
  const pending = deferred();
  authorize.mockReturnValueOnce(pending.promise);
  const { ui, get, has, click, button, disabled } = await open();
  expect(network).toHaveBeenCalledOnce();
  expect(calls("/sources")[0]).toMatchObject({ method: "POST", mode: "same-origin", credentials: "omit", body: "{}" });
  expect(ui.get("h1").text()).toBe(n.quick.title);
  expect(has("mode-native") || has("native-authorize")).toBe(false);
  expect((get("system-source").element as HTMLSelectElement).value).toBe(speaker);
  await click("system-start");
  const request = body("/authorize");
  expect(request).toEqual({ challenge: expect.stringMatching(/^[A-F0-9]{8}$/), route });
  expect(ui.text()).toContain(n.quick.waiting);
  expect(ui.text()).not.toContain(request.challenge);
  expect(has("native-challenge")).toBe(false);
  expect(ui.find('input[type="text"],input[type="password"]').exists()).toBe(false);
  expect(disabled("system-start") && disabled("live-back")).toBe(true);
  await button(n.cancel).trigger("click");
  expect(calls("/authorize")[0]?.signal?.aborted).toBe(true);
  pending.resolve(reply(lease));
  await flushPromises();
  expect(calls("/sessions/live")).toHaveLength(0);
  expect(disabled("system-start")).toBe(false);
  await click("mode-web");
  expect(ui.emitted("web")).toEqual([[]]);
});

it("进阶调音六个模块按回执更新，切换详情和返回不产生额外音频操作", async () => {
  const { ui, get, click, button } = await open();
  await click("system-start");
  const advanced = get("native-advanced");
  expect(advanced.findAll(".tuning-module")).toHaveLength(6);
  expect(advanced.text()).toContain("0 / 6 已调整");
  expect(get("tuning-module-2").text()).toContain("10 段 · 平直");
  const receive = holdCommand();
  await click("native-preset-quick-film");
  expect(get("tuning-module-5").text()).toContain("压缩关闭");
  const edits = body("/commands").args.edits as { param: string; value: number }[];
  await receive(Object.fromEntries(edits.map(({ param, value }) => [param, value])), 6);
  expect(advanced.text()).toContain("2 / 6 已调整");
  expect(get("tuning-module-1").text()).toContain("输入 0 dB");
  expect(get("tuning-module-2").text()).toContain("10 段 · 已调节");
  expect(get("tuning-module-5").text()).toContain("阈值 -14 dBFS");
  await click("tuning-module-4");
  expect(get("live-noise").exists()).toBe(true);
  await button("下一组").trigger("click");
  expect(get("live-threshold").exists()).toBe(true);
  await button("收起").trigger("click");
  expect(document.activeElement).toBe(get("tuning-module-5").element);
  await button("设备与诊断").trigger("click");
  expect(get("native-diagnostics").exists()).toBe(true);
  await ui.get("#lv-level-detail").trigger("keydown.esc");
  expect(ui.find("#lv-level-detail").exists()).toBe(false);
  expect(command).toHaveBeenCalledOnce();
});

it.each([
  [1, "input.gainDb", -3, -4],
  [2, "g10.1", 2, 3],
  [3, "p0.db", 1, 1.5],
  [4, "noise", 3, 4],
  [5, "threshold", -25, -28],
  [6, "pan", 0.12, 0.27],
] as const)("进阶模块 %i 拖动 %s 时连续回读且不会重建滑块", async (index, id, first, last) => {
  const { ui, click } = await open();
  await click("system-start");
  await click(`tuning-module-${index}`);
  const control = () => ui.get<HTMLInputElement>(`#lv-level-detail [data-testid="live-${id}"]`);
  const slider = control();
  if (id === "p0.db") expect(slider.attributes("aria-valuetext")).toContain("该频段未开启");
  if (id === "threshold") {
    expect(slider.attributes("aria-valuetext")).toContain("动态压缩未开启");
    expect(ui.get("#lv-level-detail").text()).toContain("音量更稳未开启");
  }
  const receive = holdCommand();
  slider.element.valueAsNumber = first;
  await slider.trigger("input");
  await vi.advanceTimersByTimeAsync(20);
  expect(body("/commands").args.edits).toEqual([{ channelId: "main", param: id, value: first }]);
  expect(control().element).toBe(slider.element);
  expect(slider.element.disabled).toBe(false);
  slider.element.valueAsNumber = last;
  await slider.trigger("input");
  expect(slider.element.closest("label")?.querySelector("output")?.textContent).toContain(String(last));
  await slider.trigger("change");
  const complete = holdCommand();
  await receive({ [id]: first }, 6);
  expect(body("/commands").args.edits).toEqual([{ channelId: "main", param: id, value: last }]);
  await complete({ [id]: last }, 7);
  expect(control().element).toBe(slider.element);
  expect(slider.element.valueAsNumber).toBe(last);
  expect(command).toHaveBeenCalledTimes(2);
  expect(ui.get('[data-testid="system-eq-undo"]').attributes("disabled")).toBeUndefined();
});

it("宿主拒绝启动后保留选择，允许重试麦克风监听", async () => {
  authorize.mockResolvedValueOnce(reply({ reasonCode: "PERMISSION_DENIED" }, 403));
  const { ui, get, click, button } = await open();
  await button(sources.mode.monitor).trigger("click");
  await get("monitor-output").setValue(phones);
  await click("system-start");
  expect(ui.get('[role="alert"]').text()).toBe(n.quick.denied);
  expect(sockets).toHaveLength(0);
  state = snapshot({ mode: "monitor", inputId: mic, outputId: phones });
  delete state.micId;
  delete state.micGainDb;
  delete state.outputSuppressed;
  await click("system-start");
  expect(body("/authorize").route).toEqual({ kind: "monitor", inputId: mic, outputId: phones });
  for (const text of [n.quick.monitoring, "会议麦克风", "有线耳机", n.quick.monitor])
    expect(get("system-status").text()).toContain(text);
  expect(ui.text()).not.toContain(n.quick.denied);
});

it("系统声混入麦克风，同端点抑制增强输出，三路峰值区分静音、过期和恢复", async () => {
  state = snapshot({ micId: mic, micGainDb: -3.5 });
  const { ui, get, click, has } = await open();
  await get("system-mic").setValue(mic);
  await ui.get('input[type="range"]').setValue("-3.5");
  await click("system-start");
  expect(body("/authorize").route).toEqual({ ...route, micId: mic, micGainDb: -3.5 });
  const status = get("system-status");
  for (const text of ["桌面音箱", "会议麦克风 · -3.5 dB", n.quick.noOutput, n.quick.suppressed, n.quick.mix])
    expect(status.text()).toContain(text);
  expect(has("native-active-output")).toBe(false);
  expect(get("native-record").text()).toContain(n.record.included);
  const readings = () => status.findAll("output").map((el) => el.text());
  expect(status.findAll("meter").map((el) => el.attributes("aria-label"))).toEqual(n.quick.meters);
  offline = true;
  await vi.advanceTimersByTimeAsync(499);
  expect(readings()).toEqual(["-6.0 dBFS", "-12.0 dBFS", "−∞ dBFS"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(readings()).toEqual(Array(3).fill(n.quick.noReading));
  expect(status.findAll("meter")).toHaveLength(0);
  offline = false;
  state = { ...state, sequence: 8, frame: "9600" };
  await vi.advanceTimersByTimeAsync(100);
  expect(status.findAll("meter")).toHaveLength(3);
});

it("双设备试听显示独立输出，紧急静音独立发送并按回读锁定调参", async () => {
  state = snapshot({ outputId: phones, outputSuppressed: false });
  const { ui, get, click, disabled } = await open();
  expect(get("system-output").find(`option[value="${speaker}"]`).exists()).toBe(false);
  await get("system-output").setValue(phones);
  await click("system-start");
  expect(body("/authorize").route).toEqual({ ...route, outputId: phones });
  for (const text of ["桌面音箱", "有线耳机", n.quick.original, n.quick.micOff])
    expect(get("system-status").text()).toContain(text);
  expect(get("native-active-output").text()).toContain("有线耳机");
  expect(disabled("system-eq-bass")).toBe(false);
  await click("native-emergency");
  expect(calls("/emergency")).toHaveLength(1);
  expect(body("/emergency")).toEqual({});
  expect(calls("/commands")).toHaveLength(0);
  expect(get("native-emergency").attributes("aria-pressed")).toBe("true");
  expect(ui.text()).toContain(n.quick.muted);
  expect(disabled("native-emergency") && disabled("system-eq-bass")).toBe(true);
  expect(disabled("system-stop")).toBe(false);
});

it("EQ 拖动只预览，松手仅提交一次真实事务，按回执有效值与新修订号复位", async () => {
  const { get, click, disabled } = await open();
  await click("system-start");
  const band = get("system-eq-g10.0");
  const input = band.element as HTMLInputElement;
  input.value = "4.5";
  await band.trigger("input");
  expect(band.attributes("aria-valuetext")).toBe("+4.5 dB");
  expect(calls("/commands")).toHaveLength(0);
  const apply = holdCommand();
  await band.trigger("pointerup");
  await band.trigger("change");
  await band.trigger("blur");
  expect(calls("/commands")).toHaveLength(1);
  expect(body("/commands")).toEqual({
    version: 1,
    requestId: expect.stringMatching(/^[A-F0-9]{32}$/),
    sessionId: "live",
    epoch: 2,
    baseRevision: 5,
    operation: "applyTransaction",
    args: { edits: [{ channelId: "main", param: "g10.0", value: 4.5 }] },
  });
  expect(disabled("system-eq-bass")).toBe(true);
  await apply({ "g10.0": 4 }, 6);
  expect(input.value).toBe("4");
  const reset = holdCommand();
  await click("system-eq-flat");
  expect(body("/commands")).toMatchObject({
    operation: "applyTransaction",
    baseRevision: 6,
    args: { edits: [{ channelId: "main", param: "g10.0", value: 0 }] },
  });
  await reset({ "g10.0": 0 }, 7);
  expect(input.value).toBe("0");
  expect(disabled("system-eq-flat")).toBe(true);
});

it("录音确认不显示核对码，停录回执后仍等保存完毕才能停机", async () => {
  const { ui, get, click, has, disabled } = await open();
  await click("system-start");
  const startRecording = holdCommand();
  await click("native-startRecording");
  const start = body("/commands");
  expect(start.operation).toBe("startRecording");
  expect(start.args).toEqual({ recordingVersion: 0, challenge: expect.stringMatching(/^[A-F0-9]{8}$/) });
  expect(has("native-record-challenge")).toBe(false);
  expect(ui.text()).not.toContain(start.args.challenge);
  expect(get("native-record").text()).toContain(n.quick.waiting);
  expect(disabled("system-stop")).toBe(true);
  state = snapshot({
    recording: "active",
    recordingVersion: 1,
    sequence: 8,
    recordingInfo: {
      id: takeId,
      frames: "480",
      startFrame: "4320",
      appliedFrame: "4320",
      queueFrames: 0,
      capacityFrames: 960,
      highWaterFrames: 480,
      failure: null,
    },
  });
  await startRecording({ recording: "active", takeId, frames: "480" }, 5, 1);
  expect(ui.text()).toContain(n.quick.stopRecord);
  expect(disabled("system-stop")).toBe(true);
  const stopRecording = holdCommand();
  await click("native-stopRecording");
  expect(body("/commands")).toMatchObject({ operation: "stopRecording", args: { recordingVersion: 1 } });
  expect(disabled("native-stopRecording")).toBe(true);
  state = { ...state, recording: "finalizing", recordingVersion: 2, sequence: 9 };
  await stopRecording({ recording: "off", takeId, frames: "480" }, 5, 2);
  expect(get("native-record").text()).toContain(n.record.states.finalizing);
  expect(get("native-record").text()).not.toContain(n.record.unconfirmed);
  expect(disabled("system-stop")).toBe(true);
  await click("system-stop");
  expect(stop).not.toHaveBeenCalled();
  state = snapshot({ recordingVersion: 2, sequence: 10 });
  await vi.advanceTimersByTimeAsync(100);
  expect(disabled("system-stop")).toBe(false);
  expect(disabled("live-back")).toBe(true);
  await click("system-stop");
  expect(stop).toHaveBeenCalledOnce();
});

it("等待宿主确认 idle 后刷新音源，重进新路由，再次停止后返回工作室", async () => {
  const pending = deferred();
  stop.mockReturnValueOnce(pending.promise);
  const { ui, get, click, has, disabled } = await open();
  await click("system-start");
  expect(has("mode-web")).toBe(false);
  await click("system-stop");
  expect(body("/stop")).toEqual({ sessionId: "live", epoch: 2 });
  expect(get("system-stop").text()).toBe(n.quick.stopping);
  for (const id of ["system-stop", "live-back", "system-eq-bass"]) expect(disabled(id)).toBe(true);
  await click("live-back");
  expect(ui.emitted("back")).toBeUndefined();
  pending.resolve(reply({ state: "idle" }));
  await flushPromises();
  expect(sockets[0]?.close).toHaveBeenCalledOnce();
  expect(calls("/sources")).toHaveLength(2);
  expect(has("system-status")).toBe(false);
  expect(document.activeElement).toBe(ui.element);
  state = snapshot({ epoch: 3, inputId: phones, outputId: phones });
  await get("system-source").setValue(phones);
  await click("system-start");
  expect(body("/authorize").route).toEqual({ ...route, inputId: phones });
  expect(get("system-status").text()).toContain("有线耳机");
  await click("system-stop");
  expect(body("/stop").epoch).toBe(3);
  expect(calls("/disconnect")).toHaveLength(0);
  await click("live-back");
  expect(ui.emitted("back")).toEqual([[]]);
});

it.each([true, false])("300 秒会话在第 180 秒续约，续约成功为 %s", async (success) => {
  if (!success) renew.mockResolvedValueOnce(reply({ reasonCode: "PERMISSION_DENIED" }, 401));
  const { ui, has, click, disabled } = await open();
  await click("system-start");
  const socket = sockets[0]!;
  expect(socket.url).toBe(`ws://${location.host}/api/live/v1/events`);
  socket.onopen?.();
  expect(JSON.parse(socket.send.mock.calls[0]![0])).toEqual({ token: lease.token, after: 7 });
  // 同步推进长时间段，让尚未返回的轮询合并，避免重复渲染数千次。
  vi.advanceTimersByTime(179999);
  await flushPromises();
  expect(renew).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(renew).toHaveBeenCalledOnce();
  expect(authHeader("/renew")).toBe(`Bearer ${lease.token}`);
  expect(body("/renew")).toEqual({});
  expect(authorize).toHaveBeenCalledOnce();
  if (!success) {
    expect(socket.close).toHaveBeenCalledOnce();
    expect(ui.text()).toContain(n.quick.expired);
    expect(has("system-status")).toBe(false);
    expect(disabled("system-start")).toBe(false);
    return;
  }
  vi.advanceTimersByTime(120001);
  await flushPromises();
  expect(has("system-status")).toBe(true);
  expect(socket.close).not.toHaveBeenCalled();
  await click("system-stop");
  expect(authHeader("/stop")).toBe("Bearer fixture-two");
});

it("只分析改试听后保留音色，重新确认后仅由用户应用，不带入音量或麦克风", async () => {
  const { get, has, click } = await open();
  state = snapshot({ micId: mic, params: { ...defaults(), "g10.5": -12, speech: 1, level: -9 } });
  await get("system-mic").setValue(mic);
  await click("system-start");
  expect(has("system-eq-silent")).toBe(true);
  expect(has("system-eq-audible")).toBe(false);
  await click("switch-output");
  expect(stop).toHaveBeenCalledOnce();
  expect(has("system-start")).toBe(false);
  expect((get("system-source").element as HTMLSelectElement).value).toBe(speaker);
  expect((get("system-mic").element as HTMLSelectElement).value).toBe("");
  await get("system-output").setValue(phones);
  state = snapshot({ outputId: phones, outputSuppressed: false });
  await click("system-start");
  expect(body("/authorize").route).toEqual({ ...route, outputId: phones });
  expect(has("system-eq-audible")).toBe(true);
  expect(command).not.toHaveBeenCalled();
  const apply = holdCommand();
  await click("system-eq-restore-apply");
  const patch = { speech: 1, "g10.5": -12 };
  expect(body("/commands").args.edits).toEqual(
    Object.entries(patch).map(([param, value]) => ({ param, value, channelId: "main" })),
  );
  await apply(patch, 6);
  expect(has("system-eq-restore")).toBe(false);
  expect(get("system-eq-g10.5").attributes("aria-valuetext")).toBe("-12 dB");
  const toggle = holdCommand();
  await click("system-eq-bypass");
  expect(body("/commands").args.edits).toEqual([{ param: "bypass", value: 1, channelId: "main" }]);
  await toggle({ bypass: 1 }, 7);
  expect(get("system-eq-audible").text()).toContain("A ·");
});

it("改用本地文件时等待手动开始，不重新开启系统采集", async () => {
  const { get, has, click } = await open();
  await click("system-start");
  await click("switch-file");
  expect(stop).toHaveBeenCalledOnce();
  expect(authorize).toHaveBeenCalledOnce();
  expect(has("system-mic")).toBe(false);
  expect(get("system-start").text()).toBe(sources.start.file);
  expect(command).not.toHaveBeenCalled();
});

it("短期授权到期后停止轮询，不自动重启，允许手动重进", async () => {
  authorize.mockResolvedValueOnce(reply({ ...lease, expiresIn: 1 }));
  const { ui, click, has } = await open();
  await click("system-start");
  await vi.advanceTimersByTimeAsync(1000);
  expect(ui.text()).toContain(n.quick.expired);
  const reads = calls("/sessions/live").length;
  await vi.advanceTimersByTimeAsync(500);
  expect(calls("/sessions/live")).toHaveLength(reads);
  expect(renew).not.toHaveBeenCalled();
  expect(authorize).toHaveBeenCalledOnce();
  await click("system-start");
  expect(has("system-status")).toBe(true);
  expect(ui.text()).not.toContain(n.quick.expired);
});

it("虚拟线中转时默认播放未改回原设备，顶栏停止被拦下并提示", async () => {
  const cable = "e".repeat(64);
  devices.push({
    id: cable,
    kind: "audiooutput",
    label: "CABLE Input (VB-Audio Virtual Cable)",
    roles: [],
    probe,
  });
  localStorage.setItem(
    "audiolens.live.playback.v1",
    JSON.stringify({
      original: { multimedia: speaker, console: phones, communications: phones },
      source: cable,
      destination: phones,
    }),
  );
  try {
    const { ui, click } = await open();
    await click("system-start");
    await click("system-stop");
    expect(stop).not.toHaveBeenCalled();
    expect(ui.text()).toContain(n.quick.restoreFirst);
  } finally {
    localStorage.removeItem("audiolens.live.playback.v1");
    devices.pop();
  }
});
