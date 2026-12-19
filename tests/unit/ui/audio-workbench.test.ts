// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import AudioWorkbench from "../../../src/ui/components/AudioWorkbench.vue";
import { computePeaks } from "../../../src/app/visual-jobs";
import { installCanvasMock, waitFor } from "./canvas-mock";
import { measurementFixture } from "../agent/measurement-fixture";

let mock: ReturnType<typeof installCanvasMock>;

beforeEach(() => {
  mock = installCanvasMock();
});

afterEach(() => {
  mock.restore();
});

/**
 * 构造 0.1s 双声道正弦。
 *
 * @param gain 增益
 * @returns 声道
 */
function audio(gain = 0.4): Float32Array[] {
  const length = 4800;
  const left = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    left[i] = gain * Math.sin((2 * Math.PI * 800 * i) / 48000);
  }
  return [left, left.slice()];
}

/**
 * 派发滚轮事件（VTU 无法覆盖只读修饰键）。
 *
 * @param element 元素
 * @param init 事件参数
 */
function dispatchWheel(element: Element, init: WheelEventInit): void {
  element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init }));
}

describe("AudioWorkbench 可视化编排", () => {
  it("computePeaks 可直接计算", async () => {
    const peaks = await computePeaks(audio(), 48000);
    expect(peaks.length).toBe(4800);
  });

  it("渲染波形/频谱/分析器/电平表并响应全部交互", async () => {
    const original = audio(0.4);
    const processed = audio(0.2);
    const wrapper = mount(AudioWorkbench, {
      props: {
        originalChannels: original,
        processedChannels: processed,
        sampleRate: 48000,
        measurement: measurementFixture({ peakDb: -8, lufs: -18 }),
        processedMeasurement: measurementFixture({ peakDb: -14, lufs: -16 }),
        matchGainDb: -2,
        displayHeight: 280,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await flushPromises();
    if (wrapper.find(".waveform__status").exists()) {
      throw new Error(`波形未就绪：${wrapper.text()}`);
    }
    expect(mock.counters.fillRect).toBeGreaterThan(0);
    expect(wrapper.get('[data-testid="waveform-summary"]').text()).toContain("波形图");
    expect(mock.counters.fillText).toBeGreaterThan(0);

    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text().trim() === label);
    const radio = (group: string, label: string) =>
      wrapper
        .get(`#${group}`)
        .findAll("button[role='radio']")
        .find((entry) => entry.text().trim() === label);

    expect(wrapper.get("#visual-overlay").attributes("role")).toBe("radiogroup");
    await radio("visual-overlay", "处理后")?.trigger("click");
    await radio("visual-channels", "单声道")?.trigger("click");
    await radio("visual-fft", "4096")?.trigger("click");
    await radio("visual-hop", "1024")?.trigger("click");
    await radio("visual-colormap", "Viridis")?.trigger("click");
    await radio("visual-freqscale", "线性")?.trigger("click");
    await wrapper.get('button[aria-label="放大"]').trigger("click");
    await wrapper.get('button[aria-label="缩小"]').trigger("click");
    await button("适配窗口")?.trigger("click");
    await wrapper.get('button[role="switch"][aria-label="跟随播放头"]').trigger("click");

    const waveform = wrapper.get(".waveform__stage");
    await waveform.trigger("pointerdown", { clientX: 200, clientY: 80, button: 0, pointerId: 1 });
    await waveform.trigger("pointermove", { clientX: 480, clientY: 80, pointerId: 1 });
    await waveform.trigger("pointerup", { clientX: 480, clientY: 80, pointerId: 1 });
    await waveform.trigger("pointerdown", { clientX: 300, clientY: 80, button: 0, pointerId: 2, shiftKey: true });
    await waveform.trigger("pointermove", { clientX: 600, clientY: 80, pointerId: 2, shiftKey: true });
    await waveform.trigger("pointerup", { clientX: 600, clientY: 80, pointerId: 2 });
    dispatchWheel(waveform.element, { deltaY: -100, ctrlKey: true, clientX: 400 });
    dispatchWheel(waveform.element, { deltaY: 100, shiftKey: true, clientX: 400 });
    await waveform.trigger("keydown", { key: "ArrowRight" });
    await waveform.trigger("keydown", { key: "ArrowLeft", shiftKey: true });
    await waveform.trigger("keydown", { key: "Home" });
    await waveform.trigger("keydown", { key: "End" });
    await waveform.trigger("dblclick");
    expect(wrapper.get('[data-testid="waveform-summary"]').text()).toContain("选区");

    await button("频谱图")?.trigger("click");
    await waitFor(() => wrapper.find('[data-testid="spectrogram-summary"]').exists());
    await waitFor(() => wrapper.get('[data-testid="spectrogram-summary"]').text().includes("帧"));
    const spectrogram = wrapper.get(".spectrogram__stage");
    await spectrogram.trigger("pointermove", { clientX: 300, clientY: 100 });
    await spectrogram.trigger("pointerdown", { clientX: 200, clientY: 100, button: 0, pointerId: 3 });
    await spectrogram.trigger("pointermove", { clientX: 500, clientY: 100, pointerId: 3 });
    await spectrogram.trigger("pointerup", { clientX: 500, clientY: 100, pointerId: 3 });
    dispatchWheel(spectrogram.element, { deltaY: -100, ctrlKey: true, clientX: 300 });
    dispatchWheel(spectrogram.element, { deltaY: 100, shiftKey: true, clientX: 300 });

    await button("分析器")?.trigger("click");
    await waitFor(() => wrapper.find('[data-testid="analyzer-summary"]').exists());
    await new Promise((resolve) => setTimeout(resolve, 450));
    await flushPromises();
    await wrapper.get(".analyzer__stage").trigger("pointermove", { clientX: 320, clientY: 80 });
    await wrapper.get(".analyzer__stage").trigger("pointerleave");

    await button("分屏")?.trigger("click");
    expect(wrapper.find(".waveform__stage").exists()).toBe(true);
    expect(wrapper.find(".spectrogram__stage").exists()).toBe(true);

    await button("复合")?.trigger("click");
    expect(wrapper.find(".waveform__stage").exists()).toBe(true);
    expect(wrapper.find(".spectrogram__stage").exists()).toBe(true);
    // 复合模式下等待频谱图算完：此时初始加载已写入待播数据，点击循环才会触发加载失败。
    await waitFor(() => wrapper.get('[data-testid="spectrogram-summary"]').text().includes("帧"), 20000);

    await wrapper.get('button[aria-label="电平与响度"]').trigger("click");
    await flushPromises();
    const meterToggle = wrapper.findAll(".level-meter button").find((entry) => entry.text().trim() === "原声");
    await meterToggle?.trigger("click");
    const meterReset = wrapper.findAll(".level-meter button").find((entry) => entry.text().trim() === "复位峰值");
    await meterReset?.trigger("click");

    // 播放控制需要加载音频缓冲；jsdom 没有 AudioContext，加载失败必须显示可视化错误。
    // 复合模式下初始加载可能仍在进行，重试点击直到错误出现。
    for (let attempt = 0; attempt < 5 && !wrapper.find('[data-testid="visual-error"]').exists(); attempt += 1) {
      await wrapper.get('button[aria-label="循环：关"]').trigger("click");
      await new Promise((resolve) => setTimeout(resolve, 300));
      await flushPromises();
    }
    await waitFor(() => wrapper.find('[data-testid="visual-error"]').exists(), 20000);
    expect(wrapper.get('[data-testid="visual-error"]').text()).toContain("AudioContext");
    await wrapper.get('button[aria-label="停止"]').trigger("click");
    await wrapper.get('button[aria-label="静音"]').trigger("click");
    await wrapper.get("#transport-volume .al-fader__value").trigger("click");
    const volumeInput = wrapper.get("#transport-volume .al-fader__input");
    await volumeInput.setValue("0.4");
    await volumeInput.trigger("keydown", { key: "Enter" });
    await button("1.5×")?.trigger("click");
    await button("原声 A")?.trigger("click");
    await button("处理后 B")?.trigger("click");
    await wrapper.get('button[aria-label="播放"]').trigger("click");
    await flushPromises();

    wrapper.unmount();
  });

  it("空音频显示空状态且不崩溃", () => {
    const wrapper = mount(AudioWorkbench, {
      props: {
        originalChannels: [],
        processedChannels: [],
        sampleRate: 48000,
        measurement: null,
      },
    });
    expect(wrapper.text()).toContain("导入音频后可查看波形");
    wrapper.unmount();
  });
});
