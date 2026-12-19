// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import PanelSeparator from "../../../src/ui/components/PanelSeparator.vue";
import TransportBar from "../../../src/ui/components/TransportBar.vue";
import LevelMeter from "../../../src/ui/components/LevelMeter.vue";
import SettingsDialog from "../../../src/ui/components/SettingsDialog.vue";
import WaveformCanvas from "../../../src/ui/components/WaveformCanvas.vue";
import SpectrogramCanvas from "../../../src/ui/components/SpectrogramCanvas.vue";
import SpectrumAnalyzer from "../../../src/ui/components/SpectrumAnalyzer.vue";
import { computePeakPyramid } from "../../../src/core/visual/peaks";
import { computeSpectrogram } from "../../../src/core/visual/spectrogram";
import { createVisualizationState } from "../../../src/core/visual/types";
import { measurementFixture } from "../agent/measurement-fixture";

/**
 * 构造 0.05s 正弦。
 *
 * @returns 声道
 */
function channels(): Float32Array[] {
  const length = 2400;
  const left = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    left[i] = 0.3 * Math.sin((2 * Math.PI * 1000 * i) / 48000);
  }
  return [left, left.slice()];
}

describe("PanelSeparator", () => {
  it("键盘调整、边界与双击恢复默认", async () => {
    const wrapper = mount(PanelSeparator, {
      props: {
        orientation: "vertical",
        value: 260,
        min: 200,
        max: 420,
        label: "调整左侧栏",
        defaultValue: 260,
      },
    });
    const separator = wrapper.get('[role="separator"]');
    expect(separator.attributes("aria-valuemin")).toBe("200");
    expect(separator.attributes("aria-valuemax")).toBe("420");
    expect(separator.attributes("aria-valuenow")).toBe("260");
    await separator.trigger("keydown", { key: "ArrowRight" });
    expect(wrapper.emitted("update:value")?.[0]).toEqual([268]);
    await separator.trigger("keydown", { key: "ArrowRight", shiftKey: true });
    expect(wrapper.emitted("update:value")?.[1]).toEqual([284]);
    await separator.trigger("keydown", { key: "Home" });
    expect(wrapper.emitted("update:value")?.[2]).toEqual([200]);
    await separator.trigger("keydown", { key: "End" });
    expect(wrapper.emitted("update:value")?.[3]).toEqual([420]);
    await separator.trigger("dblclick");
    expect(wrapper.emitted("reset")).toHaveLength(1);
    wrapper.unmount();
  });

  it("Pointer 拖动、取消与水平方向键盘调整", async () => {
    const wrapper = mount(PanelSeparator, {
      props: {
        orientation: "horizontal",
        value: 72,
        min: 56,
        max: 160,
        label: "调整播放器高度",
        defaultValue: 72,
      },
    });
    const separator = wrapper.get('[role="separator"]');
    const element = separator.element as HTMLElement;
    Object.defineProperty(element, "setPointerCapture", { value: vi.fn() });
    Object.defineProperty(element, "hasPointerCapture", { value: vi.fn(() => true) });
    Object.defineProperty(element, "releasePointerCapture", { value: vi.fn() });
    await separator.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    await separator.trigger("pointermove", { clientY: 140, pointerId: 1 });
    expect(wrapper.emitted("update:value")?.[0]).toEqual([112]);
    await separator.trigger("pointerup", { clientY: 140, pointerId: 1 });
    expect(wrapper.emitted("commit")?.[0]).toEqual([112]);
    await separator.trigger("pointerdown", { clientY: 100, pointerId: 2, button: 2 });
    await separator.trigger("pointermove", { clientY: 160, pointerId: 2 });
    expect(wrapper.emitted("update:value")).toHaveLength(1);
    await separator.trigger("pointerdown", { clientY: 100, pointerId: 3, button: 0 });
    await separator.trigger("pointercancel", { clientY: 100, pointerId: 3 });
    await separator.trigger("keydown", { key: "ArrowDown" });
    expect(wrapper.emitted("update:value")?.[1]).toEqual([80]);
    await separator.trigger("keydown", { key: "ArrowUp", shiftKey: true });
    expect(wrapper.emitted("update:value")?.[2]).toEqual([56]);
    await separator.trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("update:value")).toHaveLength(3);
    wrapper.unmount();
  });
});

describe("可视化组件", () => {
  it("波形图提供文本摘要且不逐采样 DOM", () => {
    const data = channels();
    const peaks = computePeakPyramid(data, 48000);
    const wrapper = mount(WaveformCanvas, {
      props: {
        title: "波形图",
        original: data,
        processed: [],
        sampleRate: 48000,
        originalPeaks: peaks,
        processedPeaks: null,
        state: createVisualizationState(data[0]?.length ?? 0),
      },
    });
    expect(wrapper.get('[data-testid="waveform-summary"]').text()).toContain("波形图");
    expect(wrapper.findAll("canvas")).toHaveLength(2);
    expect(wrapper.get('[role="application"]').attributes("tabindex")).toBe("0");
    wrapper.unmount();
  });

  it("流式模式（声道为空）用 totalSamples 显示时长", () => {
    const peaks = computePeakPyramid(channels(), 48000);
    const wrapper = mount(WaveformCanvas, {
      props: {
        title: "波形图",
        original: [],
        processed: [],
        sampleRate: 48000,
        originalPeaks: peaks,
        processedPeaks: null,
        totalSamples: 48000 * 90,
        state: createVisualizationState(48000 * 90),
      },
    });
    expect(wrapper.get('[data-testid="waveform-summary"]').text()).toContain("1:30.000");
    wrapper.unmount();
  });

  it("频谱图与频谱分析器提供文本摘要", () => {
    const data = channels();
    const spectrogram = computeSpectrogram(data[0] ?? new Float32Array(0), 48000, { fftSize: 2048, hopSize: 512 });
    const spectrogramWrapper = mount(SpectrogramCanvas, {
      props: {
        title: "频谱图",
        data: spectrogram,
        sampleRate: 48000,
        totalSamples: data[0]?.length ?? 0,
        state: createVisualizationState(data[0]?.length ?? 0),
      },
    });
    expect(spectrogramWrapper.get('[data-testid="spectrogram-summary"]').text()).toContain("频谱图");
    const analyzerWrapper = mount(SpectrumAnalyzer, {
      props: {
        title: "频谱分析器",
        original: [0, -10, -20, -30],
        processed: null,
        fftSize: 2048,
        sampleRate: 48000,
        freqScale: "log",
      },
    });
    expect(analyzerWrapper.get('[data-testid="analyzer-summary"]').text()).toContain("频谱分析器");
    spectrogramWrapper.unmount();
    analyzerWrapper.unmount();
  });

  it("电平表显示真实峰值与响度并可复位", async () => {
    const data = channels();
    const wrapper = mount(LevelMeter, {
      props: {
        title: "电平与响度",
        channels: data,
        processedChannels: [],
        measurement: measurementFixture({ peakDb: -10, lufs: -16, truePeakDbtp: -1 }),
        sampleRate: 48000,
        playheadSample: data[0]?.length ?? 0,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(wrapper.text()).toContain("LUFS-I");
    expect(wrapper.get('[data-testid="level-meter-summary"]').text()).toContain("-16.0");
    expect(wrapper.findAll('[role="meter"]')).toHaveLength(2);
    const reset = wrapper.findAll("button").find((button) => button.text() === "复位峰值");
    await reset?.trigger("click");
    expect(wrapper.get('[data-testid="level-meter-summary"]').text()).toContain("-120.0");
    wrapper.unmount();
  });
});

describe("TransportBar", () => {
  it("播放/暂停/停止、循环、音量、速率与 A/B 均派发事件", async () => {
    const wrapper = mount(TransportBar, {
      props: {
        snapshot: {
          loaded: true,
          playing: false,
          positionSample: 0,
          durationSample: 48000,
          track: "A",
          volume: 1,
          muted: false,
          rate: 1,
          loopEnabled: false,
          loopStartSample: 0,
          loopEndSample: 48000,
        },
        sampleRate: 48000,
        selectionStartSample: 0,
        selectionEndSample: 0,
        hasProcessed: true,
      },
    });
    const button = (label: string) => wrapper.findAll("button").find((entry) => entry.text() === label);
    await wrapper.get('button[aria-label="播放"]').trigger("click");
    await wrapper.get('button[aria-label="停止"]').trigger("click");
    await wrapper.get('button[aria-label="循环：关"]').trigger("click");
    await button("处理后 B")?.trigger("click");
    await wrapper.get('button[aria-label="静音"]').trigger("click");
    await wrapper.get("#transport-volume .al-fader__value").trigger("click");
    const volumeInput = wrapper.get("#transport-volume .al-fader__input");
    await volumeInput.setValue("0.5");
    await volumeInput.trigger("keydown", { key: "Enter" });
    await button("1.5×")?.trigger("click");
    expect(wrapper.emitted("play")).toHaveLength(1);
    expect(wrapper.emitted("stop")).toHaveLength(1);
    expect(wrapper.emitted("toggle-loop")).toHaveLength(1);
    expect(wrapper.emitted("track")?.[0]).toEqual(["B"]);
    expect(wrapper.emitted("mute")?.[0]).toEqual([true]);
    expect(wrapper.emitted("volume")?.[0]).toEqual([0.5]);
    expect(wrapper.emitted("rate")?.[0]).toEqual([1.5]);
    wrapper.unmount();
  });
});

describe("SettingsDialog", () => {
  it("只显示 Agent 状态与主题，不包含任何 Key 输入", async () => {
    const wrapper = mount(SettingsDialog, { props: { open: true, theme: "light" } });
    expect(wrapper.get(".model-list__offline").text()).toBe("当前离线，仅在本机调音");
    const settingsText = wrapper.text();
    expect(wrapper.find('input[type="password"]').exists()).toBe(false);
    expect(wrapper.find("#llm-key").exists()).toBe(false);
    expect(wrapper.find("#llm-endpoint").exists()).toBe(false);
    const theme = wrapper.findAll("button").find((button) => button.text() === "切换为深色主题");
    await theme?.trigger("click");
    expect(wrapper.emitted("toggle-theme")).toHaveLength(1);
    wrapper.unmount();
    expect(settingsText).toContain("浏览器不保存任何密钥");
  });

  it("Esc 关闭并派发 close", async () => {
    const wrapper = mount(SettingsDialog, { props: { open: true, theme: "dark" } });
    await wrapper.get('[role="dialog"]').trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("close")).toHaveLength(1);
    wrapper.unmount();
  });
});
