// @vitest-environment jsdom
/**
 * ScrollArea：region 语义、可聚焦与插槽渲染。
 */
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import ScrollArea from "../../../../src/ui/primitives/ScrollArea.vue";

describe("ScrollArea", () => {
  it("渲染带 aria-label 的可聚焦 region", () => {
    const wrapper = mount(ScrollArea, { props: { label: "文件列表" } });
    const root = wrapper.get("div.al-scroll");
    expect(root.attributes("role")).toBe("region");
    expect(root.attributes("tabindex")).toBe("0");
    expect(root.attributes("aria-label")).toBe("文件列表");
    wrapper.unmount();
  });

  it("渲染默认插槽内容", () => {
    const wrapper = mount(ScrollArea, {
      props: { label: "文件列表" },
      slots: { default: '<p class="row">第一行</p><p class="row">第二行</p>' },
    });
    expect(wrapper.findAll("p.row")).toHaveLength(2);
    expect(wrapper.get(".al-scroll").text()).toContain("第二行");
    wrapper.unmount();
  });
});
