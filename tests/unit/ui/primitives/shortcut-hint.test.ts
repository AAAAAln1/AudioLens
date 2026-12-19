// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import ShortcutHint from "../../../../src/ui/primitives/ShortcutHint.vue";

describe("ShortcutHint", () => {
  it("把默认插槽渲染为 kbd.al-kbd", () => {
    const wrapper = mount(ShortcutHint, { slots: { default: "Ctrl" } });
    expect(wrapper.element.tagName).toBe("KBD");
    expect(wrapper.classes()).toEqual(["al-kbd"]);
    expect(wrapper.text()).toBe("Ctrl");
    wrapper.unmount();
  });

  it("支持多个按键与元素内容", () => {
    const wrapper = mount(ShortcutHint, { slots: { default: "<span>Ctrl</span> + <span>S</span>" } });
    expect(wrapper.element.tagName).toBe("KBD");
    expect(wrapper.text()).toBe("Ctrl + S");
    expect(wrapper.findAll("span")).toHaveLength(2);
    wrapper.unmount();
  });

  it("无插槽内容时渲染空 kbd", () => {
    const wrapper = mount(ShortcutHint);
    expect(wrapper.element.tagName).toBe("KBD");
    expect(wrapper.text()).toBe("");
    wrapper.unmount();
  });

  it("不派发任何事件", () => {
    const wrapper = mount(ShortcutHint, { slots: { default: "Esc" } });
    expect(wrapper.emitted()).toEqual({});
    wrapper.unmount();
  });
});
