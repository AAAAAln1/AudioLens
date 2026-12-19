// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { t } from "../../../../src/ui/i18n/zh-CN";
import LoudnessReadout from "../../../../src/ui/primitives/LoudnessReadout.vue";

const MINUS = "\u2212";
const SILENT = `${MINUS}\u221e`;
const BASE = { lufsM: -18.2, lufsS: -17.5, lufsI: -16, lra: 6.4, truePeak: -1.2, correlation: 0.85 };

describe("LoudnessReadout", () => {
  it("渲染 6 个单元格：标签、数值与单位", () => {
    const wrapper = mount(LoudnessReadout, { props: { ...BASE } });
    const cells = wrapper.findAll(".al-loudness__cell");
    expect(cells).toHaveLength(6);
    expect(wrapper.findAll(".al-loudness__label").map((label) => label.text())).toEqual([
      "LUFS-M",
      "LUFS-S",
      "LUFS-I",
      "LRA",
      "dBTP",
      t("meter.correlation"),
    ]);
    expect(wrapper.findAll(".al-loudness__value").map((value) => value.text())).toEqual([
      `${MINUS}18.2`,
      `${MINUS}17.5`,
      `${MINUS}16.0`,
      "6.4",
      `${MINUS}1.2`,
      "0.85",
    ]);
    expect(wrapper.findAll(".al-loudness__unit").map((unit) => unit.text())).toEqual([
      "LUFS",
      "LUFS",
      "LUFS",
      "LU",
      "dBTP",
    ]);
    expect(wrapper.classes()).not.toContain("al-loudness--compact");
    wrapper.unmount();
  });

  it("compact 只渲染 LUFS-I 与 dBTP 两格", () => {
    const wrapper = mount(LoudnessReadout, { props: { ...BASE, compact: true } });
    expect(wrapper.classes()).toContain("al-loudness--compact");
    expect(wrapper.findAll(".al-loudness__label").map((label) => label.text())).toEqual(["LUFS-I", "dBTP"]);
    expect(wrapper.findAll(".al-loudness__value").map((value) => value.text())).toEqual([
      `${MINUS}16.0`,
      `${MINUS}1.2`,
    ]);
    wrapper.unmount();
  });

  it("LUFS-I 低于目标 3 LU（含）以上时告警", () => {
    const warned = mount(LoudnessReadout, { props: { ...BASE, targetLufs: -13 } });
    expect(warned.findAll(".al-loudness__value")[2]?.classes()).toContain("al-loudness__value--warn");
    warned.unmount();

    const within = mount(LoudnessReadout, { props: { ...BASE, targetLufs: -14 } });
    expect(within.findAll(".al-loudness__value")[2]?.classes()).not.toContain("al-loudness__value--warn");
    within.unmount();

    const noTarget = mount(LoudnessReadout, { props: { ...BASE, targetLufs: null } });
    expect(noTarget.findAll(".al-loudness__value")[2]?.classes()).not.toContain("al-loudness__value--warn");
    noTarget.unmount();
  });

  it("真峰值超过目标（缺省 −1 dBTP）时报错", () => {
    const over = mount(LoudnessReadout, { props: { ...BASE, truePeak: -0.5 } });
    expect(over.findAll(".al-loudness__value")[4]?.classes()).toContain("al-loudness__value--error");
    over.unmount();

    const within = mount(LoudnessReadout, { props: { ...BASE, truePeak: -2.5, targetTruePeak: -2 } });
    expect(within.findAll(".al-loudness__value")[4]?.classes()).not.toContain("al-loudness__value--error");
    within.unmount();

    const relaxed = mount(LoudnessReadout, { props: { ...BASE, truePeak: -0.5, targetTruePeak: -0.3 } });
    expect(relaxed.findAll(".al-loudness__value")[4]?.classes()).not.toContain("al-loudness__value--error");
    relaxed.unmount();
  });

  it("静音（≤ −120）显示 −∞ 并弱化", () => {
    const wrapper = mount(LoudnessReadout, {
      props: { ...BASE, lufsM: -120, lufsS: -130, lufsI: -120, truePeak: -120, targetLufs: -16 },
    });
    const values = wrapper.findAll(".al-loudness__value");
    expect(values[0]?.text()).toBe(SILENT);
    expect(values[1]?.text()).toBe(SILENT);
    expect(values[2]?.text()).toBe(SILENT);
    expect(values[4]?.text()).toBe(SILENT);
    expect(values[0]?.classes()).toContain("al-loudness__value--muted");
    expect(values[2]?.classes()).toEqual(["al-loudness__value", "al-loudness__value--muted"]);
    expect(values[3]?.text()).toBe("6.4");
    wrapper.unmount();
  });

  it("相关度保留 2 位小数，负零归一", () => {
    const wrapper = mount(LoudnessReadout, { props: { ...BASE, correlation: -0.5, truePeak: -0.04 } });
    const values = wrapper.findAll(".al-loudness__value");
    expect(values[5]?.text()).toBe(`${MINUS}0.50`);
    expect(values[4]?.text()).toBe("0.0");
    wrapper.unmount();
  });

  it("不派发任何事件", () => {
    const wrapper = mount(LoudnessReadout, { props: { ...BASE } });
    expect(wrapper.emitted()).toEqual({});
    wrapper.unmount();
  });
});
