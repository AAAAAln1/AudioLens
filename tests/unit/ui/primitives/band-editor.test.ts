// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import BandEditor from "../../../../src/ui/primitives/BandEditor.vue";

/**
 * 构造 17 段测试值。
 *
 * @param offset 偏移
 * @returns 17 段数值
 */
function values(offset = 0): number[] {
  return Array.from({ length: 17 }, (_, index) => index - 8 + offset);
}

/**
 * 挂载编辑器。
 *
 * @param overrides 覆盖属性
 * @returns 包装器
 */
function mountEditor(overrides: Record<string, unknown> = {}) {
  return mount(BandEditor, {
    props: {
      modelValue: values(),
      min: -20,
      max: 5,
      unit: "dB",
      label: "目标曲线",
      defaultValue: values(),
      ...overrides,
    },
  });
}

/**
 * 计算当前步长（与实现同一公式）。
 *
 * @param min 下限
 * @param max 上限
 * @returns 步长
 */
function stepOf(min: number, max: number): number {
  return Math.max(0.1, Math.round(((max - min) / 100) * 10) / 10);
}

describe("BandEditor", () => {
  it("渲染 17 个可聚焦的滑块单元", () => {
    const wrapper = mountEditor();
    const cells = wrapper.findAll('[role="slider"]');
    expect(cells).toHaveLength(17);
    cells.forEach((cell, index) => {
      expect(cell.attributes("data-band-index")).toBe(String(index + 1));
      expect(cell.attributes("tabindex")).toBe("0");
      expect(cell.attributes("aria-valuemin")).toBe("-20");
      expect(cell.attributes("aria-valuemax")).toBe("5");
      expect(cell.attributes("aria-valuenow")).toBe(String(index - 8));
      expect(cell.attributes("aria-label")).toContain(`第 ${index + 1} 段`);
    });
    expect(wrapper.get('[role="group"]').attributes("aria-label")).toBe("目标曲线（17 段）");
  });

  it("键盘按步长增减并发出整组更新", async () => {
    const wrapper = mountEditor();
    const cell = wrapper.findAll('[role="slider"]')[0];
    if (!cell) {
      throw new Error("缺少滑块单元");
    }
    await cell.trigger("keydown", { key: "ArrowUp" });
    const updates = wrapper.emitted("update:modelValue") ?? [];
    const first = updates[0]?.[0] as number[];
    expect(first).toHaveLength(17);
    expect(first[0]).toBe(Number((-8 + stepOf(-20, 5)).toFixed(6)));
    expect(first[1]).toBe(-7);
    expect(wrapper.emitted("commit")).toHaveLength(1);
    await cell.trigger("keydown", { key: "ArrowDown" });
    const second = (wrapper.emitted("update:modelValue") ?? [])[1]?.[0] as number[];
    expect(second[0]).toBe(Number((-8 - stepOf(-20, 5)).toFixed(6)));
  });

  it("Home 与 End 到边界", async () => {
    const wrapper = mountEditor();
    const cell = wrapper.findAll('[role="slider"]')[2];
    if (!cell) {
      throw new Error("缺少滑块单元");
    }
    await cell.trigger("keydown", { key: "Home" });
    await cell.trigger("keydown", { key: "End" });
    const updates = wrapper.emitted("update:modelValue") ?? [];
    expect((updates[0]?.[0] as number[])[2]).toBe(-20);
    expect((updates[1]?.[0] as number[])[2]).toBe(5);
  });

  it("双击单列恢复该项默认值", async () => {
    const wrapper = mountEditor({ defaultValue: values(3) });
    const cell = wrapper.findAll('[role="slider"]')[5];
    if (!cell) {
      throw new Error("缺少滑块单元");
    }
    await cell.trigger("dblclick");
    const next = (wrapper.emitted("update:modelValue") ?? [])[0]?.[0] as number[];
    expect(next[5]).toBe(values(3)[5]);
    expect(next[4]).toBe(-4);
  });

  it("全部复位发出 reset", async () => {
    const wrapper = mountEditor();
    await wrapper.get("button.al-band__reset").trigger("click");
    expect(wrapper.emitted("reset")).toHaveLength(1);
  });

  it("editableCount 之后的列被禁用且不响应键盘", async () => {
    const wrapper = mountEditor({ editableCount: 3 });
    const cells = wrapper.findAll('[role="slider"]');
    expect(cells[2]?.attributes("tabindex")).toBe("0");
    expect(cells[3]?.attributes("tabindex")).toBe("-1");
    expect(cells[3]?.attributes("aria-disabled")).toBe("true");
    await cells[3]?.trigger("keydown", { key: "ArrowUp" });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
  });

  it("整体禁用时全部不可编辑", async () => {
    const wrapper = mountEditor({ disabled: true });
    const cells = wrapper.findAll('[role="slider"]');
    expect(cells.every((cell) => cell.attributes("tabindex") === "-1")).toBe(true);
    expect(wrapper.get("button.al-band__reset").attributes("disabled")).toBeDefined();
    await cells[0]?.trigger("keydown", { key: "ArrowUp" });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
  });

  it("竖向拖拽改变数值并在抬起时 commit", async () => {
    const wrapper = mountEditor();
    const cell = wrapper.findAll('[role="slider"]')[8];
    if (!cell) {
      throw new Error("缺少滑块单元");
    }
    await cell.trigger("pointerdown", { button: 0, pointerId: 1, clientY: 200 });
    await cell.trigger("pointermove", { pointerId: 1, clientY: 140 });
    await cell.trigger("pointerup", { pointerId: 1 });
    const next = (wrapper.emitted("update:modelValue") ?? [])[0]?.[0] as number[];
    expect(next[8]).toBeGreaterThan(0);
    expect(wrapper.emitted("commit")).toHaveLength(1);
  });
});
