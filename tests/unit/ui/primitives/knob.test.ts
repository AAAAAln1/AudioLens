// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import Knob from "../../../../src/ui/primitives/Knob.vue";

interface KnobProps {
  modelValue: number;
  min: number;
  max: number;
  step?: number;
  defaultValue: number;
  unit: string;
  label: string;
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  invalid?: boolean;
  modified?: boolean;
  source?: "default" | "derived" | "model" | "user";
  errorId?: string;
}

const BASE: KnobProps = { modelValue: 0.5, min: 0, max: 1, defaultValue: 0.5, unit: "%", label: "强度" };

/**
 * 挂载旋钮，并给 dial 装上 jsdom 缺失的指针捕获方法。
 *
 * @param overrides 覆盖的 props
 * @returns wrapper
 */
function mountKnob(overrides: Partial<KnobProps> = {}) {
  const wrapper = mount(Knob, { props: { ...BASE, ...overrides } });
  const dial = wrapper.get(".al-knob__dial").element;
  Object.defineProperty(dial, "setPointerCapture", { value: vi.fn() });
  Object.defineProperty(dial, "hasPointerCapture", { value: vi.fn(() => true) });
  Object.defineProperty(dial, "releasePointerCapture", { value: vi.fn() });
  return wrapper;
}

/**
 * 把最近一次 update:modelValue 回写为 props，模拟 v-model。
 *
 * @param wrapper 组件 wrapper
 */
async function syncModel(wrapper: ReturnType<typeof mountKnob>): Promise<void> {
  const events = wrapper.emitted("update:modelValue") ?? [];
  const last = events[events.length - 1]?.[0];
  if (typeof last === "number") {
    await wrapper.setProps({ modelValue: last });
  }
}

/**
 * 收集已派发的更新值。
 *
 * @param wrapper 组件 wrapper
 * @returns 数值数组
 */
function updates(wrapper: ReturnType<typeof mountKnob>): unknown[] {
  return (wrapper.emitted("update:modelValue") ?? []).map((entry) => entry[0]);
}

/**
 * 派发滚轮事件。
 *
 * VTU 的 trigger 无法为 WheelEvent 写入只有 getter 的 ctrlKey / metaKey，因此直接构造事件。
 *
 * @param element 目标元素
 * @param init 事件初始化参数
 */
function dispatchWheel(element: Element, init: WheelEventInit): void {
  element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init }));
}

describe("Knob 几何", () => {
  it("轨道弧、值弧、帽与指针按设计稿绘制", () => {
    const wrapper = mountKnob();
    expect(wrapper.get("svg").attributes("viewBox")).toBe("0 0 48 48");
    expect(wrapper.get(".al-knob__arc--track").attributes("d")).toBe("M 11.272 36.728 A 18 18 0 1 1 36.728 36.728");
    expect(wrapper.get(".al-knob__arc--value").attributes("d")).toBe("M 11.272 36.728 A 18 18 0 0 1 24 6");
    expect(wrapper.get(".al-knob__cap").attributes("r")).toBe("12.5");
    expect(wrapper.get(".al-knob__pointer").attributes("d")).toBe("M 24 24 L 24 14");
    expect(wrapper.get(".al-knob__readout").text()).toBe("0.5");
    expect(wrapper.get(".al-knob__unit").text()).toBe("%");
    expect(wrapper.get(".al-knob__label").text()).toBe("强度");
    wrapper.unmount();
  });

  it("值弧路径随值变化，跨 180° 时 large-arc-flag 为 1", async () => {
    const wrapper = mountKnob({ modelValue: 1 });
    expect(wrapper.get(".al-knob__arc--value").attributes("d")).toBe("M 11.272 36.728 A 18 18 0 1 1 36.728 36.728");
    await wrapper.setProps({ modelValue: 0 });
    expect(wrapper.get(".al-knob__arc--value").attributes("d")).toBe("");
    wrapper.unmount();
  });

  it("双极性时值弧从正上方（270°）起画，负值逆时针", () => {
    const wrapper = mountKnob({ modelValue: -0.5, min: -1, max: 1, defaultValue: 0 });
    expect(wrapper.get(".al-knob__arc--value").attributes("d")).toBe("M 24 6 A 18 18 0 0 0 7.37 17.112");
    wrapper.unmount();
  });

  it("Hz 且跨度 ≥ 100 倍时按对数映射", () => {
    const log = mountKnob({ modelValue: 200, min: 20, max: 20000, unit: "Hz", defaultValue: 1000 });
    expect(log.get(".al-knob__pointer").attributes("d")).toBe("M 24 24 L 16.929 16.929");
    const linear = mountKnob({ modelValue: 200, min: 20, max: 20000, unit: "dB", defaultValue: 1000 });
    expect(linear.get(".al-knob__pointer").attributes("d")).not.toBe("M 24 24 L 16.929 16.929");
    log.unmount();
    linear.unmount();
  });
});

describe("Knob 量化与边界", () => {
  it("缺省步长为 (max - min) / 100，显式步长按步长取整", async () => {
    const wrapper = mountKnob({ modelValue: 0.5 });
    const dial = wrapper.get(".al-knob__dial");
    await dial.trigger("keydown", { key: "ArrowUp" });
    expect(updates(wrapper)).toEqual([0.51]);
    await syncModel(wrapper);
    await dial.trigger("keydown", { key: "PageUp" });
    expect(updates(wrapper)).toEqual([0.51, 0.61]);
    const stepped = mountKnob({ modelValue: 0.5, step: 0.1 });
    await stepped.get(".al-knob__dial").trigger("keydown", { key: "ArrowDown" });
    expect(updates(stepped)).toEqual([0.4]);
    wrapper.unmount();
    stepped.unmount();
  });

  it("到达边界后不再派发 update 与 commit", async () => {
    const wrapper = mountKnob({ modelValue: 1, step: 0.1 });
    await wrapper.get(".al-knob__dial").trigger("keydown", { key: "ArrowUp" });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(wrapper.emitted("commit")).toBeUndefined();
    wrapper.unmount();
  });

  it("数值编辑提交时量化并 clamp", async () => {
    const wrapper = mountKnob({ modelValue: 0.5, step: 0.1 });
    await wrapper.get(".al-knob__value").trigger("click");
    await wrapper.get(".al-knob__input").setValue("0.84");
    await wrapper.get(".al-knob__input").trigger("keydown", { key: "Enter" });
    expect(updates(wrapper)).toEqual([0.8]);
    await syncModel(wrapper);
    await wrapper.get(".al-knob__value").trigger("click");
    await wrapper.get(".al-knob__input").setValue("5");
    await wrapper.get(".al-knob__input").trigger("keydown", { key: "Enter" });
    expect(updates(wrapper)).toEqual([0.8, 1]);
    wrapper.unmount();
  });
});

describe("Knob 指针拖拽", () => {
  it("按下后实时 update，抬起 commit", async () => {
    const wrapper = mountKnob({ modelValue: 0.5 });
    const dial = wrapper.get(".al-knob__dial");
    await dial.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    expect(wrapper.classes()).toContain("al-knob--dragging");
    await dial.trigger("pointermove", { clientY: 60, pointerId: 1 });
    expect(updates(wrapper)).toEqual([0.75]);
    expect(wrapper.emitted("commit")).toBeUndefined();
    await dial.trigger("pointerup", { clientY: 60, pointerId: 1 });
    expect(wrapper.emitted("commit")).toHaveLength(1);
    expect(wrapper.classes()).not.toContain("al-knob--dragging");
    wrapper.unmount();
  });

  it("按住 Shift 时位移按 0.2 精细化", async () => {
    const wrapper = mountKnob({ modelValue: 0.5 });
    const dial = wrapper.get(".al-knob__dial");
    await dial.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    await dial.trigger("pointermove", { clientY: 60, pointerId: 1, shiftKey: true });
    expect(updates(wrapper)).toEqual([0.55]);
    wrapper.unmount();
  });

  it("lg 尺寸拖拽行程为 220px", async () => {
    const wrapper = mountKnob({ modelValue: 0.5, size: "lg" });
    const dial = wrapper.get(".al-knob__dial");
    await dial.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    await dial.trigger("pointermove", { clientY: 60, pointerId: 1 });
    expect(updates(wrapper)).toEqual([0.68]);
    wrapper.unmount();
  });

  it("非主键按下不进入拖拽", async () => {
    const wrapper = mountKnob({ modelValue: 0.5 });
    const dial = wrapper.get(".al-knob__dial");
    await dial.trigger("pointerdown", { clientY: 100, pointerId: 2, button: 2 });
    await dial.trigger("pointermove", { clientY: 60, pointerId: 2 });
    await dial.trigger("pointerup", { clientY: 60, pointerId: 2 });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(wrapper.emitted("commit")).toBeUndefined();
    wrapper.unmount();
  });

  it("拖拽到边界后 clamp，不越界", async () => {
    const wrapper = mountKnob({ modelValue: 0.9 });
    const dial = wrapper.get(".al-knob__dial");
    await dial.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    await dial.trigger("pointermove", { clientY: -200, pointerId: 1 });
    expect(updates(wrapper)).toEqual([1]);
    await dial.trigger("pointerup", { clientY: -200, pointerId: 1 });
    expect(wrapper.emitted("commit")).toHaveLength(1);
    wrapper.unmount();
  });
});

describe("Knob 滚轮", () => {
  it("1 格 = 1 step，Ctrl/Cmd = 10 step，100ms 防抖后 commit", async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mountKnob({ modelValue: 0.5, step: 0.1 });
      const dial = wrapper.get(".al-knob__dial");
      dispatchWheel(dial.element, { deltaY: -100 });
      expect(updates(wrapper)).toEqual([]);
      await dial.trigger("focus");
      dispatchWheel(dial.element, { deltaY: -100 });
      expect(updates(wrapper)).toEqual([0.6]);
      expect(wrapper.emitted("commit")).toBeUndefined();
      await syncModel(wrapper);
      dispatchWheel(dial.element, { deltaY: -100 });
      vi.advanceTimersByTime(100);
      expect(wrapper.emitted("commit")).toHaveLength(1);
      expect(updates(wrapper)).toEqual([0.6, 0.7]);
      await syncModel(wrapper);
      dispatchWheel(dial.element, { deltaY: 100, ctrlKey: true });
      expect(updates(wrapper)).toEqual([0.6, 0.7, 0]);
      vi.advanceTimersByTime(100);
      expect(wrapper.emitted("commit")).toHaveLength(2);
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("值未变化（如已在边界）时不派发 commit", async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mountKnob({ modelValue: 1, step: 0.1 });
      dispatchWheel(wrapper.get(".al-knob__dial").element, { deltaY: -100 });
      vi.advanceTimersByTime(200);
      expect(wrapper.emitted("update:modelValue")).toBeUndefined();
      expect(wrapper.emitted("commit")).toBeUndefined();
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Knob 键盘", () => {
  it("方向键 ±1 step、PageUp/PageDown ±10 step、Home/End 到边界", async () => {
    const wrapper = mountKnob({ modelValue: 0.5, step: 0.1 });
    const dial = wrapper.get(".al-knob__dial");
    for (const key of ["ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft", "PageUp", "PageDown", "End", "Home"]) {
      await dial.trigger("keydown", { key });
      await syncModel(wrapper);
    }
    expect(updates(wrapper)).toEqual([0.6, 0.7, 0.6, 0.5, 1, 0, 1, 0]);
    expect(wrapper.emitted("commit")).toHaveLength(8);
    wrapper.unmount();
  });

  it("Backspace / Delete 派发 reset", async () => {
    const wrapper = mountKnob();
    const dial = wrapper.get(".al-knob__dial");
    await dial.trigger("keydown", { key: "Backspace" });
    await dial.trigger("keydown", { key: "Delete" });
    expect(wrapper.emitted("reset")).toHaveLength(2);
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    wrapper.unmount();
  });

  it("Enter / Space 进入数值编辑，Esc 取消且不派发", async () => {
    const wrapper = mountKnob({ modelValue: 0.5, step: 0.1 });
    const dial = wrapper.get(".al-knob__dial");
    await dial.trigger("keydown", { key: "Enter" });
    const input = wrapper.get(".al-knob__input");
    expect(input.attributes("type")).toBe("number");
    expect((input.element as HTMLInputElement).value).toBe("0.5");
    await input.setValue("0.9");
    await input.trigger("keydown", { key: "Escape" });
    expect(wrapper.find(".al-knob__input").exists()).toBe(false);
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    await dial.trigger("keydown", { key: " " });
    expect(wrapper.find(".al-knob__input").exists()).toBe(true);
    wrapper.unmount();
  });
});

describe("Knob 数值编辑", () => {
  it("点击读数进入编辑，失焦提交", async () => {
    const wrapper = mountKnob({ modelValue: 0.5, step: 0.1 });
    await wrapper.get(".al-knob__value").trigger("click");
    const input = wrapper.get(".al-knob__input");
    await input.setValue("0.2");
    await input.trigger("blur");
    expect(updates(wrapper)).toEqual([0.2]);
    expect(wrapper.emitted("commit")).toHaveLength(1);
    expect(wrapper.find(".al-knob__input").exists()).toBe(false);
    wrapper.unmount();
  });

  it("空输入按取消处理", async () => {
    const wrapper = mountKnob({ modelValue: 0.5, step: 0.1 });
    await wrapper.get(".al-knob__value").trigger("click");
    await wrapper.get(".al-knob__input").setValue("");
    await wrapper.get(".al-knob__input").trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(wrapper.find(".al-knob__input").exists()).toBe(false);
    wrapper.unmount();
  });
});

describe("Knob 状态与无障碍", () => {
  it("slider 无障碍属性齐全", () => {
    const wrapper = mountKnob();
    const dial = wrapper.get(".al-knob__dial");
    expect(dial.attributes("role")).toBe("slider");
    expect(dial.attributes("tabindex")).toBe("0");
    expect(dial.attributes("aria-label")).toBe("强度");
    expect(dial.attributes("aria-valuemin")).toBe("0");
    expect(dial.attributes("aria-valuemax")).toBe("1");
    expect(dial.attributes("aria-valuenow")).toBe("0.5");
    expect(dial.attributes("aria-valuetext")).toBe("0.5 %");
    expect(dial.attributes("aria-invalid")).toBeUndefined();
    expect(dial.attributes("aria-describedby")).toBeUndefined();
    wrapper.unmount();
  });

  it("非法时 aria-invalid 与 aria-describedby 指向错误文本", () => {
    const wrapper = mountKnob({ invalid: true, errorId: "param-error" });
    const dial = wrapper.get(".al-knob__dial");
    expect(wrapper.classes()).toContain("al-knob--invalid");
    expect(dial.attributes("aria-invalid")).toBe("true");
    expect(dial.attributes("aria-describedby")).toBe("param-error");
    wrapper.unmount();
  });

  it("禁用时不响应指针、滚轮、键盘与读数点击", async () => {
    const wrapper = mountKnob({ disabled: true });
    const dial = wrapper.get(".al-knob__dial");
    expect(wrapper.classes()).toContain("al-knob--disabled");
    expect(dial.attributes("aria-disabled")).toBe("true");
    expect(dial.attributes("tabindex")).toBe("-1");
    await dial.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    await dial.trigger("pointermove", { clientY: 60, pointerId: 1 });
    await dial.trigger("pointerup", { clientY: 60, pointerId: 1 });
    await dial.trigger("wheel", { deltaY: -100 });
    await dial.trigger("keydown", { key: "ArrowUp" });
    await dial.trigger("dblclick");
    await wrapper.get(".al-knob__value").trigger("click");
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(wrapper.emitted("commit")).toBeUndefined();
    expect(wrapper.emitted("reset")).toBeUndefined();
    expect(wrapper.find(".al-knob__input").exists()).toBe(false);
    wrapper.unmount();
  });

  it("已修改时读数下方出现来源圆点", () => {
    const wrapper = mountKnob({ modified: true, source: "user" });
    const dot = wrapper.get(".al-knob__dot");
    expect(dot.classes()).toContain("al-knob__dot--user");
    expect(dot.attributes("title")).toBe("用户修改");
    const plain = mountKnob();
    expect(plain.find(".al-knob__dot").exists()).toBe(false);
    wrapper.unmount();
    plain.unmount();
  });

  it("双击派发 reset", async () => {
    const wrapper = mountKnob();
    await wrapper.get(".al-knob__dial").trigger("dblclick");
    expect(wrapper.emitted("reset")).toHaveLength(1);
    wrapper.unmount();
  });

  it("悬停、聚焦与拖拽时显示三行提示气泡", async () => {
    const wrapper = mountKnob();
    const dial = wrapper.get(".al-knob__dial");
    expect(wrapper.find(".al-knob__tip").exists()).toBe(false);
    await wrapper.trigger("pointerenter");
    const tip = wrapper.get(".al-knob__tip");
    expect(tip.attributes("role")).toBe("tooltip");
    expect(tip.text()).toContain("强度");
    expect(tip.text()).toContain("0.5 %");
    expect(tip.text()).toContain("范围 0 – 1 %");
    await wrapper.trigger("pointerleave");
    expect(wrapper.find(".al-knob__tip").exists()).toBe(false);
    await dial.trigger("focus");
    expect(wrapper.find(".al-knob__tip").exists()).toBe(true);
    await dial.trigger("blur");
    expect(wrapper.find(".al-knob__tip").exists()).toBe(false);
    await dial.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    expect(wrapper.find(".al-knob__tip").exists()).toBe(true);
    await dial.trigger("pointerup", { clientY: 100, pointerId: 1 });
    expect(wrapper.find(".al-knob__tip").exists()).toBe(false);
    wrapper.unmount();
  });

  it("emit 顺序：update 先于 commit", async () => {
    const log: string[] = [];
    const wrapper = mount(Knob, {
      props: {
        ...BASE,
        "onUpdate:modelValue": () => log.push("update"),
        onCommit: () => log.push("commit"),
      },
    });
    const dial = wrapper.get(".al-knob__dial");
    await dial.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    await dial.trigger("pointermove", { clientY: 80, pointerId: 1 });
    await dial.trigger("pointermove", { clientY: 60, pointerId: 1 });
    await dial.trigger("pointerup", { clientY: 60, pointerId: 1 });
    expect(log).toEqual(["update", "update", "commit"]);
    await wrapper.setProps({ modelValue: 0.75 });
    await dial.trigger("keydown", { key: "ArrowUp" });
    expect(log).toEqual(["update", "update", "commit", "update", "commit"]);
    wrapper.unmount();
  });
});
