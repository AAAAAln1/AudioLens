// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ModeHost from "../../../src/ui/live/ModeHost.vue";
import ModeTransition from "../../../src/ui/live/ModeTransition.vue";
import DawnScene from "../../../src/ui/live/DawnScene.vue";

const { pause, accept } = vi.hoisted(() => ({ pause: vi.fn(), accept: vi.fn() }));
vi.mock("../../../src/App.vue", () => ({
  default: {
    inject: ["openLive"],
    methods: { pause, importLiveFile: accept },
    template: `<div class="console"><audio/><button data-testid="open-live" @click="openLive()">Live</button></div>`,
  },
}));
vi.mock("../../../src/app/live/nativeGate", () => ({ nativeAvailable: () => false }));
vi.mock("../../../src/ui/live/LiveConsole.vue", () => ({
  __esModule: true,
  default: {
    props: ["visible", "back"],
    template: `<main class="lv" tabindex="-1"><button @click="back()">返回</button>
      <button class="send" @click="back($event.target.file)">交接</button></main>`,
  },
}));

enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const scene = '[data-testid="mode-transition"]';
const open = '[data-testid="open-live"]';

it("立即进入和返回，保留实例和焦点，每次进入只暂停一次且不自动播放", async () => {
  const mediaPause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  const host = mount(ModeHost, { attachTo: document.body });
  const entry = host.get(open);
  expect(host.find(scene).exists()).toBe(false);
  await entry.trigger("click");
  await flushPromises();
  const consoleRoot = host.get(".lv");
  expect(consoleRoot.isVisible()).toBe(true);
  expect(host.get(".mode-shell").attributes()).toHaveProperty("hidden");
  expect(host.get(".dawn").attributes("data-direction")).toBe("dawn");
  for (const part of ["moon", "sun", "white", "cat"]) expect(host.get(`.dawn__${part}`).exists()).toBe(true);
  await consoleRoot.get("button").trigger("click");
  await nextTick();
  expect(consoleRoot.isVisible()).toBe(false);
  expect(document.activeElement).toBe(entry.element);
  expect(host.get(".dawn").attributes("data-direction")).toBe("night");
  expect(mediaPause).toHaveBeenCalledTimes(1);
  expect(pause).toHaveBeenCalledTimes(1);
  await entry.trigger("click");
  expect(host.get(".lv").element).toBe(consoleRoot.element);
  expect(host.get(open).element).toBe(entry.element);
  await host.get(`${scene} button`).trigger("click");
  expect(host.find(scene).exists()).toBe(false);
  expect(consoleRoot.isVisible()).toBe(true);
  expect(pause).toHaveBeenCalledTimes(2);
  expect(mediaPause).toHaveBeenCalledTimes(2);
  expect(play).not.toHaveBeenCalled();
});

it("取消导入后保留 Live，不提前反向转场", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const host = mount(ModeHost, { attachTo: document.body });
  await host.get(open).trigger("click");
  await flushPromises();
  await host.get(`${scene} button`).trigger("click");
  const send = host.get(".send");
  const file = new File([], "take.wav");
  Object.assign(send.element, { file });
  accept.mockResolvedValueOnce(false);
  await send.trigger("click");
  await flushPromises();
  expect(accept).toHaveBeenCalledWith(file);
  expect(host.get(".lv").isVisible()).toBe(true);
  expect(host.find(scene).exists()).toBe(false);
});

it("快速反向重建时间轴，旧计时器不会提前结束新转场", async () => {
  const wrapper = mount(ModeTransition, { props: { live: false } });
  await wrapper.setProps({ live: true });
  const first = wrapper.get(scene).element;
  await vi.advanceTimersByTimeAsync(1000);
  await wrapper.setProps({ live: false });
  expect(wrapper.get(scene).element).not.toBe(first);
  await vi.advanceTimersByTimeAsync(700);
  expect(wrapper.get(".dawn").attributes("data-direction")).toBe("night");
  await vi.advanceTimersByTimeAsync(1000);
  expect(wrapper.find(scene).exists()).toBe(false);
});

it("Esc 可跳过，其他指针操作穿透并立即收起转场，卸载清理监听", async () => {
  const wrapper = mount(ModeTransition, { props: { live: false } });
  await wrapper.setProps({ live: true });
  const escape = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  expect(escape()).toBe(false);
  await nextTick();
  expect(wrapper.find(scene).exists()).toBe(false);
  await wrapper.setProps({ live: false });
  expect(window.dispatchEvent(new Event("pointerdown", { cancelable: true }))).toBe(true);
  await nextTick();
  expect(wrapper.find(scene).exists()).toBe(false);
  await wrapper.setProps({ live: true });
  wrapper.unmount();
  expect(escape()).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("系统减少动态时直接切换，途中开启也立即结束", async () => {
  const motion = Object.assign(new EventTarget(), { matches: true });
  const query = vi.fn(() => motion);
  vi.stubGlobal("matchMedia", query);
  const wrapper = mount(ModeTransition, { props: { live: false } });
  await wrapper.setProps({ live: true });
  expect(query).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)");
  expect(wrapper.find(scene).exists()).toBe(false);
  motion.matches = false;
  await wrapper.setProps({ live: false });
  expect(wrapper.find(scene).exists()).toBe(true);
  motion.matches = true;
  motion.dispatchEvent(new Event("change"));
  await nextTick();
  expect(wrapper.find(scene).exists()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("并存的屋顶使用独立渐变，转场不伪造电平，控制台只随信号亮灯", async () => {
  const wrapper = mount({
    components: { DawnScene },
    template: `<div><DawnScene direction="dawn"/><DawnScene :level="0.45"/></div>`,
  });
  const ids = wrapper.findAll("[id]").map((el) => el.attributes("id"));
  expect(new Set(ids).size).toBe(4);
  const [overlay, consoleScene] = wrapper.findAll(".dawn");
  expect(overlay!.findAll('[fill="#bcff97"]')).toHaveLength(0);
  expect(consoleScene!.findAll('[fill="#bcff97"]')).toHaveLength(4);
  expect(consoleScene!.find(".dawn__white").exists()).toBe(false);
});
