// @vitest-environment jsdom
/**
 * Panel：标题条与 aria-labelledby 关联、主体与动作区插槽。
 */
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import Panel from "../../../../src/ui/primitives/Panel.vue";

describe("Panel", () => {
  it("标题条通过 aria-labelledby 关联", () => {
    const wrapper = mount(Panel, { props: { title: "参数" }, slots: { default: "<p>主体</p>" } });
    const section = wrapper.get("section.al-panel");
    const titleId = section.attributes("aria-labelledby");
    expect(titleId).toBeTruthy();
    const title = wrapper.get(".al-panel__title");
    expect(title.attributes("id")).toBe(titleId);
    expect(title.text()).toBe("参数");
    expect(wrapper.get(".al-panel__body").text()).toContain("主体");
    wrapper.unmount();
  });

  it("没有 actions 插槽时不渲染动作区", () => {
    const wrapper = mount(Panel, { props: { title: "参数" } });
    expect(wrapper.find(".al-panel__actions").exists()).toBe(false);
    wrapper.unmount();
  });

  it("actions 插槽渲染在标题条内", () => {
    const wrapper = mount(Panel, {
      props: { title: "参数" },
      slots: { default: "<p>主体</p>", actions: '<button type="button" class="act">更多</button>' },
    });
    const header = wrapper.get(".al-panel__header");
    expect(header.get(".al-panel__actions button.act").text()).toBe("更多");
    wrapper.unmount();
  });
});
