// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { WebGraph } from "../../../src/app/live/graph";
import { loadSounds, soundKey, soundPatch, soundSafeKeys } from "../../../src/core/live/webSoundBook";
import { liveText as l } from "../../../src/ui/i18n/catalog/live";
import { webText as w } from "../../../src/ui/live/webText";
import AutoAdjust from "../../../src/ui/live/AutoAdjust.vue";
import LiveConsole from "../../../src/ui/live/LiveConsole.vue";

class Context {
  sampleRate = 48000;
  currentTime = 0;
  sinkId = "";
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {});
  async setSinkId(id: string) {
    this.sinkId = id;
  }
  createGain() {
    const gain = {
      value: 0,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
    };
    return { gain, disconnect: vi.fn() };
  }
  createMediaElementSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }
  createMediaStreamSource = this.createMediaElementSource;
}

class Player extends EventTarget {
  paused = true;
  currentTime = 0;
  duration = 25;
  loop = true;
  onloadeddata?: () => void;
  onerror?: () => void;
  private url = "";
  set src(value: string) {
    this.url = value;
    this.onloadeddata?.();
  }
  get src() {
    return this.url;
  }
  async play() {
    this.paused = false;
  }
  pause() {
    this.paused = true;
  }
  removeAttribute = vi.fn();
  load = vi.fn();
}

const wrappers: VueWrapper[] = [];
let control: MockInstance<WebGraph["control"]>;
const id = (name: string) => `[data-testid="${name}"]`;
const label = (name: string) => `[aria-label="${name}"]`;

beforeEach(() => {
  localStorage.clear();
  const devices = Object.assign(new EventTarget(), {
    enumerateDevices: vi.fn(async () => []),
    getUserMedia: vi.fn(),
    getDisplayMedia: vi.fn().mockRejectedValue(new DOMException("", "NotAllowedError")),
  });
  vi.stubGlobal("navigator", {
    mediaDevices: devices,
    storage: { estimate: vi.fn(async () => ({ quota: 4 * 1048576, usage: 1 })) },
  });
  vi.stubGlobal("AudioContext", Context);
  vi.stubGlobal("Audio", Player);
  const NativeURL = URL;
  vi.stubGlobal(
    "URL",
    class extends NativeURL {
      static override createObjectURL = vi.fn(() => "blob:fixture");
      static override revokeObjectURL = vi.fn();
    },
  );
  vi.stubGlobal(
    "DOMPoint",
    class {
      constructor(
        readonly x: number,
        readonly y: number,
      ) {}
      matrixTransform() {
        return { x: this.x, y: this.y };
      }
    },
  );
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Error("禁止联网")));
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const graph = WebGraph.prototype;
  vi.spyOn(graph, "open").mockResolvedValue(undefined);
  vi.spyOn(graph, "connect").mockImplementation(() => {});
  vi.spyOn(graph, "calibrate").mockResolvedValue(undefined);
  let frame = 0;
  const receipt = async () => String((frame += 128));
  control = vi.spyOn(graph, "control").mockImplementation(receipt);
  vi.spyOn(graph, "scene").mockImplementation(receipt);
  vi.spyOn(graph, "request").mockImplementation(receipt);
});

afterEach(async () => {
  while (wrappers.length) wrappers.pop()!.unmount();
  await flushPromises();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mountLive() {
  const back = vi.fn(async () => {});
  const ui = mount(LiveConsole, { props: { visible: true, back } });
  wrappers.push(ui);
  const s = ui.getComponent(AutoAdjust).props("session")!;
  return { ui, s, back };
}

async function settle(ms = 20) {
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
  await flushPromises();
}

async function loadFile(ui: VueWrapper) {
  const field = ui.get(id("live-file"));
  Object.defineProperty(field.element, "files", { value: [new File([], "本地.wav")] });
  await field.trigger("change");
  await flushPromises();
  expect(ui.get(id("live-source")).text()).toBe("本地.wav");
}

async function click(ui: VueWrapper, testid: string) {
  const button = ui.get(id(testid));
  expect(button.attributes("disabled"), testid).toBeUndefined();
  await button.trigger("click");
  await flushPromises();
}

async function clickText(ui: VueWrapper, text: string) {
  const button = ui.findAll("button").find((item) => item.text() === text);
  expect(button, text).toBeDefined();
  await button!.trigger("click");
  await flushPromises();
}

function pointer(type: string, props: Record<string, number> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries({ pointerId: 7, button: 0, clientX: 140, clientY: 70, ...props })) {
    Object.defineProperty(event, key, { value, configurable: true });
  }
  return event;
}

function curve(ui: VueWrapper) {
  const section = ui.get(id("web-curve"));
  const svg = section.get("svg");
  Object.defineProperty(svg.element, "getScreenCTM", { value: () => ({ inverse: () => ({}) }), configurable: true });
  const dot = (band: string) => {
    const circle = section.get(`[data-band="${band}"]`);
    Object.defineProperty(circle.element, "setPointerCapture", { value: vi.fn(), configurable: true });
    return circle;
  };
  return {
    section,
    down(band: string) {
      dot(band).element.dispatchEvent(pointer("pointerdown"));
    },
    move(db: number) {
      svg.element.dispatchEvent(pointer("pointermove", { clientY: 70 - db * 3 }));
    },
    up() {
      svg.element.dispatchEvent(pointer("pointerup"));
    },
    cancel() {
      svg.element.dispatchEvent(pointer("pointercancel"));
    },
  };
}

it("W 均衡曲线：拖动过程中持续生效，松手只记一次撤销，取消恢复拖动前声音", async () => {
  const { ui, s } = mountLive();
  await flushPromises();
  expect(ui.get(id("web-curve")).text()).toContain(w.eqDisabled);
  await loadFile(ui);
  expect(s.state).toBe("running");
  const c = curve(ui);
  expect(c.section.findAll("[data-band]")).toHaveLength(10);
  const preset = () => ui.get<HTMLSelectElement>(label(l.preset)).element.value;

  // 只按下未移动时不发送预览，也不把内置预设误标成自定义。
  c.down("g10.2");
  c.up();
  await settle(10);
  expect(preset()).toBe("flat");
  expect(s.history).toHaveLength(0);

  c.down("g10.2");
  c.move(-3);
  await settle(35);
  expect(s.params["g10.2"]).toBe(-3);
  expect(s.history).toHaveLength(0);
  expect(control).toHaveBeenCalledWith("set", 0, expect.objectContaining({ "g10.2": -3 }), expect.anything());
  c.move(-5);
  await settle(35);
  expect(s.params["g10.2"]).toBe(-5);
  expect(s.history).toHaveLength(0);
  c.up();
  await settle(15);
  expect(s.history).toHaveLength(1);
  expect(s.history[0]).toMatchObject({
    index: 0,
    source: "拖动",
    before: { "g10.2": 0 },
    after: { "g10.2": -5 },
  });
  expect(preset()).toBe("");

  await clickText(ui, l.undo);
  expect(s.params["g10.2"]).toBe(0);
  expect(s.history).toHaveLength(0);
  await clickText(ui, l.redo);
  expect(s.params["g10.2"]).toBe(-5);
  expect(s.history).toHaveLength(1);

  c.down("g10.2");
  c.move(-8);
  await settle(35);
  expect(s.params["g10.2"]).toBe(-8);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await settle(20);
  expect(s.params["g10.2"]).toBe(-5);
  expect(s.history).toHaveLength(1);

  c.down("g10.2");
  c.move(-7);
  await settle(35);
  expect(s.params["g10.2"]).toBe(-7);
  c.cancel();
  await settle(20);
  expect(s.params["g10.2"]).toBe(-5);
  expect(s.history).toHaveLength(1);
  expect(s.redo).toHaveLength(0);
});

it("W 预设与单项效果可单独开关、试听、调强度、移除和旁路对比", async () => {
  const { ui, s } = mountLive();
  await flushPromises();
  await loadFile(ui);
  await ui.get(label(l.preset)).setValue("film");
  await flushPromises();
  expect(s.params.speech).toBe(2.1);
  expect(ui.get(id("web-preset-info")).text()).toContain("突出对白");
  const state = (name: string) => ui.get(id(`web-effect-state-${name}`)).text();
  expect(state("clarity")).toBe(w.effectOff);
  expect(state("steady")).toBe(w.effectOff);

  await click(ui, "web-effect-toggle-clarity");
  expect(s.params.speech).toBe(6);
  expect(state("clarity")).toContain(l.levels[1]);
  await click(ui, "web-effect-toggle-steady");
  expect(s.params.auto).toBe(1);
  expect(s.params.target).toBe(-18);
  expect(state("steady")).toContain(l.levels[1]);
  expect(s.params.speech).toBe(6);

  await click(ui, "web-effect-toggle-clarity");
  expect(s.params.speech).toBe(2.1);
  expect(state("clarity")).toBe(w.effectOff);
  expect(state("steady")).toContain(l.levels[1]);
  await click(ui, "web-effect-toggle-steady");
  expect(s.params.auto).toBe(0);
  expect(state("steady")).toBe(w.effectOff);

  await ui.get(id("web-effect-level-clarity")).setValue("3");
  await flushPromises();
  expect(s.params.speech).toBe(2.1);
  await click(ui, "web-effect-toggle-clarity");
  expect(s.params.speech).toBe(8);
  expect(state("clarity")).toContain(l.levels[2]);
  await ui.get(id("web-effect-level-clarity")).setValue("2");
  await flushPromises();
  expect(s.params.speech).toBe(6);
  await click(ui, "web-effect-remove-clarity");
  expect(s.params.speech).toBe(2.1);
  expect(state("clarity")).toBe(w.effectOff);

  await click(ui, "live-bypass");
  expect(s.params.bypass).toBe(1);
  expect(s.params.speech).toBe(2.1);
  await click(ui, "live-bypass");
  expect(s.params.bypass).toBe(0);
  expect(s.params.speech).toBe(2.1);
});

it("W 预设与效果组合另存为自定义预设，重开后恢复并仍可逐项开关和还原内置", async () => {
  const first = mountLive();
  await flushPromises();
  await loadFile(first.ui);
  await first.ui.get(label(l.preset)).setValue("film");
  await flushPromises();
  await click(first.ui, "web-effect-toggle-clarity");
  await click(first.ui, "web-effect-toggle-steady");
  const savedPatch = soundPatch(first.s.params);
  expect(savedPatch).toMatchObject({ speech: 6, auto: 1, target: -18, bypass: 0 });
  await first.ui.get(id("web-sound-name")).setValue("周末电影");
  await click(first.ui, "web-sound-save");
  expect(first.ui.get(id("web-sound-status")).text()).toBe(w.saved);
  expect(loadSounds(window.localStorage).map((item) => item.name)).toEqual(["周末电影"]);

  await first.ui.get(id("web-sound-name")).setValue("周末电影");
  await click(first.ui, "web-sound-save");
  expect(first.ui.get(id("web-sound-issue")).text()).toBe(w.nameInvalid);
  expect(loadSounds(window.localStorage)).toHaveLength(1);

  first.ui.unmount();
  wrappers.splice(wrappers.indexOf(first.ui), 1);
  await flushPromises();

  const second = mountLive();
  await flushPromises();
  await loadFile(second.ui);
  expect(second.ui.get(id("web-sound-select")).findAll("option").map((item) => item.text())).toEqual(["周末电影"]);
  expect(second.s.params.speech).toBe(0);
  await click(second.ui, "web-sound-apply");
  for (const key of soundSafeKeys) expect(second.s.params[key]).toBe(savedPatch[key]);
  expect(second.ui.get(id("web-effect-state-clarity")).text()).toContain(l.levels[1]);
  expect(second.ui.get(id("web-effect-state-steady")).text()).toContain(l.levels[1]);

  await click(second.ui, "web-effect-toggle-clarity");
  expect(second.s.params.speech).toBe(0);
  expect(second.ui.get(id("web-effect-state-steady")).text()).toContain(l.levels[1]);
  await click(second.ui, "web-effect-toggle-clarity");
  expect(second.s.params.speech).toBe(6);
  expect(second.ui.get(id("web-effect-state-clarity")).text()).toContain(l.levels[1]);

  await click(second.ui, "web-restore-builtin");
  expect(second.s.params.speech).toBe(0);
  expect(second.s.params.auto).toBe(0);
  expect(second.ui.get<HTMLSelectElement>(label(l.preset)).element.value).toBe("flat");
  expect(second.ui.get(id("web-effect-state-clarity")).text()).toBe(w.effectOff);

  await click(second.ui, "web-sound-delete");
  expect(second.ui.get(id("web-sound-status")).text()).toBe(w.removed);
  expect(window.localStorage.getItem(soundKey)).toBeNull();
  expect(second.ui.get(id("web-sound-select")).findAll("option").map((item) => item.attributes("value"))).toEqual([""]);
});
