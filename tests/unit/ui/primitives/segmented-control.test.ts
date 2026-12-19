// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import SegmentedControl from "../../../../src/ui/primitives/SegmentedControl.vue";

const OPTIONS = [
  { value: "light", label: "轻" },
  { value: "standard", label: "标准", icon: "wave" },
  { value: "strong", label: "强", disabled: true },
] as const;

describe("SegmentedControl", () => {
  it("渲染 radiogroup 与 radio，暴露选中态与 roving tabindex", () => {
    const wrapper = mount(SegmentedControl, {
      props: { modelValue: "standard", options: OPTIONS, ariaLabel: "强度" },
    });
    const group = wrapper.get('[role="radiogroup"]');
    expect(group.classes()).toContain("al-segmented");
    expect(group.classes()).toContain("al-segmented--md");
    expect(group.attributes("aria-label")).toBe("强度");

    const radios = wrapper.findAll('[role="radio"]');
    expect(radios).toHaveLength(3);
    expect(radios.map((radio) => radio.attributes("aria-checked"))).toEqual(["false", "true", "false"]);
    expect(radios.map((radio) => radio.attributes("tabindex"))).toEqual(["-1", "0", "-1"]);
    expect(radios[0]?.classes()).toContain("al-segmented__item");
    expect(radios[1]?.classes()).toContain("al-segmented__item--selected");
    expect(radios[0]?.classes()).not.toContain("al-segmented__item--selected");
    expect(radios[2]?.attributes("aria-disabled")).toBe("true");
    expect(radios[2]?.attributes("disabled")).toBeDefined();
    expect(radios[0]?.text()).toBe("轻");
    expect(wrapper.findAll("svg")).toHaveLength(1);
    expect(wrapper.get("svg").attributes("width")).toBe("16");
    wrapper.unmount();
  });

  it("roving tabindex 与选中类名跟随 modelValue", async () => {
    const wrapper = mount(SegmentedControl, {
      props: { modelValue: "light", options: OPTIONS, ariaLabel: "强度", size: "sm" },
    });
    expect(wrapper.get('[role="radiogroup"]').classes()).toContain("al-segmented--sm");
    await wrapper.setProps({ modelValue: "standard" });
    const radios = wrapper.findAll('[role="radio"]');
    expect(radios.map((radio) => radio.attributes("tabindex"))).toEqual(["-1", "0", "-1"]);
    expect(radios[1]?.classes()).toContain("al-segmented__item--selected");
    wrapper.unmount();
  });

  it("点击可用段派发 update:modelValue 与 commit", async () => {
    const wrapper = mount(SegmentedControl, {
      props: { modelValue: "standard", options: OPTIONS, ariaLabel: "强度" },
    });
    await wrapper.findAll('[role="radio"]')[0]?.trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual(["light"]);
    expect(wrapper.emitted("commit")?.[0]).toEqual(["light"]);
    wrapper.unmount();
  });

  it("点击已选中段与禁用段都不派发事件", async () => {
    const wrapper = mount(SegmentedControl, {
      props: { modelValue: "standard", options: OPTIONS, ariaLabel: "强度" },
    });
    const radios = wrapper.findAll('[role="radio"]');
    await radios[1]?.trigger("click");
    await radios[2]?.trigger("click");
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(wrapper.emitted("commit")).toBeUndefined();
    wrapper.unmount();
  });

  it("方向键移动并选中，跳过禁用项且首尾循环", async () => {
    const wrapper = mount(SegmentedControl, {
      attachTo: document.body,
      props: { modelValue: "light", options: OPTIONS, ariaLabel: "强度" },
    });
    const radios = wrapper.findAll('[role="radio"]');

    await radios[0]?.trigger("keydown", { key: "ArrowRight" });
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual(["standard"]);
    expect(document.activeElement).toBe(radios[1]?.element);
    await wrapper.setProps({ modelValue: "standard" });

    // 下一个是禁用段，循环回第一个可用段
    await radios[1]?.trigger("keydown", { key: "ArrowDown" });
    expect(wrapper.emitted("update:modelValue")?.[1]).toEqual(["light"]);
    expect(document.activeElement).toBe(radios[0]?.element);
    await wrapper.setProps({ modelValue: "light" });

    // 往前是禁用段，循环到最后一个可用段
    await radios[0]?.trigger("keydown", { key: "ArrowUp" });
    expect(wrapper.emitted("update:modelValue")?.[2]).toEqual(["standard"]);
    await wrapper.setProps({ modelValue: "standard" });

    await radios[1]?.trigger("keydown", { key: "ArrowLeft" });
    expect(wrapper.emitted("update:modelValue")?.[3]).toEqual(["light"]);
    wrapper.unmount();
  });

  it("Home / End 到首尾可用段", async () => {
    const wrapper = mount(SegmentedControl, {
      props: { modelValue: "standard", options: OPTIONS, ariaLabel: "强度" },
    });
    const radios = wrapper.findAll('[role="radio"]');

    await radios[1]?.trigger("keydown", { key: "Home" });
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual(["light"]);
    await wrapper.setProps({ modelValue: "light" });

    // 末尾是禁用段，End 落到最后一个可用段
    await radios[0]?.trigger("keydown", { key: "End" });
    expect(wrapper.emitted("update:modelValue")?.[1]).toEqual(["standard"]);
    wrapper.unmount();
  });

  it("其他按键不派发事件", async () => {
    const wrapper = mount(SegmentedControl, {
      props: { modelValue: "light", options: OPTIONS, ariaLabel: "强度" },
    });
    await wrapper.findAll('[role="radio"]')[0]?.trigger("keydown", { key: "a" });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    wrapper.unmount();
  });

  it("全部禁用时没有可聚焦段且键盘不派发事件", async () => {
    const wrapper = mount(SegmentedControl, {
      props: {
        modelValue: "a",
        options: [
          { value: "a", label: "甲", disabled: true },
          { value: "b", label: "乙", disabled: true },
        ],
        ariaLabel: "全禁用",
      },
    });
    const radios = wrapper.findAll('[role="radio"]');
    expect(radios.map((radio) => radio.attributes("tabindex"))).toEqual(["-1", "-1"]);
    await radios[0]?.trigger("keydown", { key: "ArrowRight" });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    wrapper.unmount();
  });
});
