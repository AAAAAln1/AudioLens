// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultState } from "../../../src/core/params/defaults";
import { computePeakPyramid } from "../../../src/core/visual/peaks";
import { createVisualizationState } from "../../../src/core/visual/types";
import ParameterPanel from "../../../src/ui/components/ParameterPanel.vue";
import SpectrumChart from "../../../src/ui/components/SpectrumChart.vue";
import WaveformCanvas from "../../../src/ui/components/WaveformCanvas.vue";
import { installCanvasMock } from "./canvas-mock";

enableAutoUnmount(afterEach);
let mock: ReturnType<typeof installCanvasMock>;
beforeEach(() => {
  mock = installCanvasMock();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  mock.restore();
  delete document.documentElement.dataset.theme;
});

describe("音频视图绘制", () => {
  it("移动播放头只更新叠层，不调整画布、不重复读样式，缩放和主题变化仍重画主图", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    const original = [Float32Array.from({ length: 8192 }, (_, i) => 0.2 * Math.sin(i / 11))];
    const fullSelection = createVisualizationState(original[0]!.length);
    const state = { ...fullSelection, selectionStartSample: 0, selectionEndSample: 0 };
    const wrapper = mount(WaveformCanvas, {
      props: { original, originalPeaks: computePeakPyramid(original, 48000), sampleRate: 48000, state, title: "波形" },
    });
    frames.shift()!(0);
    const width = vi.spyOn(HTMLCanvasElement.prototype, "width", "set");
    const height = vi.spyOn(HTMLCanvasElement.prototype, "height", "set");
    const styles = vi.spyOn(window, "getComputedStyle");
    const initial = { ...mock.counters };
    for (let i = 1; i <= 10; i++) {
      await wrapper.setProps({ state: { ...state, playheadSample: i * 100 } });
    }
    expect(frames).toHaveLength(0);
    expect(mock.counters.clearRect - initial.clearRect).toBe(10);
    expect(mock.counters.stroke - initial.stroke).toBe(10);
    expect(mock.counters.fillRect).toBe(initial.fillRect);
    expect(styles).not.toHaveBeenCalled();
    expect(width).not.toHaveBeenCalled();
    expect(height).not.toHaveBeenCalled();
    const playhead = { ...mock.counters };
    await wrapper.setProps({ state: { ...fullSelection, playheadSample: 1000 } });
    expect(frames).toHaveLength(0);
    expect(mock.counters.clearRect - playhead.clearRect).toBe(1);
    expect(mock.counters.stroke - playhead.stroke).toBe(3);
    expect(mock.counters.fillRect - playhead.fillRect).toBe(1);
    await wrapper.setProps({ state: { ...state, zoom: 2, selectionStartSample: 42, selectionEndSample: 320 } });
    expect(frames).toHaveLength(1);
    const beforeZoom = mock.counters.fillRect;
    frames.shift()!(16);
    expect(mock.counters.fillRect).toBeGreaterThan(beforeZoom);
    document.documentElement.dataset.theme = "light";
    await flushPromises();
    expect(frames).toHaveLength(1);
    frames.shift()!(32);
    expect(styles).toHaveBeenCalled();
    expect(width).not.toHaveBeenCalled();
    vi.stubGlobal("devicePixelRatio", 2);
    await wrapper.setProps({ state: { ...state, zoom: 3 } });
    frames.shift()!(48);
    for (const canvas of wrapper.findAll("canvas")) {
      expect(canvas.element.width).toBe(1600);
      expect(canvas.element.height).toBe(480);
    }
  });

  it("频谱首帧和后续更新使用观察到的尺寸，卸载后不再绘制", async () => {
    let notify: (entry: ResizeObserverEntry) => void;
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class implements ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          notify = (entry) => callback([entry], this);
        }
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = disconnect;
      },
    );
    const wrapper = mount(SpectrumChart, {
      props: { title: "频谱", series: [{ tone: "before", label: "输入", values: [1, 2, 3] }] },
    });
    const canvas = wrapper.get("canvas").element;
    const readWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get");
    const resize = (width: number) => {
      const size: ResizeObserverSize = { inlineSize: width, blockSize: 188 };
      const entry: ResizeObserverEntry = {
        target: canvas,
        contentRect: new DOMRect(0, 0, width, 188),
        borderBoxSize: [size],
        contentBoxSize: [size],
        devicePixelContentBoxSize: [size],
      };
      notify(entry);
    };
    await flushPromises();
    expect(mock.counters.clearRect).toBe(0);
    resize(401.8);
    expect(canvas.width).toBe(402);
    expect(canvas.height).toBe(188);
    await wrapper.setProps({ series: [{ tone: "after", label: "输出", values: [3, 2, 1] }] });
    await flushPromises();
    expect(mock.counters.clearRect).toBe(2);
    resize(538);
    expect(canvas.width).toBe(538);
    expect(readWidth).not.toHaveBeenCalled();
    wrapper.unmount();
    resize(300);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(mock.counters.clearRect).toBe(3);
  });

  it("预设下方的次要控件分批挂载，首帧保留主控、试听和生成，直达模块不等待", async () => {
    const props = { params: createDefaultState(), deferDetails: true };
    const wrapper = mount(ParameterPanel, { props });
    expect(wrapper.findAll(".parameter-panel__l1-item")).toHaveLength(4);
    expect(wrapper.find('.masters [data-param-key="loudness.preserveInput"]').exists()).toBe(true);
    expect(wrapper.findAll(".parameter-panel__actions button")).toHaveLength(2);
    expect(wrapper.find(".parameter-panel__rack").exists()).toBe(false);
    await vi.waitFor(() => expect(wrapper.findAll(".module-accordion")).toHaveLength(15));
    expect(wrapper.find("#preset-name").exists()).toBe(true);
    const direct = mount(ParameterPanel, { props: { ...props, selectedModule: "eq" } });
    expect(direct.find('[data-module="eq"] [data-param-key]').exists()).toBe(true);
  });
});
