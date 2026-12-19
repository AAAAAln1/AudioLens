// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import ToggleSwitch from "../../../../src/ui/primitives/ToggleSwitch.vue";

describe("ToggleSwitch", () => {
  it("渲染为 switch 并暴露状态与可访问名", () => {
    const wrapper = mount(ToggleSwitch, { props: { modelValue: true, label: "启用" } });
    const button = wrapper.get('[role="switch"]');
    expect(button.attributes("aria-checked")).toBe("true");
    expect(button.attributes("aria-label")).toBe("启用");
    expect(button.attributes("type")).toBe("button");
    expect(button.attributes("aria-disabled")).toBeUndefined();
    expect(button.classes()).toContain("al-switch");
    expect(button.classes()).toContain("al-switch--md");
    expect(button.classes()).toContain("al-switch--on");
    expect(wrapper.get(".al-switch__thumb").attributes("aria-hidden")).toBe("true");
    wrapper.unmount();
  });

  it("关闭态与 sm 尺寸", () => {
    const wrapper = mount(ToggleSwitch, { props: { modelValue: false, label: "启用", size: "sm" } });
    const button = wrapper.get('[role="switch"]');
    expect(button.attributes("aria-checked")).toBe("false");
    expect(button.classes()).toContain("al-switch--off");
    expect(button.classes()).toContain("al-switch--sm");
    wrapper.unmount();
  });

  it("点击切换并派发 update:modelValue 与 commit", async () => {
    const wrapper = mount(ToggleSwitch, { props: { modelValue: false, label: "启用" } });
    await wrapper.get('[role="switch"]').trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual([true]);
    expect(wrapper.emitted("commit")?.[0]).toEqual([true]);
    wrapper.unmount();
  });

  it("Space 与 Enter 切换，其他按键不响应", async () => {
    const wrapper = mount(ToggleSwitch, { props: { modelValue: false, label: "启用" } });
    const button = wrapper.get('[role="switch"]');

    await button.trigger("keydown", { key: " " });
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual([true]);
    expect(wrapper.emitted("commit")?.[0]).toEqual([true]);

    await wrapper.setProps({ modelValue: true });
    await button.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("update:modelValue")?.[1]).toEqual([false]);
    expect(wrapper.emitted("commit")?.[1]).toEqual([false]);

    await button.trigger("keydown", { key: "ArrowRight" });
    expect(wrapper.emitted("update:modelValue")).toHaveLength(2);
    wrapper.unmount();
  });

  it("未禁用时可被键盘聚焦", () => {
    const wrapper = mount(ToggleSwitch, {
      attachTo: document.body,
      props: { modelValue: false, label: "启用" },
    });
    const button = wrapper.get('[role="switch"]');
    (button.element as HTMLElement).focus();
    expect(document.activeElement).toBe(button.element);
    wrapper.unmount();
  });

  it("disabled 时不响应点击与键盘", async () => {
    const wrapper = mount(ToggleSwitch, { props: { modelValue: false, label: "启用", disabled: true } });
    const button = wrapper.get('[role="switch"]');
    expect(button.attributes("aria-disabled")).toBe("true");
    expect(button.attributes("tabindex")).toBe("-1");
    expect(button.attributes("disabled")).toBeDefined();
    await button.trigger("click");
    await button.trigger("keydown", { key: " " });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(wrapper.emitted("commit")).toBeUndefined();
    wrapper.unmount();
  });
});
