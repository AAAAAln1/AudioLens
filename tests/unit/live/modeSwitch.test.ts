// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ModeHost from "../../../src/ui/live/ModeHost.vue";
import ModeTransition from "../../../src/ui/live/ModeTransition.vue";
import DawnScene from "../../../src/ui/live/DawnScene.vue";
import { waitFor } from "../../../src/ui/live/modeSwitch";
import { liveText as l } from "../../../src/ui/i18n/catalog/live";

interface StudioState {
  landing: boolean;
  loaded: boolean;
  title: string;
  edits: boolean;
  audio: boolean;
  pauses: number;
  imports: string[];
}
interface LiveState {
  recording: boolean;
  task: "" | "draft" | "history";
  stopMode: "save" | "fail";
  recoverable: boolean;
  media: boolean;
  back: number;
  stops: number;
}
const state = vi.hoisted(() => ({ studio: {} as StudioState, live: {} as LiveState }));

vi.mock("../../../src/App.vue", async () => {
  const { reactive } = await import("vue");
  state.studio = reactive({
    landing: true,
    loaded: false,
    title: "",
    edits: false,
    audio: false,
    pauses: 0,
    imports: [] as string[],
  });
  return {
    default: {
      inject: ["openLive"],
      data() {
        return { s: state.studio };
      },
      methods: {
        pause() {
          state.studio.pauses++;
        },
        async importLiveFile(file: File) {
          state.studio.imports.push(file.name);
          state.studio.title = file.name;
          state.studio.loaded = true;
          return true;
        },
      },
      template: `<div class="console" :class="{ 'console--landing': s.landing, 'console--audio': s.loaded }">
        <audio v-if="s.audio" />
        <span v-if="!s.landing" class="console__menu-file" :title="s.title">{{ s.title || "尚未导入音频" }}</span>
        <button data-testid="open-live" type="button" @click="openLive()">Live</button>
        <button data-testid="undo-button" type="button" :disabled="!s.edits">撤销</button>
      </div>`,
    },
  };
});
vi.mock("../../../src/app/live/nativeGate", () => ({ nativeAvailable: () => false }));
vi.mock("../../../src/app/live/nativeQuick", () => ({ quickAvailable: () => false }));
vi.mock("../../../src/ui/live/LiveConsole.vue", async () => {
  const { reactive } = await import("vue");
  state.live = reactive({
    recording: false,
    task: "" as "" | "draft" | "history",
    stopMode: "save" as "save" | "fail",
    recoverable: false,
    media: false,
    back: 0,
    stops: 0,
  });
  return {
    __esModule: true,
    default: {
      props: ["visible", "back"],
      data() {
        return { s: state.live };
      },
      methods: {
        stopRecord() {
          this.s.stops++;
          if (this.s.stopMode === "fail" || this.s.recoverable) return;
          // 真实落盘与校验慢于第一次轮询，验证停止保存会持续等待而不是提前返回。
          window.setTimeout(() => {
            this.s.recording = false;
          }, 80);
        },
        leave() {
          this.s.back++;
          this.back();
        },
      },
      template: `<main class="lv" data-testid="live" tabindex="-1">
        <div class="lv-top">
          <button data-testid="live-back" type="button" @click="leave">返回</button>
          <strong v-if="s.recording">{{ s.recoverable ? l.recoverable : "正在录制" }}</strong>
          <button data-testid="live-record" type="button" :class="{ 'lv-danger': s.recording }" @click="stopRecord">
            {{ s.recording ? "停止录制" : "开始录制" }}
          </button>
          <output v-if="s.recording" data-testid="record-time">1.00 s</output>
        </div>
        <p v-if="s.task === 'draft'" role="status">图示均衡器有未保存的编辑。</p>
        <details><summary>应用记录 · {{ s.task === "history" ? 2 : 0 }}</summary></details>
        <audio v-if="s.media" />
      </main>`,
      setup() {
        return { l };
      },
    },
  };
});

enableAutoUnmount(afterEach);
beforeEach(() => {
  Object.assign(state.studio, {
    landing: true,
    loaded: false,
    title: "",
    edits: false,
    audio: false,
    pauses: 0,
    imports: [],
  });
  Object.assign(state.live, {
    recording: false,
    task: "",
    stopMode: "save",
    recoverable: false,
    media: false,
    back: 0,
    stops: 0,
  });
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const open = '[data-testid="open-live"]';
const dialog = '[role="alertdialog"]';
const live = '[data-testid="live"]';
const scene = '[data-testid="mode-transition"]';

function dialogButton(host: ReturnType<typeof mount>, label: string) {
  const button = host.findAll(`${dialog} button`).find((item) => item.text() === label);
  if (!button) throw Error(`缺少按钮 ${label}`);
  return button;
}

function mediaTime(element: HTMLMediaElement, initial: number) {
  let time = initial;
  Object.defineProperty(element, "currentTime", {
    configurable: true,
    get: () => time,
    set: (value: number) => {
      time = value;
    },
  });
  return {
    get: () => time,
    reset: () => {
      time = 0;
    },
  };
}

describe("ModeHost 冲突守卫、时间线与焦点", () => {
  it("Studio 未保存任务先确认，取消/继续留在当前会话，停止并保存后才切换", async () => {
    const mediaPause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    state.studio.landing = false;
    state.studio.loaded = true;
    state.studio.title = "voice.wav";
    state.studio.audio = true;
    const host = mount(ModeHost, { attachTo: document.body });
    const entry = host.get(open);
    await entry.trigger("click");
    await nextTick();
    expect(host.find(live).exists()).toBe(false);
    expect(host.find(dialog).exists()).toBe(true);
    expect(host.get(dialog).text()).toContain(l.switchGuard.titleTask);
    expect(host.findAll(`${dialog} button`).map((item) => item.text())).toEqual([
      l.switchGuard.continue,
      l.switchGuard.stopSave,
      l.switchGuard.cancel,
    ]);
    expect(document.activeElement).toBe(dialogButton(host, l.switchGuard.cancel).element);
    expect(host.get(".mode-shell").attributes()).toHaveProperty("inert");

    // 取消：维持 Studio 会话和焦点，不暂停播放。
    await dialogButton(host, l.switchGuard.cancel).trigger("click");
    await nextTick();
    expect(host.find(dialog).exists()).toBe(false);
    expect(host.find(live).exists()).toBe(false);
    expect(host.get(".mode-shell").attributes()).not.toHaveProperty("hidden");
    expect(host.get(".mode-shell").attributes()).not.toHaveProperty("inert");
    expect(document.activeElement).toBe(entry.element);
    expect(state.studio.pauses).toBe(0);
    expect(mediaPause).not.toHaveBeenCalled();

    // 继续：留在当前任务，不切换。
    await entry.trigger("click");
    await nextTick();
    await dialogButton(host, l.switchGuard.continue).trigger("click");
    await nextTick();
    expect(host.find(dialog).exists()).toBe(false);
    expect(host.find(live).exists()).toBe(false);
    expect(state.studio.pauses).toBe(0);

    // 停止并保存：保留 Studio 实例并进入 Live，只暂停一次且不自动播放。
    await entry.trigger("click");
    await nextTick();
    await dialogButton(host, l.switchGuard.stopSave).trigger("click");
    await flushPromises();
    await nextTick();
    expect(host.find(dialog).exists()).toBe(false);
    expect(host.get(live).isVisible()).toBe(true);
    expect(host.get(".mode-shell").attributes()).toHaveProperty("hidden");
    expect(host.get(".dawn").attributes("data-direction")).toBe("dawn");
    expect(state.studio.pauses).toBe(1);
    expect(mediaPause).toHaveBeenCalledTimes(1);
    expect(play).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(host.get(live).element);
    expect(host.get(".mode-announce").text()).toBe(l.modeStatus.live);
  });

  it("键盘焦点在确认框内循环，Esc 等价于取消并归还焦点", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    state.studio.landing = false;
    state.studio.loaded = true;
    state.studio.title = "voice.wav";
    state.studio.edits = true;
    const host = mount(ModeHost, { attachTo: document.body });
    const entry = host.get(open);
    await entry.trigger("click");
    await nextTick();
    const cancel = dialogButton(host, l.switchGuard.cancel);
    cancel.element.focus();
    await host.get(dialog).trigger("keydown", { key: "Tab" });
    expect(document.activeElement).toBe(dialogButton(host, l.switchGuard.continue).element);
    await host.get(dialog).trigger("keydown", { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(cancel.element);
    await host.get(dialog).trigger("keydown", { key: "Escape" });
    await nextTick();
    expect(host.find(dialog).exists()).toBe(false);
    expect(host.find(live).exists()).toBe(false);
    expect(document.activeElement).toBe(entry.element);
  });

  it("Live 录制中返回先询问：取消保持录制，停止并保存后等待结束再切换并暂停声音", async () => {
    const mediaPause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    state.live.recording = true;
    state.live.media = true;
    const host = mount(ModeHost, { attachTo: document.body });
    const entry = host.get(open);
    await entry.trigger("click");
    await flushPromises();
    await nextTick();
    const backButton = host.get('[data-testid="live-back"]');
    await backButton.trigger("click");
    await nextTick();
    expect(state.live.back).toBe(0);
    expect(host.get(live).isVisible()).toBe(true);
    expect(state.live.recording).toBe(true);
    expect(host.find(dialog).exists()).toBe(true);
    expect(host.get(dialog).text()).toContain(l.switchGuard.titleRecording);
    expect(document.activeElement).toBe(dialogButton(host, l.switchGuard.cancel).element);

    await dialogButton(host, l.switchGuard.cancel).trigger("click");
    await nextTick();
    expect(host.find(dialog).exists()).toBe(false);
    expect(state.live.back).toBe(0);
    expect(state.live.stops).toBe(0);
    expect(state.live.recording).toBe(true);
    expect(host.get(live).isVisible()).toBe(true);
    expect(document.activeElement).toBe(backButton.element);

    await backButton.trigger("click");
    await nextTick();
    await dialogButton(host, l.switchGuard.stopSave).trigger("click");
    expect(state.live.stops).toBe(1);
    await vi.waitFor(() => expect(state.live.back).toBe(1), { timeout: 3000 });
    await flushPromises();
    await nextTick();
    expect(host.find(dialog).exists()).toBe(false);
    expect(host.get(live).isVisible()).toBe(false);
    expect(host.get(".mode-shell").attributes()).not.toHaveProperty("hidden");
    expect(host.get(".dawn").attributes("data-direction")).toBe("night");
    expect(document.activeElement).toBe(entry.element);
    expect(mediaPause).toHaveBeenCalled();
    expect(state.live.recording).toBe(false);
    expect(play).not.toHaveBeenCalled();
    expect(host.get(".mode-announce").text()).toBe(l.modeStatus.studio);
  });

  it("Live 未保存调整需确认，无法停止保存时留在当前会话并显示错误", async () => {
    state.live.task = "history";
    const host = mount(ModeHost, { attachTo: document.body });
    await host.get(open).trigger("click");
    await flushPromises();
    await nextTick();
    await host.get('[data-testid="live-back"]').trigger("click");
    await nextTick();
    expect(host.find(dialog).exists()).toBe(true);
    expect(host.get(dialog).text()).toContain(l.switchGuard.titleTask);
    await dialogButton(host, l.switchGuard.stopSave).trigger("click");
    await vi.waitFor(() => expect(state.live.back).toBe(1), { timeout: 3000 });
    await flushPromises();
    await nextTick();
    expect(host.get(live).isVisible()).toBe(false);

    // 无法完成停止并保存（分段不完整）时保留当前会话并给出可读错误。
    await host.get(open).trigger("click");
    await flushPromises();
    await nextTick();
    state.live.recording = true;
    state.live.recoverable = true;
    await host.get('[data-testid="live-back"]').trigger("click");
    await nextTick();
    await dialogButton(host, l.switchGuard.stopSave).trigger("click");
    await vi.waitFor(() => expect(host.get('[role="alert"]').exists()).toBe(true), { timeout: 2000 });
    expect(host.get(dialog).exists()).toBe(true);
    expect(host.get(dialog).text()).toContain(l.switchGuard.saveFailed);
    expect(host.get(live).isVisible()).toBe(true);
    expect(state.live.back).toBe(1);
    await dialogButton(host, l.switchGuard.cancel).trigger("click");
    await nextTick();
    expect(host.find(dialog).exists()).toBe(false);
    expect(host.get(live).isVisible()).toBe(true);
  });

  it("快速往返丢弃旧焦点，记录并恢复播放位置但不自动播放", async () => {
    const mediaPause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    state.studio.landing = false;
    state.studio.audio = true;
    const host = mount(ModeHost, { attachTo: document.body });
    const entry = host.get(open);
    const audio = host.get(".console audio").element as HTMLAudioElement;
    const timeline = mediaTime(audio, 42.5);

    await entry.trigger("click");
    await flushPromises();
    await nextTick();
    expect(host.find(live).exists()).toBe(true);
    expect(mediaPause).toHaveBeenCalledTimes(1);
    timeline.reset();

    // 不在两次 nextTick 之间等待，模拟快速往返。
    host.get('[data-testid="live-back"]').element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    entry.element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
    await flushPromises();
    await nextTick();
    expect(host.findAll(live)).toHaveLength(1);
    expect(host.get(live).isVisible()).toBe(true);
    expect(host.get(".mode-shell").attributes()).toHaveProperty("hidden");
    expect(document.activeElement).toBe(host.get(live).element);
    expect(mediaPause).toHaveBeenCalledTimes(2);
    expect(play).not.toHaveBeenCalled();

    host.get('[data-testid="live-back"]').element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
    await flushPromises();
    await nextTick();
    expect(host.get(live).isVisible()).toBe(false);
    expect(host.get(".mode-shell").attributes()).not.toHaveProperty("hidden");
    expect(document.activeElement).toBe(entry.element);
    expect(timeline.get()).toBe(42.5);
    expect(play).not.toHaveBeenCalled();
  });

  it("跳过转场立即可用，焦点落到目标模式且装饰层不拦截指针", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const host = mount(ModeHost, { attachTo: document.body });
    await host.get(open).trigger("click");
    await flushPromises();
    await nextTick();
    expect(host.find(scene).exists()).toBe(true);
    const skip = host.get(`${scene} button`);
    expect(skip.attributes("aria-keyshortcuts")).toBe("Escape");
    skip.element.focus();
    expect(document.activeElement).toBe(skip.element);
    await skip.trigger("click");
    await nextTick();
    expect(host.find(scene).exists()).toBe(false);
    expect(document.activeElement).toBe(host.get(live).element);
  });
});

describe("切换等待与中止", () => {
  it("等待首个轮询未就绪时继续观察，超时或中止才返回 false", async () => {
    const controller = new AbortController();
    let ready = false;
    const waiting = waitFor(() => ready, controller.signal, 2000);
    window.setTimeout(() => {
      ready = true;
    }, 90);
    await expect(waiting).resolves.toBe(true);
    await expect(waitFor(() => false, controller.signal, 80)).resolves.toBe(false);
    const aborted = new AbortController();
    const pending = waitFor(() => false, aborted.signal, 5000);
    aborted.abort();
    await expect(pending).resolves.toBe(false);
  });
});

describe("DawnScene 双猫编排", () => {
  it("双向转场包含白猫、月落、低位暖光与黑猫，静态晨景不渲染夜景层", async () => {
    const wrapper = mount({
      components: { DawnScene },
      template: `<div>
        <DawnScene direction="dawn" />
        <DawnScene direction="night" />
        <DawnScene :level="0.45" />
      </div>`,
    });
    const [dawn, night, hero] = wrapper.findAll(".dawn");
    for (const part of ["moon", "sun", "white", "cat", "warm"]) {
      expect(dawn!.find(`.dawn__${part}`).exists()).toBe(true);
      expect(night!.find(`.dawn__${part}`).exists()).toBe(true);
    }
    expect(dawn!.attributes("data-direction")).toBe("dawn");
    expect(night!.attributes("data-direction")).toBe("night");
    expect(hero!.find(".dawn__white").exists()).toBe(false);
    expect(hero!.find(".dawn__night").exists()).toBe(false);
    expect(hero!.find(".dawn__warm").exists()).toBe(true);
    expect(hero!.find(".dawn__cat").exists()).toBe(true);
    // 三个并存场景共享两份渐变结构，但每个实例的 id 独立。
    const ids = wrapper.findAll("[id]").map((el) => el.attributes("id"));
    expect(new Set(ids).size).toBe(6);
  });

  it("转场层先渲染场景再清理，重复切换不遗留多个转场实例", async () => {
    const wrapper = mount(ModeTransition, { props: { live: false } });
    await wrapper.setProps({ live: true });
    expect(wrapper.findAll(scene)).toHaveLength(1);
    expect(wrapper.get(".dawn").attributes("data-direction")).toBe("dawn");
    await wrapper.setProps({ live: false });
    expect(wrapper.findAll(scene)).toHaveLength(1);
    expect(wrapper.get(".dawn").attributes("data-direction")).toBe("night");
    wrapper.unmount();
  });
});
