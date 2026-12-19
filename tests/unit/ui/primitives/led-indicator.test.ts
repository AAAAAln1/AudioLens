// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import LedIndicator from "../../../../src/ui/primitives/LedIndicator.vue";

describe("LedIndicator", () => {
  it("对读屏隐藏并按状态与尺寸加类", () => {
    const wrapper = mount(LedIndicator, { props: { state: "busy", size: 8 } });
    const led = wrapper.get("span");
    expect(led.attributes("aria-hidden")).toBe("true");
    expect(led.classes()).toContain("al-led");
    expect(led.classes()).toContain("al-led--busy");
    expect(led.classes()).toContain("al-led--8");
    expect(led.text()).toBe("");
    wrapper.unmount();
  });

  it("默认尺寸为 6", () => {
    const wrapper = mount(LedIndicator, { props: { state: "on" } });
    const led = wrapper.get("span");
    expect(led.classes()).toContain("al-led--on");
    expect(led.classes()).toContain("al-led--6");
    expect(led.classes()).not.toContain("al-led--8");
    wrapper.unmount();
  });

  it("四种状态各有一个类名且互不串用", () => {
    const states = ["on", "off", "busy", "error"] as const;
    for (const state of states) {
      const wrapper = mount(LedIndicator, { props: { state } });
      const classes = wrapper.get("span").classes();
      expect(classes).toContain(`al-led--${state}`);
      for (const other of states.filter((entry) => entry !== state)) {
        expect(classes).not.toContain(`al-led--${other}`);
      }
      wrapper.unmount();
    }
  });
});
