// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { shallowReactive } from "vue";
import { controls, defaults, type Patch } from "../../../src/core/live/parameters";
import {
  captureScene,
  exportScene,
  importScene,
  parseLibrary,
  planScene,
  sceneBytes,
  validateScene,
  type SceneSession,
  type WebScene,
} from "../../../src/core/live/webScene";
import SceneLibrary from "../../../src/ui/live/SceneLibrary.vue";
import { sceneText as t } from "../../../src/ui/i18n/catalog/scene";
import { triggerBrowserDownload } from "../../../src/app/download";

vi.mock("../../../src/app/download", () => ({ triggerBrowserDownload: vi.fn() }));
enableAutoUnmount(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

function fixture() {
  const values = Array.from(
    { length: 4 },
    (_, i) =>
      ({
        ...defaults(),
        level: -3 * i,
        pan: i / 10,
        pre: i % 2,
        solo: Number(i === 0),
        side: Number(i === 0),
        duck: Number(i === 1),
        send0: 10 * i,
        send1: 25 * i,
        send2: 100 - i,
        "p7.on": 1,
        "p7.db": 2 * i,
        "g31.12": i,
        "g10.1": -i,
        graphic31: i % 2,
      }) as Patch,
  );
  const track = { id: "private-track", readyState: "live" };
  const stream = { getAudioTracks: () => [track] };
  const sources: SceneSession["sources"][number][] = [
    { kind: "mic", settings: { deviceId: "private-in" }, stream },
    { kind: "file", settings: {}, media: { src: "blob:private-file" } },
    { kind: "demo", settings: {} },
    { kind: "tab", settings: {}, stream },
  ];
  const session = shallowReactive({
    sources,
    rate: 48000,
    selected: 2,
    output: "private-out",
    emergency: true,
    listening: -1,
    channel: (i: number) => values[i]!,
    monitor: vi.fn(),
    load: vi.fn(),
    sink: vi.fn(),
    panic: vi.fn(),
  });
  return { session, track, values, scene: captureScene(session, "  访谈  ") };
}

it("整张场景按固定槽位还原所有参数，两种均衡器、闪避与三总线互不串写", () => {
  const { session, scene, values } = fixture();
  const raw = exportScene(scene);
  expect(raw).not.toMatch(/private|emergency|listening/);
  const copy = importScene(raw);
  expect(copy).toMatchObject({ name: "访谈", selected: 2, buses: ["program", "monitor", "record"] });
  session.selected = 1;
  const { patches, missingInputs, missingOutput } = planScene(copy, session);
  expect(missingInputs).toEqual([]);
  expect(missingOutput).toBe(false);
  expect(patches).toEqual(JSON.parse(JSON.stringify(values)));
  for (const patch of patches) expect(Object.keys(patch)).toHaveLength(controls.length);
  values[1]!.level = -20;
  patches[1]!.level = -40;
  expect(copy.channels[1]!.params.level).toBe(-3);
  expect(scene.channels[1]!.params.level).toBe(-3);
  expect(session.selected).toBe(1);
});

it("不同设备、丢失来源、重新打开同名文件与失效轨道只保护对应输入", () => {
  const { session, track, scene } = fixture();
  session.sources[0]!.settings.deviceId = "changed";
  session.sources[1]!.media!.src = "blob:another";
  session.sources[3] = null;
  const plan = planScene(scene, session);
  expect(plan.missingInputs).toEqual([0, 1, 3]);
  expect(plan.patches.map((p) => p.mute)).toEqual([1, 1, 0, 1]);
  expect(plan.patches[0]!.solo).toBe(0);
  expect(plan.patches[2]).toEqual(scene.channels[2]!.params);
  session.sources[0]!.settings.deviceId = "private-in";
  track.readyState = "ended";
  expect(planScene(scene, session).patches[0]!.mute).toBe(1);
  scene.channels[2]!.input!.ref = null;
  expect(planScene(scene, session).patches[2]!.mute).toBe(1);
  scene.channels[2]!.input = null;
  expect(planScene(scene, session).patches[2]!.mute).toBe(1);
});

it("输出不符或无引用时全路静音，默认输出单独匹配", () => {
  const { session, scene } = fixture();
  session.output = "";
  expect(planScene(scene, session).patches.every((p) => p.mute === 1)).toBe(true);
  const logical = captureScene(session, "默认");
  expect(planScene(logical, session).missingOutput).toBe(false);
  logical.output = null;
  expect(planScene(logical, session).missingOutput).toBe(true);
});

it("浏览器输出回读与会话不一致时保护所有路径，包括新保存的场景", () => {
  const { session, scene } = fixture();
  const context = { sinkId: session.output };
  const live = { ...session, graph: { context } };
  expect(planScene(scene, live).missingOutput).toBe(false);
  context.sinkId = "";
  expect(planScene(scene, live).patches.every((patch) => patch.mute === 1)).toBe(true);
  expect(captureScene(live, "输出变化").output).toBeNull();
});

it.each<[string, (s: WebScene) => void]>([
  ["未知版本", (s) => Object.assign(s, { version: 2 })],
  ["伪造权限", (s) => Object.assign(s, { emergency: false })],
  ["未知通道字段", (s) => Object.assign(s.channels[2]!, { listen: 1 })],
  ["缺路", (s) => s.channels.pop()],
  ["缺参数", (s) => delete s.channels[3]!.params.pan],
  ["无效引用", (s) => (s.channels[1]!.input!.ref = "path")],
  ["未知音源", (s) => Object.assign(s.channels[1]!.input!, { kind: "other" })],
  ["重复总线", (s) => Object.assign(s, { buses: ["program", "program", "record"] })],
  ["越界", (s) => (s.channels[1]!.params.send0 = 101)],
  ["错误步进", (s) => (s.channels[0]!.params.mute = 0.5)],
  ["非有限", (s) => (s.channels[3]!.params.level = Infinity)],
  ["空名称", (s) => (s.name = "    ")],
  ["错误选择", (s) => (s.selected = 4)],
  ["采样率", (s) => (s.rate = 0)],
])("整批拒绝%s", (_, change) => {
  const { scene, session } = fixture();
  change(scene);
  expect(() => validateScene(scene)).toThrow();
  expect(() => importScene(JSON.stringify(scene))).toThrow();
  expect(() => planScene(scene, session)).toThrow();
});

it("召回重新按实际采样率校验，拒绝超限、损坏或重复记录", () => {
  const { scene, session } = fixture();
  scene.channels[3]!.params["p7.hz"] = 20000;
  session.rate = 44100;
  expect(() => planScene(scene, session)).toThrow("INVALID_PARAM");
  expect(() => importScene("中".repeat(sceneBytes / 2))).toThrow("TOO_LARGE");
  expect(() => importScene("{")).toThrow();
  expect(() => parseLibrary(JSON.stringify([scene, scene]))).toThrow();
});

function panel() {
  const data = fixture();
  const applyScene = vi.fn<(patches: Patch[]) => Promise<void>>().mockResolvedValue(undefined);
  const wrapper = mount(SceneLibrary, { props: { session: data.session, disabled: false, applyScene } });
  const field = (id: string) => wrapper.get(`[data-testid="scene-${id}"]`);
  async function save() {
    await field("name").setValue("访谈");
    await field("name").trigger("keydown", { key: "Enter" });
  }
  async function read(text: string, size = text.length) {
    Object.defineProperty(field("import").element, "files", {
      configurable: true,
      value: [{ size, text: async () => text }],
    });
    await field("import").trigger("change");
    await flushPromises();
  }
  return { ...data, applyScene, wrapper, field, save, read };
}

it("键盘保存、重开、导出和导入均不写会话，重复名称不覆盖", async () => {
  const { wrapper, save, applyScene } = panel();
  await save();
  await save();
  expect(wrapper.text()).toContain(t.duplicate);
  expect(applyScene).not.toHaveBeenCalled();
  const next = panel();
  await next.field("export").trigger("click");
  expect(triggerBrowserDownload).toHaveBeenCalledWith(expect.any(Blob), "AudioLens-scene.json");
  await next.read(exportScene(next.scene));
  expect(next.field("select").findAll("option")).toHaveLength(2);
  expect(next.wrapper.text()).toContain(t.imported);
  await next.read("{}");
  await next.read("{}", sceneBytes + 1);
  expect(next.wrapper.text()).toContain(t.size);
  expect(next.field("select").findAll("option")).toHaveLength(2);
  expect(next.applyScene).not.toHaveBeenCalled();
});

it("召回时重新检查端点，只提交一次，回执前不报成功，失败可重试", async () => {
  const { wrapper, save, field, applyScene, session, track } = panel();
  await save();
  await wrapper.setProps({ disabled: true });
  expect(field("recall").attributes("disabled")).toBeDefined();
  await wrapper.setProps({ disabled: false });
  track.readyState = "ended";
  let reject!: (reason: Error) => void;
  applyScene.mockImplementationOnce(
    () =>
      new Promise((_, fail) => {
        reject = fail;
      }),
  );
  await field("recall").trigger("click");
  await field("recall").trigger("click");
  expect(applyScene).toHaveBeenCalledTimes(1);
  expect(applyScene.mock.calls[0]![0].map((p) => p.mute)).toEqual([1, 0, 0, 1]);
  expect(wrapper.get("[role=status]").text()).toBe(t.waiting);
  reject(Error("DEVICE_LOST"));
  await flushPromises();
  expect(wrapper.text()).toContain(t.failed);
  session.output = "changed";
  await field("recall").trigger("click");
  await flushPromises();
  expect(wrapper.text()).toContain(t.output);
  expect(wrapper.get("[role=status]").text()).toContain(t.applied);
  expect(applyScene.mock.calls[1]![0].every((p) => p.mute === 1)).toBe(true);
  expect(session.emergency).toBe(true);
  expect(session.listening).toBe(-1);
  for (const fn of [session.monitor, session.load, session.sink, session.panic]) expect(fn).not.toHaveBeenCalled();
});

it("库损坏、跨窗口写入和配额不足均不产生虚假成功状态", async () => {
  const first = panel(),
    second = panel();
  await first.save();
  await second.save();
  expect(second.wrapper.text()).toContain(t.stale);
  const key = localStorage.key(0)!;
  localStorage.setItem(key, "{");
  expect(panel().wrapper.text()).toContain(t.storage);
  expect(localStorage.getItem(key)).toBe("{");
  localStorage.clear();
  const third = panel();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw Error();
  });
  await third.save();
  expect(third.wrapper.text()).toContain(t.write);
  expect(third.wrapper.text()).not.toContain(t.saved);
});
