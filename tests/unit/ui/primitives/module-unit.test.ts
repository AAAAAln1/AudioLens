// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import ModuleUnit from "../../../../src/ui/primitives/ModuleUnit.vue";

describe("ModuleUnit", () => {
  it("渲染标题、LED、讲解与 Agent 入口", () => {
    const wrapper = mount(ModuleUnit, {
      props: { title: "动态 EQ", enabled: true, paramCount: 50 },
      slots: { default: "<p>主体内容</p>" },
    });
    expect(wrapper.classes()).toContain("al-unit");
    expect(wrapper.classes()).toContain("module-accordion");
    expect(wrapper.text()).toContain("动态 EQ");
    expect(wrapper.text()).toContain("50 项参数");
    expect(wrapper.findAll("button[aria-label='讲解：动态 EQ']")).toHaveLength(1);
    expect(wrapper.findAll("button[aria-label='让 Agent 帮我调：动态 EQ']")).toHaveLength(1);
    expect(wrapper.get('[role="switch"]').attributes("aria-checked")).toBe("true");
    expect(wrapper.text()).toContain("主体内容");
  });

  it("标题条展开与折叠主体", async () => {
    const wrapper = mount(ModuleUnit, { props: { title: "降噪", enabled: false } });
    const toggle = wrapper.get("button.module-accordion__header");
    const body = wrapper.get(".al-unit__body");
    expect(toggle.attributes("aria-expanded")).toBe("true");
    expect(body.attributes("role")).toBe("region");
    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("false");
    expect(wrapper.emitted("open-change")).toEqual([[false]]);
    expect(body.isVisible()).toBe(false);
  });

  it("开关、讲解与 Agent 入口分别发出事件", async () => {
    const wrapper = mount(ModuleUnit, { props: { title: "饱和", enabled: false } });
    await wrapper.get('[role="switch"]').trigger("click");
    await wrapper.get("button[aria-label='讲解：饱和']").trigger("click");
    await wrapper.get("button[aria-label='让 Agent 帮我调：饱和']").trigger("click");
    expect(wrapper.emitted("toggle")).toHaveLength(1);
    expect(wrapper.emitted("explain")).toHaveLength(1);
    expect(wrapper.emitted("ask-agent")).toHaveLength(1);
  });

  it("常开模块不渲染开关", () => {
    const wrapper = mount(ModuleUnit, { props: { title: "输出", enabled: true, hasToggle: false } });
    expect(wrapper.find('[role="switch"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("该模块始终生效");
  });

  it("选中态与受控展开", async () => {
    const wrapper = mount(ModuleUnit, { props: { title: "均衡", enabled: true, selected: true, open: false } });
    expect(wrapper.classes()).toContain("al-unit--selected");
    expect(wrapper.get("button.module-accordion__header").attributes("aria-expanded")).toBe("false");
    await wrapper.setProps({ open: true });
    expect(wrapper.get("button.module-accordion__header").attributes("aria-expanded")).toBe("true");
  });

  it("可隐藏讲解与 Agent 入口", () => {
    const wrapper = mount(ModuleUnit, {
      props: { title: "降噪", enabled: true, showExplain: false, showAskAgent: false },
    });
    expect(wrapper.find("button[aria-label='讲解：降噪']").exists()).toBe(false);
    expect(wrapper.find("button[aria-label='让 Agent 帮我调：降噪']").exists()).toBe(false);
    expect(wrapper.find('[role="switch"]').exists()).toBe(true);
  });
});
