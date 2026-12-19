// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import StatusPill from "../../../../src/ui/primitives/StatusPill.vue";

describe("StatusPill", () => {
  it("默认中性、不带旧类名且显示插槽文字", () => {
    const wrapper = mount(StatusPill, { slots: { default: "阶段" } });
    const pill = wrapper.get("span");
    expect(pill.classes()).toContain("al-pill");
    expect(pill.classes()).toContain("al-pill--neutral");
    expect(pill.classes()).not.toContain("badge");
    expect(pill.text()).toBe("阶段");
    expect(pill.attributes("title")).toBeUndefined();
    wrapper.unmount();
  });

  it("ok / warn / error 同时输出旧类名", () => {
    const cases = [
      { variant: "ok", legacy: ["badge", "badge--pass"] },
      { variant: "warn", legacy: ["badge", "badge--warn"] },
      { variant: "error", legacy: ["badge", "badge--fail"] },
    ] as const;
    for (const entry of cases) {
      const wrapper = mount(StatusPill, { props: { variant: entry.variant }, slots: { default: "状态" } });
      const pill = wrapper.get("span");
      expect(pill.classes()).toContain(`al-pill--${entry.variant}`);
      for (const legacy of entry.legacy) {
        expect(pill.classes()).toContain(legacy);
      }
      wrapper.unmount();
    }
  });

  it("info 不带旧类名", () => {
    const wrapper = mount(StatusPill, { props: { variant: "info" }, slots: { default: "进行中" } });
    const pill = wrapper.get("span");
    expect(pill.classes()).toContain("al-pill--info");
    expect(pill.classes()).not.toContain("badge");
    expect(pill.text()).toBe("进行中");
    wrapper.unmount();
  });

  it("title 透传到根元素", () => {
    const wrapper = mount(StatusPill, {
      props: { variant: "error", title: "真峰值超过 -1 dBTP" },
      slots: { default: "未通过" },
    });
    expect(wrapper.get("span").attributes("title")).toBe("真峰值超过 -1 dBTP");
    wrapper.unmount();
  });
});
