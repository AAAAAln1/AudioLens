// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, reactive, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UiMode } from "../../../src/app/useUiPrefs";
import { useViewPosition } from "../../../src/app/useViewPosition";
import type { AppView } from "../../../src/ui/types";

function setup(observable = true) {
  const sessionId = ref(1);
  const props = reactive<{ view: AppView; mode: UiMode }>({ view: "diagnosis", mode: "simple" });
  const observers: LayoutObserver[] = [];
  const frames: FrameRequestCallback[] = [];
  // 手动派发布局和下一帧，覆盖视图被替换后仍收到旧回调的情况。
  class LayoutObserver {
    disconnect = vi.fn();
    observe = vi.fn();
    constructor(readonly notify: () => void) {
      observers.push(this);
    }
  }
  vi.stubGlobal("ResizeObserver", observable ? LayoutObserver : undefined);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  const wrapper = mount(
    defineComponent({
      setup() {
        const host = useViewPosition(props);
        return () =>
          h("main", [
            h("h2", { class: "console__context-title", tabindex: -1 }, props.view),
            h("section", { ref: host }, [h("input"), h("div", { "aria-modal": "true" }, [h("button")])]),
          ]);
      },
    }),
    { attachTo: document.body, global: { provide: { audioLensIdentity: { sessionId } } } },
  );
  const move = async (view: AppView, mode: UiMode = props.mode) => {
    Object.assign(props, { view, mode });
    await flushPromises();
  };
  const layout = () => observers.at(-1)!.notify();
  return { wrapper, sessionId, move, layout, observers, frames, host: wrapper.get("section").element as HTMLElement };
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("视图滚动和焦点恢复", () => {
  it("布局完成后才置顶和聚焦标题，返回参数页时恢复原位置", async () => {
    const { host, move, observers, layout, wrapper, frames } = setup();
    host.scrollTop = 62;
    await move("parameter");
    expect(observers[0]!.observe).toHaveBeenCalledWith(host);
    expect(host.scrollTop).toBe(62);
    layout();
    expect(host.scrollTop).toBe(0);
    expect(document.activeElement).toBe(wrapper.get("h2").element);
    expect(observers[0]!.disconnect).toHaveBeenCalledOnce();
    host.scrollTop = 187;
    await move("verify");
    layout();
    expect(host.scrollTop).toBe(0);
    await move("parameter");
    layout();
    expect(host.scrollTop).toBe(187);
    host.scrollTop = 100;
    frames.shift()!(16);
    expect(host.scrollTop).toBe(187);
    wrapper.unmount();
  });

  it.each(["wheel", "pointerdown", "keydown"])("分批加载期间发生 %s 时不覆盖用户的新位置", async (event) => {
    const { host, move, layout, observers, wrapper } = setup();
    await move("parameter");
    layout();
    host.scrollTop = 2300;
    await move("verify");
    layout();
    const panel = document.createElement("div");
    panel.className = "parameter-panel";
    panel.dataset.mounting = "";
    host.appendChild(panel);
    await move("parameter");
    const observer = observers.at(-1)!;
    expect(observer.observe).not.toHaveBeenCalled();
    host.dispatchEvent(new Event(event));
    host.scrollTop = 72;
    delete panel.dataset.mounting;
    await flushPromises();
    expect(observer.observe).not.toHaveBeenCalled();
    observer.notify();
    expect(host.scrollTop).toBe(72);
    wrapper.unmount();
  });

  it("按模式分别保存滚动值，更换文件清除旧位置并取消待执行的帧", async () => {
    const { host, move, sessionId, layout, frames, wrapper } = setup();
    await move("parameter");
    layout();
    host.scrollTop = 82;
    await move("parameter", "pro");
    layout();
    expect(host.scrollTop).toBe(0);
    host.scrollTop = 217;
    await move("parameter", "simple");
    layout();
    expect(host.scrollTop).toBe(82);
    sessionId.value++;
    await flushPromises();
    layout();
    frames.shift()!(16);
    expect(host.scrollTop).toBe(0);
    await move("parameter", "pro");
    layout();
    expect(host.scrollTop).toBe(0);
    wrapper.unmount();
  });

  it("快速切页和卸载都会断开观察器，过期通知不能写入位置", async () => {
    const { host, move, observers, wrapper } = setup();
    await move("parameter");
    await move("verify");
    expect(observers[0]!.disconnect).toHaveBeenCalledOnce();
    host.scrollTop = 72;
    observers[0]!.notify();
    expect(host.scrollTop).toBe(72);
    wrapper.unmount();
    expect(observers[1]!.disconnect).toHaveBeenCalledOnce();
    observers[1]!.notify();
    expect(host.scrollTop).toBe(72);
  });

  it("保留一键增强弹窗以及等待布局期间用户选中的控件焦点", async () => {
    const { host, move, layout, wrapper } = setup();
    const modal = host.querySelector("button")!;
    modal.focus();
    await move("parameter");
    layout();
    expect(document.activeElement).toBe(modal);
    modal.blur();
    await move("verify");
    const input = host.querySelector("input")!;
    input.focus();
    layout();
    expect(document.activeElement).toBe(input);
    wrapper.unmount();
  });

  it("缺少 ResizeObserver 时在 DOM 更新后直接恢复", async () => {
    const { host, move, wrapper } = setup(false);
    host.scrollTop = 47;
    await move("parameter");
    expect(host.scrollTop).toBe(0);
    await move("diagnosis");
    expect(host.scrollTop).toBe(47);
    expect(document.activeElement).toBe(wrapper.get("h2").element);
    wrapper.unmount();
  });
});
