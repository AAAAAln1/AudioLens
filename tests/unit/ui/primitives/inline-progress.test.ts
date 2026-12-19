// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import InlineProgress from "../../../../src/ui/primitives/InlineProgress.vue";

/**
 * 读取元素内联宽度。
 *
 * @param element 元素
 * @returns 宽度
 */
function widthOf(element: Element): string {
  return (element as HTMLElement).style.width;
}

/**
 * 读取每段的状态修饰类。
 *
 * @param segments 分段包装器
 * @returns 状态列表
 */
function statuses(segments: readonly { classes(): string[] }[]): string[] {
  return segments.map((segment) => {
    const modifier = segment
      .classes()
      .find((name) => name.startsWith("al-progress__segment--"))
      ?.replace("al-progress__segment--", "");
    return modifier ?? "";
  });
}

describe("InlineProgress", () => {
  it("默认渲染单段轨道与 progressbar 语义", () => {
    const wrapper = mount(InlineProgress, { props: { value: 40 } });
    expect(wrapper.attributes("role")).toBe("progressbar");
    expect(wrapper.attributes("aria-valuenow")).toBe("40");
    expect(wrapper.attributes("aria-valuemin")).toBe("0");
    expect(wrapper.attributes("aria-valuemax")).toBe("100");
    expect(wrapper.attributes("aria-label")).toBeUndefined();
    expect(wrapper.classes()).toEqual(expect.arrayContaining(["al-progress", "al-progress--running"]));
    expect(wrapper.classes()).not.toContain("al-progress--segmented");
    expect(wrapper.findAll(".al-progress__segment")).toHaveLength(1);
    expect(statuses(wrapper.findAll(".al-progress__segment"))).toEqual(["current"]);
    expect(widthOf(wrapper.get(".al-progress__fill").element)).toBe("40%");
    wrapper.unmount();
  });

  it("有 label 时挂 aria-label", () => {
    const wrapper = mount(InlineProgress, { props: { value: 10, label: "处理进度" } });
    expect(wrapper.attributes("aria-label")).toBe("处理进度");
    wrapper.unmount();
  });

  it("进度钳制到 0–100，非有限值按 0 处理", () => {
    const over = mount(InlineProgress, { props: { value: 140 } });
    expect(over.attributes("aria-valuenow")).toBe("100");
    expect(widthOf(over.get(".al-progress__fill").element)).toBe("100%");
    over.unmount();

    const under = mount(InlineProgress, { props: { value: -20 } });
    expect(under.attributes("aria-valuenow")).toBe("0");
    expect(widthOf(under.get(".al-progress__fill").element)).toBe("0%");
    under.unmount();

    const invalid = mount(InlineProgress, { props: { value: Number.NaN } });
    expect(invalid.attributes("aria-valuenow")).toBe("0");
    invalid.unmount();
  });

  it("分段时按占比填充：已完成、当前与未到段", () => {
    const wrapper = mount(InlineProgress, { props: { value: 62.5, segments: 4 } });
    expect(wrapper.classes()).toContain("al-progress--segmented");
    expect(wrapper.findAll(".al-progress__segment")).toHaveLength(4);
    expect(statuses(wrapper.findAll(".al-progress__segment"))).toEqual(["complete", "complete", "current", "pending"]);
    expect(wrapper.findAll(".al-progress__fill").map((fill) => widthOf(fill.element))).toEqual([
      "100%",
      "100%",
      "50%",
      "0%",
    ]);
    wrapper.unmount();
  });

  it("分段进度为 0 或 100 的边界", () => {
    const start = mount(InlineProgress, { props: { value: 0, segments: 3 } });
    expect(statuses(start.findAll(".al-progress__segment"))).toEqual(["current", "pending", "pending"]);
    expect(start.findAll(".al-progress__fill").map((fill) => widthOf(fill.element))).toEqual(["0%", "0%", "0%"]);
    start.unmount();

    const end = mount(InlineProgress, { props: { value: 100, segments: 3 } });
    expect(statuses(end.findAll(".al-progress__segment"))).toEqual(["complete", "complete", "complete"]);
    expect(end.findAll(".al-progress__fill").map((fill) => widthOf(fill.element))).toEqual(["100%", "100%", "100%"]);
    end.unmount();
  });

  it("state=error 时当前段为错误色", () => {
    const wrapper = mount(InlineProgress, { props: { value: 40, segments: 4, state: "error" } });
    expect(wrapper.classes()).toContain("al-progress--error");
    expect(statuses(wrapper.findAll(".al-progress__segment"))).toEqual(["complete", "error", "pending", "pending"]);
    expect(wrapper.findAll(".al-progress__fill").map((fill) => widthOf(fill.element))).toEqual([
      "100%",
      "60%",
      "0%",
      "0%",
    ]);
    wrapper.unmount();

    const single = mount(InlineProgress, { props: { value: 40, state: "error" } });
    expect(statuses(single.findAll(".al-progress__segment"))).toEqual(["error"]);
    expect(widthOf(single.get(".al-progress__fill").element)).toBe("40%");
    single.unmount();
  });

  it("state=done 时全部段为完成色", () => {
    const wrapper = mount(InlineProgress, { props: { value: 60, segments: 3, state: "done" } });
    expect(wrapper.classes()).toContain("al-progress--done");
    expect(statuses(wrapper.findAll(".al-progress__segment"))).toEqual(["done", "done", "done"]);
    expect(wrapper.findAll(".al-progress__fill").map((fill) => widthOf(fill.element))).toEqual([
      "100%",
      "100%",
      "100%",
    ]);
    expect(wrapper.attributes("aria-valuenow")).toBe("60");
    wrapper.unmount();
  });

  it("不派发任何事件", () => {
    const wrapper = mount(InlineProgress, { props: { value: 0 } });
    expect(wrapper.emitted()).toEqual({});
    wrapper.unmount();
  });
});
