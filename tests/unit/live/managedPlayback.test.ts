// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4173/"}
import { mount, flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import NativeConsole from "../../../src/ui/live/NativeConsole.vue";
import { controls, defaults, preset, type Patch } from "../../../src/core/live/parameters";
import { bookKey } from "../../../src/core/live/nativePresetBook";
import { errors } from "../../../src/core/live/protocol";
import { tuningKey } from "../../../src/app/live/nativeTuning";
import { validRoute, matchesRoute, validSystem, type NativeRoute } from "../../../src/app/live/nativeSources";
import type { NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import { computerText as t } from "../../../src/ui/i18n/catalog/computerPlayback";
import { systemEqualizerText } from "../../../src/ui/i18n/catalog/systemEqualizer";

const cable = "a".repeat(64),
  phones = "b".repeat(64);
const route = {
  kind: "loopback",
  inputId: cable,
  outputId: phones,
  micId: null,
  micGainDb: 0,
  takeover: true,
} as const;
const probe = { supported: true, mix: { rate: 48000, channels: 2, float32: true, bits: 32 } };
const tags = ["audiolens-native", "audiolens-quick"].map((name) =>
  Object.assign(document.createElement("meta"), { name, content: "1" }),
);
const response = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const session = { sessionId: "trial", token: "fixture", expiresIn: 300 };
const initial: NativeSnapshot = {
  mode: "loopback",
  inputId: cable,
  outputId: phones,
  micId: null,
  micGainDb: 0,
  takeover: true,
  outputSuppressed: false,
  sessionId: session.sessionId,
  epoch: 12,
  revision: 0,
  sequence: 1,
  inputRate: 48000,
  inputChannels: 2,
  inputPeriodFrames: 480,
  state: "running",
  recording: "off",
  recordingVersion: 0,
  recordingInfo: null,
  canRecord: false,
  recordFreeBytes: null,
  emergency: false,
  channelId: "main",
  frame: "480",
  callbacks: 1,
  periodFrames: 480,
  bufferFrames: 960,
  rate: 48000,
  levels: null,
  params: defaults(),
};
let dispose: (() => void) | undefined;
beforeEach(() => {
  document.head.append(...tags);
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  tags.forEach((tag) => tag.remove());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});
async function panel(
  options: {
    declined?: boolean;
    stale?: boolean;
    snapshot?: NativeSnapshot;
    failedStop?: boolean;
    noCable?: boolean;
    effective?: Patch;
    unsupported?: boolean;
  } = {},
) {
  const authorize = vi.fn(),
    stop = vi.fn();
  const commands = vi.fn();
  let state = options.snapshot ?? initial;
  let reads = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace("/api/live/v1", "");
    if (path === "/sources") {
      const changed = options.stale && ++reads > 1;
      if (options.noCable) return response([]);
      return response([
        {
          id: cable,
          kind: "audiooutput",
          label: "CABLE Input (VB-Audio Virtual Cable)",
          roles: changed ? ["console"] : [],
          probe,
        },
        {
          id: phones,
          kind: "audiooutput",
          label: "有线耳机",
          roles: changed ? ["communications", "multimedia"] : ["communications", "multimedia", "console"],
          probe,
        },
      ]);
    }
    if (path === "/authorize") {
      authorize(JSON.parse(String(init.body)));
      return options.declined ? response({ reasonCode: "PERMISSION_DENIED" }, 403) : response(session);
    }
    if (path === "/devices") return response([]);
    if (path === "/sessions/trial") return response(state);
    if (path === "/capabilities" && options.unsupported) return response({});
    if (path === "/capabilities") return response(Object.fromEntries(controls.map(({ id, min, max }) => [
      id, { supported: true, backend: "native", authorization: "granted", range: [min, max], reasonCode: null },
    ])));
    if (path === "/commands") {
      const request = JSON.parse(String(init.body));
      commands(request);
      const values: Patch = {};
      for (const edit of request.args.edits) values[edit.param] = edit.value;
      const effectiveValues = options.effective ?? values;
      state = { ...state, params: { ...state.params, ...effectiveValues }, revision: state.revision + 1,
        sequence: state.sequence + 1 };
      return response({ status: "applied", requestId: request.requestId, epoch: state.epoch,
        revision: state.revision, effectiveValues, appliedFrame: state.frame });
    }
    if (path === "/stop") {
      stop(JSON.parse(String(init.body)));
      return options.failedStop ? response({ reasonCode: "INCOMPLETE_SESSION" }, 409) : response({ state: "idle" });
    }
    if (path === "/disconnect") return response({});
    throw Error(path);
  });
  const ui = mount(NativeConsole, { attachTo: document.body });
  dispose = () => ui.unmount();
  await flushPromises();
  await flushPromises();
  const item = (id: string) => ui.get(`[data-testid="${id}"]`);
  const has = (id: string) => ui.find(`[data-testid="${id}"]`).exists();
  const click = async (id: string) => {
    await item(id).trigger("click");
    await flushPromises();
  };
  await flushPromises();
  return { ui, authorize, stop, click, item, has, commands };
}

it("进入实时调音台后自动选择当前耳机与 CABLE Input，无需点击即发起接管", async () => {
  const { authorize, item, has } = await panel();
  expect(authorize).toHaveBeenCalledOnce();
  expect(authorize).toHaveBeenCalledWith({ challenge: expect.stringMatching(/^[A-F0-9]{8}$/), route });
  expect(has("computer-managed")).toBe(true);
  expect(item("computer-managed").text()).toContain(t.temporary);
  expect(item("system-stop").text()).toBe(t.return);
  expect(localStorage.getItem("audiolens.live.playback.v1")).toBeNull();
});

it("没有 CABLE Input 时保留设置入口与安装引导，不自动发起授权", async () => {
  const { item, click, authorize } = await panel({ noCable: true });
  const card = item("computer-playback");
  await click("computer-setup");
  expect(card.get<HTMLDetailsElement>("details").element.open).toBe(true);
  expect(document.activeElement).toBe(card.get("summary").element);
  expect(authorize).not.toHaveBeenCalled();
});

it("接管运行时保留顶栏停止入口，按需展开恢复说明", async () => {
  const { item } = await panel();
  const details = item("computer-managed");
  expect((details.element as HTMLDetailsElement).open).toBe(false);
  expect(item("system-stop").text()).toBe(t.return);
  expect(details.get("summary").text()).toContain(t.restoreDetails);
  await details.get("summary").trigger("click");
  expect((details.element as HTMLDetailsElement).open).toBe(true);
  expect(item("computer-restore").text()).toBe(t.return);
});

it.each(["system-stop", "computer-restore"])("自动接管只请求一次，%s 直接请求原会话归还", async (id) => {
  const { ui, authorize, stop, click, item } = await panel();
  expect(authorize).toHaveBeenCalledOnce();
  if (id === "computer-restore") await item("computer-managed").get("summary").trigger("click");
  await click(id);
  expect(stop).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledWith({ sessionId: "trial", epoch: 12 });
  expect(ui.find('[data-testid="computer-managed"]').exists()).toBe(false);
  expect(ui.find('[data-testid="computer-recovery"]').exists()).toBe(false);
  expect(authorize).toHaveBeenCalledOnce();
});
it("系统拒绝自动接管后不写手动方案，不展示已接通", async () => {
  const { ui, authorize, stop } = await panel({ declined: true });
  expect(authorize).toHaveBeenCalledOnce();
  expect(ui.text()).not.toContain(t.running);
  expect(ui.find('[data-testid="computer-managed"]').exists()).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(localStorage.getItem("audiolens.live.playback.v1")).toBeNull();
});
it("启动核对时默认设备变化则不发出自动接管授权", async () => {
  const { authorize } = await panel({ stale: true });
  expect(authorize).not.toHaveBeenCalled();
});
it("停止未收到恢复证据，提示手动核对并保留系统设置入口", async () => {
  const { click, item } = await panel({ failedStop: true });
  await click("system-stop");
  expect(item("computer-recovery").text()).toContain(t.recovery);
  expect(item("computer-recovery").get("a").attributes("href")).toBe("ms-settings:sound");
});
it("紧急静音下拒绝解除不会发出停止请求", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { click, stop, item } = await panel({ snapshot: { ...initial, emergency: true } });
  expect((item("computer-managed").element as HTMLDetailsElement).open).toBe(true);
  await click("computer-restore");
  expect(confirm).toHaveBeenCalledWith(t.releaseMute);
  expect(stop).not.toHaveBeenCalled();
});
const tuning = tuningKey(phones, "main");
const strip = { level: 0, pan: 0, mute: 0 };
const pop = { ...preset("pop", 1), ...strip };
const saved = () => JSON.parse(localStorage.getItem(tuning)!);

it("手调只保存宿主实际值，重开后按当前修订恢复一次，轮询不覆盖或写草稿", async () => {
  const first = await panel({ effective: { bass: 2.5 } });
  expect(saved()).toBeNull();
  await first.item("system-eq-bass").setValue("3");
  await flushPromises();
  expect(saved()).toEqual({ ...preset("flat", 1), ...strip, bass: 2.5 });
  dispose?.();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const writes = vi.spyOn(Storage.prototype, "setItem");
  const second = await panel();
  expect(second.commands).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: "trial", epoch: 12, baseRevision: 0, operation: "applyTransaction",
    args: { edits: [{ channelId: "main", param: "bass", value: 2.5 }] },
  }));
  await vi.advanceTimersByTimeAsync(500);
  expect(second.commands).toHaveBeenCalledOnce();
  expect((second.item("system-eq-bass").element as HTMLInputElement).value).toBe("2.5");
  expect(writes).not.toHaveBeenCalled();
});

it("内置选择、旁路和回到原声均保留实际配置，恢复不改写旧草稿", async () => {
  const first = await panel();
  await first.click("native-preset-quick-pop");
  expect(saved()).toMatchObject({ bass: 0.8, bypass: 0 });
  await first.click("system-eq-bypass");
  expect(saved()).toMatchObject({ bass: 0.8, bypass: 1 });
  const book = localStorage.getItem(bookKey(phones, "main"));
  dispose?.();
  const second = await panel();
  expect(second.commands).toHaveBeenCalledOnce();
  expect(second.commands.mock.calls[0]![0].args.edits).toContainEqual({ channelId: "main", param: "bypass", value: 1 });
  expect(localStorage.getItem(bookKey(phones, "main"))).toBe(book);
  await second.click("native-preset-quick-flat");
  expect(saved()).toEqual({ ...preset("flat", 1), ...strip });
  dispose?.();
  expect((await panel()).commands).not.toHaveBeenCalled();
});

it("其他输出和通道不串用，默认值不创建恢复记录", async () => {
  for (const key of [tuningKey(cable, "main"), tuningKey(phones, "other")]) {
    localStorage.setItem(key, JSON.stringify(pop));
  }
  expect((await panel()).commands).not.toHaveBeenCalled();
  expect(saved()).toBeNull();
});

it.each([{ declined: true }, { snapshot: { ...initial, emergency: true } }])("拒绝授权或紧急静音不恢复 %#", async (options) => {
  const raw = JSON.stringify(pop);
  localStorage.setItem(tuning, raw);
  expect((await panel(options)).commands).not.toHaveBeenCalled();
  expect(localStorage.getItem(tuning)).toBe(raw);
});

it("恢复推子和左右声像，不主动解除当前静音", async () => {
  localStorage.setItem(tuning, JSON.stringify({ ...pop, level: -5, pan: 0.35 }));
  const { commands } = await panel({ snapshot: { ...initial, params: { ...initial.params, mute: 1 } } });
  const edits = commands.mock.calls[0]![0].args.edits;
  expect(edits).toContainEqual({ channelId: "main", param: "level", value: -5 });
  expect(edits).toContainEqual({ channelId: "main", param: "pan", value: 0.35 });
  expect(edits).not.toContainEqual(expect.objectContaining({ param: "mute" }));
});

it.each([{ send0: 50 }, { pan: 5 }])("非法或越界配置不提交，用户可见错误 %#", async (extra) => {
  localStorage.setItem(tuning, JSON.stringify({ ...pop, ...extra }));
  const { commands, ui } = await panel();
  expect(commands).not.toHaveBeenCalled();
  expect(ui.text()).toContain("无法读取上次调音");
});

it("设备不支持恢复时整笔拒绝且不重复提交", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const raw = JSON.stringify(pop);
  localStorage.setItem(tuning, raw);
  const reads = vi.spyOn(Storage.prototype, "getItem");
  const { commands, ui } = await panel({ unsupported: true });
  await vi.advanceTimersByTimeAsync(500);
  expect(reads.mock.calls.filter(([key]) => key === tuning)).toHaveLength(1);
  expect(commands).not.toHaveBeenCalled();
  expect(ui.text()).toContain(errors.UNSUPPORTED);
  expect(localStorage.getItem(tuning)).toBe(raw);
});

it("本机写入失败时显示错误，调音台仍展示宿主回读", async () => {
  const { ui, click, item } = await panel();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw Error("quota"); });
  await click("system-eq-bypass");
  expect(ui.text()).toContain("无法保存到本机");
  expect(item("system-eq-audible").text()).toContain(systemEqualizerText.dryPath);
  expect(saved()).toBeNull();
});

it("恢复值不符时提示且不覆盖原始配置", async () => {
  const raw = JSON.stringify(pop);
  localStorage.setItem(tuning, raw);
  const { ui } = await panel({ effective: { bass: 0.5 } });
  expect(ui.text()).toContain("未完整恢复");
  expect(localStorage.getItem(tuning)).toBe(raw);
});

it("不能混用手动与接管回执，禁止带麦、静默及伪接管请求", () => {
  const plain: NativeSnapshot = { ...initial };
  delete plain.takeover;
  expect(matchesRoute(plain, route)).toBe(false);
  expect(matchesRoute(initial, { kind: "loopback", inputId: cable, outputId: phones, micId: null, micGainDb: 0 })).toBe(
    false,
  );
  for (const patch of [
    { micId: "e".repeat(64) },
    { outputId: null },
    { takeover: false },
    { takeover: 1 },
    { extra: true },
  ]) {
    expect(validRoute({ ...route, ...patch } as NativeRoute)).toBe(false);
  }
  expect(validSystem({ ...initial, micId: "c".repeat(64) })).toBe(false);
  expect(validSystem({ ...initial, outputSuppressed: true, outputId: cable })).toBe(false);
});
