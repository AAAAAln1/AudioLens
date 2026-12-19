// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import IconButton from "../../../../src/ui/primitives/IconButton.vue";

describe("IconButton", () => {
  it("渲染正方形图标按钮，可访问名同时写入 aria-label 与 title", () => {
    const wrapper = mount(IconButton, { props: { icon: "close", label: "关闭" } });
    const button = wrapper.get("button");
    expect(button.classes()).toContain("al-icon-button");
    expect(button.classes()).toContain("al-icon-button--28");
    expect(button.attributes("type")).toBe("button");
    expect(button.attributes("aria-label")).toBe("关闭");
    expect(button.attributes("title")).toBe("关闭");
    expect(button.attributes("aria-disabled")).toBeUndefined();
    expect(button.text()).toBe("");
    const svg = wrapper.get("svg");
    expect(svg.attributes("aria-hidden")).toBe("true");
    expect(svg.attributes("width")).toBe("16");
    wrapper.unmount();
  });

  it("尺寸映射到类名与图标尺寸", () => {
    const small = mount(IconButton, { props: { icon: "help", size: 24, label: "帮助" } });
    expect(small.get("button").classes()).toContain("al-icon-button--24");
    expect(small.get("svg").attributes("width")).toBe("14");
    small.unmount();

    const large = mount(IconButton, { props: { icon: "agent", size: 32, label: "让 Agent 帮我调" } });
    expect(large.get("button").classes()).toContain("al-icon-button--32");
    expect(large.get("svg").attributes("width")).toBe("20");
    large.unmount();
  });

  it("点击派发 click", async () => {
    const wrapper = mount(IconButton, { props: { icon: "settings", label: "设置" } });
    await wrapper.get("button").trigger("click");
    expect(wrapper.emitted("click")).toHaveLength(1);
    wrapper.unmount();
  });

  it("未禁用时可被键盘聚焦", () => {
    const wrapper = mount(IconButton, { attachTo: document.body, props: { icon: "settings", label: "设置" } });
    const button = wrapper.get("button");
    (button.element as HTMLElement).focus();
    expect(document.activeElement).toBe(button.element);
    wrapper.unmount();
  });

  it("disabled 时不派发 click", async () => {
    const wrapper = mount(IconButton, { props: { icon: "close", label: "关闭", disabled: true } });
    const button = wrapper.get("button");
    expect(button.attributes("aria-disabled")).toBe("true");
    expect(button.attributes("tabindex")).toBe("-1");
    expect(button.attributes("disabled")).toBeDefined();
    expect(button.attributes("aria-label")).toBe("关闭");
    await button.trigger("click");
    expect(wrapper.emitted("click")).toBeUndefined();
    wrapper.unmount();
  });
});
