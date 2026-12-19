// @vitest-environment jsdom
/**
 * ToolStrip：toolbar 语义与分组 / 分隔线结构。
 */
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import ToolStrip from "../../../../src/ui/primitives/ToolStrip.vue";

describe("ToolStrip", () => {
  it("渲染带 aria-label 的 toolbar", () => {
    const wrapper = mount(ToolStrip, { props: { ariaLabel: "显示工具条" } });
    const root = wrapper.get("div.al-toolstrip");
    expect(root.attributes("role")).toBe("toolbar");
    expect(root.attributes("aria-label")).toBe("显示工具条");
    wrapper.unmount();
  });

  it("渲染调用方提供的按钮组与分隔线", () => {
    const wrapper = mount(ToolStrip, {
      props: { ariaLabel: "显示工具条" },
      slots: {
        default:
          '<div class="al-toolstrip__group"><button type="button">放大</button><button type="button">缩小</button></div>' +
          '<span class="al-toolstrip__sep"></span>' +
          '<div class="al-toolstrip__group"><button type="button">适配</button></div>',
      },
    });
    expect(wrapper.findAll(".al-toolstrip__group")).toHaveLength(2);
    expect(wrapper.findAll(".al-toolstrip__sep")).toHaveLength(1);
    expect(wrapper.findAll("button")).toHaveLength(3);
    wrapper.unmount();
  });
});
