// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { formatTime } from "../../../../src/core/visual/types";
import { t } from "../../../../src/ui/i18n/zh-CN";
import TimecodeDisplay from "../../../../src/ui/primitives/TimecodeDisplay.vue";

const SAMPLE_RATE = 48000;

describe("TimecodeDisplay", () => {
  it("渲染位置、分隔与总时长，并保留 .transport__time 类名", () => {
    const wrapper = mount(TimecodeDisplay, {
      props: { positionSample: 0, durationSample: SAMPLE_RATE * 90, sampleRate: SAMPLE_RATE },
    });
    expect(wrapper.classes()).toEqual(expect.arrayContaining(["al-timecode", "transport__time"]));
    expect(wrapper.get(".al-timecode__position").text()).toBe("0:00.000");
    expect(wrapper.get(".al-timecode__separator").text()).toBe("/");
    expect(wrapper.get(".al-timecode__duration").text()).toBe("1:30.000");
    expect(wrapper.text()).toBe("0:00.000 / 1:30.000");
    expect(wrapper.find(".al-timecode__selection").exists()).toBe(false);
    wrapper.unmount();
  });

  it("位置与总时长复用 formatTime", () => {
    const positionSample = SAMPLE_RATE * 64 + 24_000;
    const durationSample = SAMPLE_RATE * 65 + 24_000;
    const wrapper = mount(TimecodeDisplay, {
      props: { positionSample, durationSample, sampleRate: SAMPLE_RATE },
    });
    expect(wrapper.get(".al-timecode__position").text()).toBe(formatTime(positionSample, SAMPLE_RATE));
    expect(wrapper.get(".al-timecode__position").text()).toBe("1:04.500");
    expect(wrapper.get(".al-timecode__duration").text()).toBe(formatTime(durationSample, SAMPLE_RATE));
    expect(wrapper.get(".al-timecode__duration").text()).toBe("1:05.500");
    wrapper.unmount();
  });

  it("采样率非法时回退到 0:00.000", () => {
    const wrapper = mount(TimecodeDisplay, {
      props: { positionSample: 48_000, durationSample: 96_000, sampleRate: 0 },
    });
    expect(wrapper.text()).toBe("0:00.000 / 0:00.000");
    wrapper.unmount();
  });

  it("有选区时追加选区长度；零长度或 null 不追加", () => {
    const base = { positionSample: 48_000, durationSample: SAMPLE_RATE * 90, sampleRate: SAMPLE_RATE };
    const selected = mount(TimecodeDisplay, {
      props: { ...base, selection: { start: 48_000, end: 48_000 + 153_600 } },
    });
    expect(selected.get(".al-timecode__selection").text()).toBe(`· ${t("agent.selection")} 0:03.200`);
    selected.unmount();

    const empty = mount(TimecodeDisplay, { props: { ...base, selection: { start: 48_000, end: 48_000 } } });
    expect(empty.find(".al-timecode__selection").exists()).toBe(false);
    empty.unmount();

    const none = mount(TimecodeDisplay, { props: { ...base, selection: null } });
    expect(none.find(".al-timecode__selection").exists()).toBe(false);
    none.unmount();
  });

  it("容器暴露播放位置与总时长的无障碍名，且不播报", () => {
    const wrapper = mount(TimecodeDisplay, {
      props: { positionSample: SAMPLE_RATE * 5, durationSample: SAMPLE_RATE * 90, sampleRate: SAMPLE_RATE },
    });
    expect(wrapper.attributes("role")).toBe("timer");
    expect(wrapper.attributes("aria-live")).toBe("off");
    expect(wrapper.attributes("aria-label")).toBe(
      t("primitives.timecodeAria").replace("{position}", "0:05.000").replace("{duration}", "1:30.000"),
    );
    wrapper.unmount();
  });

  it("不派发任何事件", () => {
    const wrapper = mount(TimecodeDisplay, {
      props: { positionSample: 0, durationSample: 0, sampleRate: SAMPLE_RATE },
    });
    expect(wrapper.emitted()).toEqual({});
    wrapper.unmount();
  });
});
