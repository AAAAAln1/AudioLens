// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { ref } from "vue";
import { decodeAudioFile } from "../../../src/app/audio-decode";
import { encodeWav } from "../../../src/core/audio/wav";
import SidebarPanel from "../../../src/ui/layout/SidebarPanel.vue";
import type { PresetMeta } from "../../../src/app/usePreset";

/**
 * 构造文件选择事件并触发 change。
 *
 * @param wrapper 组件
 * @param files 文件列表
 */
async function chooseFile(wrapper: ReturnType<typeof mount>, files: File[]): Promise<void> {
  const input = wrapper.get('input[type="file"]');
  Object.defineProperty(input.element, "files", { value: files, configurable: true });
  await input.trigger("change");
}

/**
 * 构造 Preset 元数据。
 *
 * @param name 名称
 * @returns 元数据
 */
function preset(name: string): PresetMeta {
  return { name, note: "", createdBy: "user" };
}

describe("SidebarPanel", () => {
  it("选择合法文件触发 select 并清空输入", async () => {
    const wrapper = mount(SidebarPanel, { props: { view: "import" } });
    await chooseFile(wrapper, [new File([new Uint8Array(16)], "voice.wav")]);
    expect(wrapper.emitted("select")).toHaveLength(1);
    const input = wrapper.get('input[type="file"]').element as HTMLInputElement;
    expect(input.value).toBe("");
    wrapper.unmount();
  });

  it("不支持格式报错；大文件不再被预拦截", async () => {
    const wrapper = mount(SidebarPanel, { props: { view: "import" } });
    await chooseFile(wrapper, [new File([new Uint8Array(4)], "note.txt")]);
    expect(wrapper.emitted("error")?.[0]?.[0]).toMatchObject({ code: "UNSUPPORTED_FORMAT" });
    const big = new File([new Uint8Array(8)], "big.wav");
    Object.defineProperty(big, "size", { value: 300 * 1024 * 1024 });
    await chooseFile(wrapper, [big]);
    expect(wrapper.emitted("select")?.[0]?.[0]).toBe(big);
    expect(wrapper.emitted("error")).toHaveLength(1);
    wrapper.unmount();
  });

  it("样片、导航、主题与重置按钮触发对应事件", async () => {
    const wrapper = mount(SidebarPanel, { props: { view: "diagnosis" } });
    await wrapper.findAll(".sidebar__samples button")[0]?.trigger("click");
    expect(wrapper.emitted("sample")?.[0]).toEqual(["melodic"]);
    const navButtons = wrapper.findAll(".sidebar__nav-item");
    await navButtons[2]?.trigger("click");
    expect(wrapper.emitted("navigate")?.[0]).toEqual(["parameter"]);
    await wrapper.get('[data-testid="reset-demo"]').trigger("click");
    expect(wrapper.emitted("reset")).toHaveLength(1);
    await wrapper.get(".sidebar__footer button").trigger("click");
    expect(wrapper.emitted("theme-toggle")).toHaveLength(1);
    expect(wrapper.get('[data-testid="stage-badge"]').text().length).toBeGreaterThan(0);
    wrapper.unmount();
  });

  it("会话信息渲染时长，非法采样率显示占位符", async () => {
    const wrapper = mount(SidebarPanel, {
      props: {
        view: "import",
        fileName: "voice.wav",
        audioInfo: { sampleRate: 48000, channels: 2, samplesPerChannel: 96000 },
      },
    });
    expect(wrapper.text()).toContain("0:02.0");
    expect(wrapper.text()).toContain("48000 Hz");
    await wrapper.setProps({ audioInfo: { sampleRate: 0, channels: 1, samplesPerChannel: 10 } });
    expect(wrapper.text()).toContain("—");
    wrapper.unmount();
  });

  it("U1：长音频流式导入显示长音频模式与容量摘要", () => {
    const wrapper = mount(SidebarPanel, {
      props: {
        view: "import",
        fileName: "long.wav",
        audioInfo: {
          sampleRate: 48000,
          channels: 2,
          samplesPerChannel: 48_000 * 3600,
          mode: "streaming",
          longAudio: true,
          capacityLabel: "时长 1:00:00 · 预算 307.2 MB · 流式分块",
        },
      },
    });
    expect(wrapper.get('[data-testid="long-audio-hint"]').text()).toContain("长音频");
    expect(wrapper.get('[data-testid="capacity-label"]').text()).toContain("1:00:00");
    expect(wrapper.get('[data-testid="capacity-label"]').text()).toContain("流式分块");
    wrapper.unmount();
  });

  it.each([300, 360])("详情收起时按时长提示整段载入的 %i 秒 WAV", async (seconds) => {
    const sampleRate = 8000;
    const bytes = encodeWav([new Float32Array(seconds * sampleRate)], { sampleRate, bitDepth: 16 });
    const file = new File([bytes], "voice.wav");
    const audioInfo = await decodeAudioFile(file);
    expect(audioInfo.mode).toBe("memory");
    expect(audioInfo.longAudio).toBe(seconds > 300);
    const wrapper = mount(SidebarPanel, {
      props: { view: "diagnosis", fileName: file.name, audioInfo },
      global: { provide: { focusedDiagnosis: ref(true) } },
    });
    const hint = wrapper.find('[data-testid="long-audio-hint"]');
    if (seconds > 300) {
      expect(hint.exists()).toBe(true);
      expect(hint.isVisible()).toBe(true);
      expect(hint.text()).toContain("长音频");
      expect(hint.text()).not.toContain("流式");
    } else {
      expect(hint.exists()).toBe(false);
    }
    wrapper.unmount();
  });

  it.each(["memory", "streaming"] as const)("短音频在 %s 模式下不显示长音频提醒", (mode) => {
    const wrapper = mount(SidebarPanel, {
      props: {
        view: "import",
        audioInfo: { sampleRate: 48000, channels: 2, samplesPerChannel: 48000, mode, longAudio: false },
      },
    });
    expect(wrapper.find('[data-testid="long-audio-hint"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("Preset 选择后可加载与删除，空列表显示提示", async () => {
    const wrapper = mount(SidebarPanel, { props: { view: "parameter", presets: [preset("我的预设")] } });
    await wrapper.get("#sidebar-preset-select button[role='combobox']").trigger("click");
    const option = Array.from(document.querySelectorAll("[role='option']")).find(
      (element) => element.textContent?.trim() === "我的预设",
    );
    expect(option).toBeDefined();
    (option as HTMLElement).click();
    await wrapper.vm.$nextTick();
    const actions = wrapper.findAll(".sidebar__preset-actions button");
    await actions[0]?.trigger("click");
    expect(wrapper.emitted("preset-load")?.[0]).toEqual(["我的预设"]);
    await actions[1]?.trigger("click");
    expect(wrapper.emitted("preset-remove")?.[0]).toEqual(["我的预设"]);
    await wrapper.setProps({ presets: [] });
    expect(wrapper.find("#sidebar-preset-select").exists()).toBe(false);
    wrapper.unmount();
  });

  it("禁用时文件输入不可用", () => {
    const wrapper = mount(SidebarPanel, { props: { view: "import", disabled: true } });
    expect(wrapper.get('input[type="file"]').attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });
});
