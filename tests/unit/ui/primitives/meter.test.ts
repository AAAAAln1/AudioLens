// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { t } from "../../../../src/ui/i18n/zh-CN";
import Meter from "../../../../src/ui/primitives/Meter.vue";

const MINUS = "\u2212";
const SCALE = ["-48", "-36", "-24", "-18", "-12", "-6", "-3", "0"].map((text) => text.replace("-", MINUS));

/**
 * 读取内联定位样式。
 *
 * @param element 元素
 * @param property 属性名
 * @returns 样式值
 */
function positionOf(element: Element, property: "left" | "bottom"): string {
  return (element as HTMLElement).style[property];
}

describe("Meter", () => {
  it("detail 变体渲染标签、轨道、读数与 8 个刻度", () => {
    const wrapper = mount(Meter, { props: { value: -10.4, label: "L" } });
    expect(wrapper.classes()).toEqual(expect.arrayContaining(["al-meter", "al-meter--detail", "al-meter--horizontal"]));
    expect(wrapper.get(".al-meter__label").text()).toBe("L");
    expect(wrapper.get(".al-meter__readout").text()).toBe(`${MINUS}10.4 dB`);
    expect(wrapper.findAll(".al-meter__tick").map((tick) => tick.text())).toEqual(SCALE);
    expect(wrapper.get(".al-meter__fill").exists()).toBe(true);
    expect(wrapper.get(".al-meter__led").classes()).not.toContain("al-meter__led--clip");
    expect(wrapper.find(".al-meter__peak").exists()).toBe(false);
    expect(wrapper.find(".al-meter__target").exists()).toBe(false);
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("轨道暴露 role=meter、无障碍名与量程", () => {
    const wrapper = mount(Meter, { props: { value: -24, label: "R" } });
    const track = wrapper.get('[role="meter"]');
    expect(track.attributes("aria-label")).toBe(`R ${t("analyzer.peak")}`);
    expect(track.attributes("aria-valuenow")).toBe("-24");
    expect(track.attributes("aria-valuemin")).toBe("-48");
    expect(track.attributes("aria-valuemax")).toBe("0");
    wrapper.unmount();
  });

  it("线性 dB 映射并钳制到量程", () => {
    const cases: readonly { value: number; left: string }[] = [
      { value: -48, left: "0%" },
      { value: -24, left: "50%" },
      { value: -18, left: "62.5%" },
      { value: -6, left: "87.5%" },
      { value: 0, left: "100%" },
      { value: -120, left: "0%" },
      { value: 6, left: "100%" },
    ];
    for (const item of cases) {
      const wrapper = mount(Meter, { props: { value: item.value, label: "L" } });
      expect(positionOf(wrapper.get(".al-meter__off").element, "left"), String(item.value)).toBe(item.left);
      wrapper.unmount();
    }
  });

  it("自定义量程只保留量程内刻度", () => {
    const wrapper = mount(Meter, { props: { value: -12, min: -24, max: 0, label: "L" } });
    expect(positionOf(wrapper.get(".al-meter__off").element, "left")).toBe("50%");
    expect(wrapper.findAll(".al-meter__tick").map((tick) => tick.text())).toEqual([
      `${MINUS}24`,
      `${MINUS}18`,
      `${MINUS}12`,
      `${MINUS}6`,
      `${MINUS}3`,
      "0",
    ]);
    expect(wrapper.get('[role="meter"]').attributes("aria-valuemin")).toBe("-24");
    wrapper.unmount();
  });

  it("刻度按 dB 线性定位，首尾贴齐轨道两端", () => {
    const wrapper = mount(Meter, { props: { value: -48, label: "L" } });
    const ticks = wrapper.findAll(".al-meter__tick");
    expect(ticks.map((tick) => positionOf(tick.element, "left"))).toEqual([
      "0%",
      "25%",
      "50%",
      "62.5%",
      "75%",
      "87.5%",
      "93.8%",
      "100%",
    ]);
    expect(ticks[0]?.classes()).toContain("al-meter__tick--start");
    expect(ticks[ticks.length - 1]?.classes()).toContain("al-meter__tick--end");
    expect(ticks[1]?.classes()).not.toContain("al-meter__tick--start");
    wrapper.unmount();
  });

  it("峰值保持线与目标线按 dB 定位", () => {
    const wrapper = mount(Meter, { props: { value: -24, peakHold: -12, target: -6, label: "L" } });
    expect(positionOf(wrapper.get(".al-meter__peak").element, "left")).toBe("75%");
    expect(positionOf(wrapper.get(".al-meter__target").element, "left")).toBe("87.5%");
    wrapper.unmount();
  });

  it("target 为 null 时不渲染目标线，峰值保持超出量程时贴边", () => {
    const wrapper = mount(Meter, { props: { value: -24, peakHold: 3, target: null, label: "L" } });
    expect(wrapper.find(".al-meter__target").exists()).toBe(false);
    expect(positionOf(wrapper.get(".al-meter__peak").element, "left")).toBe("100%");
    wrapper.unmount();
  });

  it("削波时点亮 LED 并追加状态文案", () => {
    const wrapper = mount(Meter, { props: { value: -0.1, clip: true, label: "L" } });
    expect(wrapper.get(".al-meter__led").classes()).toContain("al-meter__led--clip");
    expect(wrapper.get('[role="status"]').text()).toBe(t("primitives.meterClip"));
    expect(wrapper.get(".al-meter__readout").text()).toBe(`${MINUS}0.1 dB`);
    wrapper.unmount();
  });

  it("bridge 变体只渲染轨道，不渲染标签、读数与刻度", () => {
    const wrapper = mount(Meter, { props: { value: -24, variant: "bridge", label: "L" } });
    expect(wrapper.classes()).toContain("al-meter--bridge");
    expect(wrapper.classes()).not.toContain("al-meter--detail");
    expect(wrapper.get('[role="meter"]').attributes("aria-label")).toBe(`L ${t("analyzer.peak")}`);
    expect(wrapper.find(".al-meter__label").exists()).toBe(false);
    expect(wrapper.find(".al-meter__readout").exists()).toBe(false);
    expect(wrapper.find(".al-meter__scale").exists()).toBe(false);
    expect(wrapper.get(".al-meter__led").exists()).toBe(true);
    wrapper.unmount();
  });

  it("垂直方向自下而上点亮且不渲染刻度", () => {
    const wrapper = mount(Meter, { props: { value: -24, orientation: "vertical", label: "L" } });
    expect(wrapper.classes()).toContain("al-meter--vertical");
    expect(wrapper.classes()).not.toContain("al-meter--horizontal");
    expect(positionOf(wrapper.get(".al-meter__off").element, "bottom")).toBe("50%");
    expect(positionOf(wrapper.get(".al-meter__off").element, "left")).toBe("");
    expect(wrapper.find(".al-meter__scale").exists()).toBe(false);
    wrapper.unmount();
  });

  it("静音与非有限值落到量程下限", () => {
    const silent = mount(Meter, { props: { value: -120, label: "L" } });
    expect(positionOf(silent.get(".al-meter__off").element, "left")).toBe("0%");
    expect(silent.get(".al-meter__readout").text()).toBe(`${MINUS}120.0 dB`);
    silent.unmount();

    const invalid = mount(Meter, { props: { value: Number.NaN, label: "L" } });
    expect(positionOf(invalid.get(".al-meter__off").element, "left")).toBe("0%");
    expect(invalid.get('[role="meter"]').attributes("aria-valuenow")).toBe("-48");
    expect(invalid.get(".al-meter__readout").text()).toBe(`${MINUS}48.0 dB`);
    invalid.unmount();
  });

  it("读数把 −0.0 归一为 0.0", () => {
    const wrapper = mount(Meter, { props: { value: -0.04, label: "L" } });
    expect(wrapper.get(".al-meter__readout").text()).toBe("0.0 dB");
    wrapper.unmount();
  });

  it("不派发任何事件", () => {
    const wrapper = mount(Meter, { props: { value: -24, label: "L" } });
    expect(wrapper.emitted()).toEqual({});
    wrapper.unmount();
  });
});
