// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import AppButton from "../../../../src/ui/primitives/AppButton.vue";

describe("AppButton", () => {
  it("默认渲染为次按钮并显示标签文字", () => {
    const wrapper = mount(AppButton, { slots: { default: "应用并生成" } });
    const button = wrapper.get("button");
    expect(button.classes()).toContain("al-button");
    expect(button.classes()).toContain("al-button--secondary");
    expect(button.classes()).toContain("al-button--md");
    expect(button.attributes("type")).toBe("button");
    expect(button.text()).toBe("应用并生成");
    expect(button.attributes("aria-disabled")).toBeUndefined();
    expect(button.attributes("aria-busy")).toBeUndefined();
    expect(button.attributes("tabindex")).toBeUndefined();
    expect(wrapper.find(".al-button__icon").exists()).toBe(false);
    expect(wrapper.find(".al-button__spinner").exists()).toBe(false);
    wrapper.unmount();
  });

  it("变体、尺寸、block 与 type 映射到类名与属性", () => {
    const wrapper = mount(AppButton, {
      props: { variant: "danger", size: "lg", block: true, type: "submit" },
      slots: { default: "删除" },
    });
    const button = wrapper.get("button");
    expect(button.classes()).toContain("al-button--danger");
    expect(button.classes()).toContain("al-button--lg");
    expect(button.classes()).toContain("al-button--block");
    expect(button.attributes("type")).toBe("submit");
    wrapper.unmount();
  });

  it("图标按 iconPosition 排在文字前后，尺寸随按钮尺寸变化", () => {
    const start = mount(AppButton, {
      props: { icon: "play", iconPosition: "start" },
      slots: { default: "播放" },
    });
    const startChildren = [...start.get("button").element.children].map((child) => child.getAttribute("class") ?? "");
    expect(startChildren[0]).toContain("al-button__icon");
    expect(startChildren[startChildren.length - 1]).toContain("al-button__label");
    expect(start.get("svg").attributes("width")).toBe("16");
    start.unmount();

    const end = mount(AppButton, {
      props: { icon: "export", iconPosition: "end", size: "lg" },
      slots: { default: "导出" },
    });
    const endChildren = [...end.get("button").element.children].map((child) => child.getAttribute("class") ?? "");
    expect(endChildren[0]).toContain("al-button__label");
    expect(endChildren[endChildren.length - 1]).toContain("al-button__icon");
    expect(end.get("svg").attributes("width")).toBe("20");
    end.unmount();

    const small = mount(AppButton, { props: { icon: "plus", size: "sm" }, slots: { default: "添加" } });
    expect(small.get("svg").attributes("width")).toBe("14");
    small.unmount();
  });

  it("点击派发 click", async () => {
    const wrapper = mount(AppButton, { slots: { default: "播放" } });
    await wrapper.get("button").trigger("click");
    expect(wrapper.emitted("click")).toHaveLength(1);
    wrapper.unmount();
  });

  it("未禁用时可被键盘聚焦", () => {
    const wrapper = mount(AppButton, { attachTo: document.body, slots: { default: "播放" } });
    const button = wrapper.get("button");
    (button.element as HTMLElement).focus();
    expect(document.activeElement).toBe(button.element);
    wrapper.unmount();
  });

  it("loading 时环形进度替代图标、aria-busy 为真且不派发 click", async () => {
    const wrapper = mount(AppButton, {
      props: { icon: "play", loading: true },
      slots: { default: "播放" },
    });
    const button = wrapper.get("button");
    expect(button.classes()).toContain("al-button--loading");
    expect(button.attributes("aria-busy")).toBe("true");
    expect(button.attributes("aria-disabled")).toBe("true");
    expect(button.attributes("tabindex")).toBe("-1");
    expect(button.text()).toBe("播放");
    expect(wrapper.find(".al-button__spinner").exists()).toBe(true);
    expect(wrapper.find(".al-button__icon").exists()).toBe(false);
    await button.trigger("click");
    expect(wrapper.emitted("click")).toBeUndefined();
    wrapper.unmount();
  });

  it("disabled 时不派发 click", async () => {
    const wrapper = mount(AppButton, { props: { disabled: true }, slots: { default: "播放" } });
    const button = wrapper.get("button");
    expect(button.attributes("aria-disabled")).toBe("true");
    expect(button.attributes("tabindex")).toBe("-1");
    expect(button.attributes("disabled")).toBeDefined();
    expect(button.attributes("aria-busy")).toBeUndefined();
    await button.trigger("click");
    expect(wrapper.emitted("click")).toBeUndefined();
    wrapper.unmount();
  });
});
