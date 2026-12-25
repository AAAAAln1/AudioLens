// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AudioBufferLike,
  AudioBufferSourceLike,
  AudioContextFactory,
  AudioContextLike,
  AudioNodeLike,
  GainNodeLike,
} from "../../../src/app/player";
import type { SampleName } from "../../../src/core/audio/samples";
import { t } from "../../../src/ui/i18n/zh-CN";
import ABPlayer from "../../../src/ui/components/ABPlayer.vue";
import DropZone from "../../../src/ui/components/DropZone.vue";
import PresetManager from "../../../src/ui/components/PresetManager.vue";
import SpectrumChart from "../../../src/ui/components/SpectrumChart.vue";

const originalGetContext = HTMLCanvasElement.prototype.getContext;

/**
 * 安装 Canvas 2D 模拟。
 *
 * @returns 调用记录
 */
function installCanvas(): { calls: string[] } {
  const calls: string[] = [];
  const context = {
    lineWidth: 1,
    strokeStyle: "",
    fillStyle: "",
    font: "",
    clearRect: (): void => {
      calls.push("clearRect");
    },
    fillRect: (): void => {
      calls.push("fillRect");
    },
    beginPath: (): void => {
      calls.push("beginPath");
    },
    moveTo: (): void => {
      calls.push("moveTo");
    },
    lineTo: (): void => {
      calls.push("lineTo");
    },
    stroke: (): void => {
      calls.push("stroke");
    },
    fillText: (): void => {
      calls.push("fillText");
    },
    setLineDash: (): void => {
      calls.push("setLineDash");
    },
  };
  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => context,
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  return { calls };
}

afterEach(() => {
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

/**
 * 模拟 AudioParam。
 */
class FakeParam {
  value = 0;

  setValueAtTime(value: number): void {
    this.value = value;
  }

  linearRampToValueAtTime(value: number): void {
    this.value = value;
  }

  cancelScheduledValues(): void {}
}

/**
 * 模拟增益节点。
 */
class FakeGain implements GainNodeLike {
  gain = new FakeParam();

  connect(): void {}

  disconnect(): void {}
}

/**
 * 模拟缓冲。
 */
class FakeBuffer implements AudioBufferLike {
  length: number;
  sampleRate: number;
  numberOfChannels: number;
  duration: number;
  data: Float32Array[];

  constructor(length: number, sampleRate: number, channels: number) {
    this.length = length;
    this.sampleRate = sampleRate;
    this.numberOfChannels = channels;
    this.duration = length / sampleRate;
    this.data = Array.from({ length: channels }, () => new Float32Array(length));
  }

  getChannelData(channel: number): Float32Array {
    return this.data[channel] ?? new Float32Array(0);
  }
}

/**
 * 模拟音源。
 */
class FakeSource implements AudioBufferSourceLike {
  buffer: AudioBufferLike | null = null;
  onended: (() => void) | null = null;

  connect(): void {}

  disconnect(): void {}

  start(): void {}

  stop(): void {}
}

/**
 * 模拟 AudioContext。
 */
class FakeContext implements AudioContextLike {
  currentTime = 0;
  sampleRate = 48000;
  destination: AudioNodeLike = { connect: (): void => {}, disconnect: (): void => {} };

  createGain(): GainNodeLike {
    return new FakeGain();
  }

  createBufferSource(): AudioBufferSourceLike {
    return new FakeSource();
  }

  createBuffer(channels: number, length: number, sampleRate: number): AudioBufferLike {
    return new FakeBuffer(length, sampleRate, channels);
  }

  async resume(): Promise<void> {}

  async close(): Promise<void> {}
}

describe("DropZone", () => {
  it("样片按钮发出样片名", async () => {
    const wrapper = mount(DropZone);
    const buttons = wrapper.findAll(".drop-zone__sample-list button");
    const names: SampleName[] = ["melodic"];
    for (let index = 0; index < buttons.length; index += 1) {
      await buttons[index]?.trigger("click");
      expect(wrapper.emitted("sample")?.[index]).toEqual([names[index]]);
    }
  });

  it("文件选择与格式校验", async () => {
    const wrapper = mount(DropZone);
    const input = wrapper.find('input[type="file"]');
    const good = new File(["x"], "录音.WAV", { type: "audio/wav" });
    Object.defineProperty(input.element, "files", { value: [good], configurable: true });
    await input.trigger("change");
    expect(wrapper.emitted("select")?.[0]?.[0]).toBe(good);

    const bad = new File(["x"], "录音.ogg", { type: "audio/ogg" });
    Object.defineProperty(input.element, "files", { value: [bad], configurable: true });
    await input.trigger("change");
    expect(wrapper.emitted("error")?.[0]?.[0]).toMatchObject({ code: "UNSUPPORTED_FORMAT" });

    const big = new File(["x"], "big.wav", { type: "audio/wav" });
    Object.defineProperty(big, "size", { value: 300 * 1024 * 1024 });
    Object.defineProperty(input.element, "files", { value: [big], configurable: true });
    await input.trigger("change");
    expect(wrapper.emitted("select")?.[1]?.[0]).toBe(big);
    expect(wrapper.emitted("error")).toHaveLength(1);
  });

  it("拖放与禁用态", async () => {
    const wrapper = mount(DropZone);
    const zone = wrapper.find(".drop-zone");
    await zone.trigger("dragover");
    expect(zone.classes()).toContain("drop-zone--active");
    await zone.trigger("dragleave");
    expect(zone.classes()).not.toContain("drop-zone--active");
    const file = new File(["x"], "拖入.wav", { type: "audio/wav" });
    await zone.trigger("drop", { dataTransfer: { files: [file] } });
    expect(wrapper.emitted("select")?.[0]?.[0]).toBe(file);

    const disabled = mount(DropZone, { props: { disabled: true } });
    await disabled.find(".drop-zone").trigger("drop", { dataTransfer: { files: [file] } });
    expect(disabled.emitted("select")).toBeUndefined();
  });

  it("选择文件按钮与隐藏 input 保持契约", async () => {
    const wrapper = mount(DropZone, { props: { fileName: "课堂录音.wav" } });
    const input = wrapper.get("#audiolens-file-input");
    expect(input.attributes("type")).toBe("file");
    expect(input.attributes("aria-label")).toBe(t("dropzone.inputLabel"));
    expect(input.classes()).toContain("visually-hidden");
    expect(wrapper.text()).toContain("课堂录音.wav");
    const choose = wrapper.findAll("button").find((button) => button.text() === t("import.chooseFile"));
    expect(choose).toBeTruthy();
    const click = vi.spyOn(input.element as HTMLInputElement, "click");
    await choose?.trigger("click");
    expect(click).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});

describe("SpectrumChart", () => {
  it("绘制曲线并输出隐藏数据表", async () => {
    const canvas = installCanvas();
    const wrapper = mount(SpectrumChart, {
      props: {
        title: "17 段频谱",
        series: [
          { label: "参考", values: Array.from({ length: 17 }, () => 0), tone: "reference" },
          { label: "实测", values: Array.from({ length: 17 }, (_, index) => index - 8), tone: "measured" },
        ],
      },
    });
    await flushPromises();
    expect(canvas.calls).toContain("stroke");
    expect(canvas.calls).toContain("fillText");
    expect(canvas.calls).toContain("fillRect");
    const probe = wrapper.get('input[type="range"]');
    expect(probe.attributes("aria-valuetext")).toContain("20–40 Hz  -8.00 dB");
    await probe.setValue("16");
    expect(probe.attributes("aria-valuetext")).toContain("9000–20000 Hz  +8.00 dB");
    expect(wrapper.text()).toContain("参考");
    expect(wrapper.text()).toContain("实测");
    const rows = wrapper.findAll("tbody tr");
    expect(rows).toHaveLength(17);
    const element = wrapper.find("canvas").element as HTMLCanvasElement;
    expect(element.width).toBe(640);
    expect(element.height).toBe(280);
    await wrapper.setProps({
      series: [{ label: "处理后", values: Array.from({ length: 17 }, () => 1), tone: "after" }],
    });
    await flushPromises();
    expect(wrapper.text()).toContain("处理后");
    expect(wrapper.find('input[type="range"]').exists()).toBe(false);
  });

  it("Canvas 不可用时安全降级", () => {
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null,
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    const wrapper = mount(SpectrumChart, {
      props: { title: "无画布", series: [{ label: "实测", values: [0], tone: "measured" }] },
    });
    expect(wrapper.find("canvas").exists()).toBe(true);
    expect(wrapper.findAll("tbody tr")).toHaveLength(17);
  });
});

describe("PresetManager", () => {
  it("空列表与交互事件", async () => {
    const empty = mount(PresetManager, { props: { presets: [] } });
    expect(empty.text()).toContain("暂无 Preset");
    const wrapper = mount(PresetManager, {
      props: { presets: [{ name: "课堂", note: "保守", createdBy: "user" }] },
    });
    await wrapper.find("#preset-name").setValue("采访");
    await wrapper.find("#preset-note").setValue("清晰");
    const buttons = wrapper.findAll("button");
    await buttons.find((button) => button.text() === t("preset.save"))?.trigger("click");
    await buttons.find((button) => button.text() === t("preset.export"))?.trigger("click");
    await buttons.find((button) => button.text() === t("preset.load"))?.trigger("click");
    await buttons.find((button) => button.text() === t("preset.delete"))?.trigger("click");
    expect(wrapper.emitted("save")?.[0]).toEqual(["采访", "清晰"]);
    expect(wrapper.emitted("export")?.[0]).toEqual(["采访", "清晰"]);
    expect(wrapper.emitted("load")?.[0]).toEqual(["课堂"]);
    expect(wrapper.emitted("remove")?.[0]).toEqual(["课堂"]);
  });
});

describe("ABPlayer", () => {
  it("加载两路、切换、播放与定位", async () => {
    const factory: AudioContextFactory = () => new FakeContext();
    const before = [new Float32Array(256)];
    const after = [new Float32Array(256)];
    const wrapper = mount(ABPlayer, {
      props: { before, after, sampleRate: 48000, matchGainDb: -2, contextFactory: factory },
    });
    await flushPromises();
    expect(wrapper.text()).toContain("等响度对齐");
    expect(wrapper.text()).toContain("-2.00 dB");
    const buttons = wrapper.findAll(".ab-player__track-button");
    await buttons[1]?.trigger("click");
    expect(buttons[1]?.attributes("aria-pressed")).toBe("true");
    const play = wrapper.find(".ab-player__play");
    await play.trigger("click");
    await flushPromises();
    expect(play.text()).toBe(t("verify.pause"));
    const range = wrapper.find('input[type="range"]');
    await range.setValue("128");
    expect((range.element as HTMLInputElement).value).toBe("128");
    wrapper.unmount();
  });

  it("加载失败显示错误", async () => {
    const factory: AudioContextFactory = () => {
      throw new Error("没有音频上下文");
    };
    const wrapper = mount(ABPlayer, {
      props: {
        before: [new Float32Array(8)],
        after: [new Float32Array(8)],
        sampleRate: 48000,
        matchGainDb: 0,
        contextFactory: factory,
      },
    });
    await flushPromises();
    // 首次播放前不分配 AudioBuffer；点击播放才触发加载与错误提示。
    await wrapper.find(".ab-player__play").trigger("click");
    await flushPromises();
    expect(wrapper.find('[role="alert"]').text()).toContain("没有音频上下文");
  });
});
