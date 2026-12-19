// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import EmptyState from "../../../../src/ui/primitives/EmptyState.vue";

describe("EmptyState", () => {
  it("渲染图标、标题、说明与操作区", () => {
    const wrapper = mount(EmptyState, {
      props: { icon: "wave", title: "尚未导入音频", description: "导入音频后可查看波形。" },
      slots: { default: '<button type="button">导入音频</button>' },
    });
    expect(wrapper.classes()).toContain("al-empty");
    const icon = wrapper.get("svg");
    expect(icon.attributes("width")).toBe("20");
    expect(icon.attributes("height")).toBe("20");
    expect(icon.attributes("aria-hidden")).toBe("true");
    expect(icon.classes()).toContain("al-empty__icon");
    expect(wrapper.get(".al-empty__title").text()).toBe("尚未导入音频");
    expect(wrapper.get(".al-empty__description").text()).toBe("导入音频后可查看波形。");
    expect(wrapper.get(".al-empty__actions button").text()).toBe("导入音频");
    wrapper.unmount();
  });

  it("缺省图标与说明时不渲染对应节点", () => {
    const wrapper = mount(EmptyState, { props: { title: "暂无 Preset" } });
    expect(wrapper.find("svg").exists()).toBe(false);
    expect(wrapper.find(".al-empty__description").exists()).toBe(false);
    expect(wrapper.get(".al-empty__title").text()).toBe("暂无 Preset");
    expect(wrapper.get(".al-empty__actions").text()).toBe("");
    wrapper.unmount();
  });

  it("不派发任何事件", () => {
    const wrapper = mount(EmptyState, { props: { title: "空" } });
    expect(wrapper.emitted()).toEqual({});
    wrapper.unmount();
  });
});
