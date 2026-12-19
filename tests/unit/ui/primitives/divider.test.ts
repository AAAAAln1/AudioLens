// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import Divider from "../../../../src/ui/primitives/Divider.vue";

describe("Divider", () => {
  it("默认渲染水平分隔线", () => {
    const wrapper = mount(Divider);
    expect(wrapper.classes()).toEqual(["al-divider", "al-divider--horizontal"]);
    expect(wrapper.attributes("role")).toBe("separator");
    expect(wrapper.attributes("aria-orientation")).toBe("horizontal");
    wrapper.unmount();
  });

  it("orientation=vertical 时渲染垂直分隔线", () => {
    const wrapper = mount(Divider, { props: { orientation: "vertical" } });
    expect(wrapper.classes()).toEqual(["al-divider", "al-divider--vertical"]);
    expect(wrapper.attributes("role")).toBe("separator");
    expect(wrapper.attributes("aria-orientation")).toBe("vertical");
    wrapper.unmount();
  });

  it("不派发任何事件", () => {
    const wrapper = mount(Divider);
    expect(wrapper.emitted()).toEqual({});
    wrapper.unmount();
  });
});
