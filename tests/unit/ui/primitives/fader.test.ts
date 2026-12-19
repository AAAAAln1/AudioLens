// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import Fader from "../../../../src/ui/primitives/Fader.vue";

interface FaderProps {
  modelValue: number;
  min: number;
  max: number;
  step?: number;
  defaultValue: number;
  unit: string;
  label: string;
  orientation?: "vertical" | "horizontal";
  displayValue?: string;
  disabled?: boolean;
  invalid?: boolean;
  modified?: boolean;
  source?: "default" | "derived" | "model" | "user";
  errorId?: string;
}

const BASE: FaderProps = { modelValue: 0.5, min: 0, max: 1, defaultValue: 0.5, unit: "%", label: "混合" };

/**
 * 挂载推子，并给滑杆装上 jsdom 缺失的指针捕获方法。
 *
 * @param overrides 覆盖的 props
 * @returns wrapper
 */
function mountFader(overrides: Partial<FaderProps> = {}) {
  const wrapper = mount(Fader, { props: { ...BASE, ...overrides } });
  const slider = wrapper.get(".al-fader__slider").element;
  Object.defineProperty(slider, "setPointerCapture", { value: vi.fn() });
  Object.defineProperty(slider, "hasPointerCapture", { value: vi.fn(() => true) });
  Object.defineProperty(slider, "releasePointerCapture", { value: vi.fn() });
  return wrapper;
}

/**
 * 把最近一次 update:modelValue 回写为 props，模拟 v-model。
 *
 * @param wrapper 组件 wrapper
 */
async function syncModel(wrapper: ReturnType<typeof mountFader>): Promise<void> {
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
function updates(wrapper: ReturnType<typeof mountFader>): unknown[] {
  return (wrapper.emitted("update:modelValue") ?? []).map((entry) => entry[0]);
}

describe("Fader 结构与几何", () => {
  it("竖推子：轨道、帽、5 条刻度与读数", () => {
    const wrapper = mountFader();
    const slider = wrapper.get(".al-fader__slider");
    expect(wrapper.classes()).toContain("al-fader--vertical");
    expect(slider.attributes("aria-orientation")).toBe("vertical");
    expect(slider.attributes("style")).toContain("--al-fader-ratio: 0.5");
    expect(wrapper.find(".al-fader__track").exists()).toBe(true);
    expect(wrapper.find(".al-fader__cap").exists()).toBe(true);
    expect(wrapper.findAll(".al-fader__tick")).toHaveLength(5);
    expect(wrapper.find(".al-fader__end").exists()).toBe(false);
    expect(wrapper.get(".al-fader__readout").text()).toBe("0.5");
    expect(wrapper.get(".al-fader__unit").text()).toBe("%");
    wrapper.unmount();
  });

  it("帽位置随值变化", async () => {
    const wrapper = mountFader({ modelValue: 0.25 });
    expect(wrapper.get(".al-fader__slider").attributes("style")).toContain("--al-fader-ratio: 0.25");
    await wrapper.setProps({ modelValue: 1 });
    expect(wrapper.get(".al-fader__slider").attributes("style")).toContain("--al-fader-ratio: 1");
    wrapper.unmount();
  });

  it("横推子：仅两端标签，无刻度", () => {
    const wrapper = mountFader({ orientation: "horizontal" });
    expect(wrapper.classes()).toContain("al-fader--horizontal");
    expect(wrapper.get(".al-fader__slider").attributes("aria-orientation")).toBe("horizontal");
    expect(wrapper.findAll(".al-fader__tick")).toHaveLength(0);
    expect(wrapper.get(".al-fader__end--min").text()).toBe("−∞");
    expect(wrapper.get(".al-fader__end--max").text()).toBe("0 dB");
    wrapper.unmount();
  });

  it("双极性时中点刻度标为 0 位", () => {
    const bipolar = mountFader({ min: -1, max: 1, modelValue: 0, defaultValue: 0 });
    const ticks = bipolar.findAll(".al-fader__tick");
    expect(ticks[2]?.classes()).toContain("al-fader__tick--zero");
    expect(ticks[0]?.classes()).not.toContain("al-fader__tick--zero");
    const plain = mountFader();
    expect(plain.findAll(".al-fader__tick")[2]?.classes()).not.toContain("al-fader__tick--zero");
    bipolar.unmount();
    plain.unmount();
  });

  it("displayValue 优先于数值读数，且不再追加单位", () => {
    const wrapper = mountFader({ orientation: "horizontal", displayValue: "−12.0 dB" });
    expect(wrapper.get(".al-fader__readout").text()).toBe("−12.0 dB");
    expect(wrapper.find(".al-fader__unit").exists()).toBe(false);
    expect(wrapper.get(".al-fader__slider").attributes("aria-valuetext")).toBe("−12.0 dB");
    wrapper.unmount();
  });
});

describe("Fader 拖拽", () => {
  it("竖向拖动向上增大，抬起 commit", async () => {
    const wrapper = mountFader({ modelValue: 0.5 });
    const slider = wrapper.get(".al-fader__slider");
    await slider.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    expect(wrapper.classes()).toContain("al-fader--dragging");
    await slider.trigger("pointermove", { clientY: 76, pointerId: 1 });
    expect(updates(wrapper)).toEqual([0.75]);
    expect(wrapper.emitted("commit")).toBeUndefined();
    await slider.trigger("pointerup", { clientY: 76, pointerId: 1 });
    expect(wrapper.emitted("commit")).toHaveLength(1);
    wrapper.unmount();
  });

  it("竖向向下拖动减小，Shift 精细化", async () => {
    const wrapper = mountFader({ modelValue: 0.5 });
    const slider = wrapper.get(".al-fader__slider");
    await slider.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    await slider.trigger("pointermove", { clientY: 124, pointerId: 1 });
    expect(updates(wrapper)).toEqual([0.25]);
    await slider.trigger("pointerup", { clientY: 124, pointerId: 1 });
    await syncModel(wrapper);
    await slider.trigger("pointerdown", { clientY: 100, pointerId: 2, button: 0 });
    await slider.trigger("pointermove", { clientY: 76, pointerId: 2, shiftKey: true });
    expect(updates(wrapper)).toEqual([0.25, 0.3]);
    wrapper.unmount();
  });

  it("横向拖动向右增大", async () => {
    const wrapper = mountFader({ modelValue: 0.5, orientation: "horizontal" });
    const slider = wrapper.get(".al-fader__slider");
    await slider.trigger("pointerdown", { clientX: 100, pointerId: 1, button: 0 });
    await slider.trigger("pointermove", { clientX: 124, pointerId: 1 });
    expect(updates(wrapper)).toEqual([0.7]);
    await slider.trigger("pointermove", { clientX: 64, pointerId: 1 });
    expect(updates(wrapper)).toEqual([0.7, 0.2]);
    await slider.trigger("pointerup", { clientX: 64, pointerId: 1 });
    expect(wrapper.emitted("commit")).toHaveLength(1);
    wrapper.unmount();
  });

  it("非主键按下不进入拖拽", async () => {
    const wrapper = mountFader({ modelValue: 0.5 });
    const slider = wrapper.get(".al-fader__slider");
    await slider.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 2 });
    await slider.trigger("pointermove", { clientY: 76, pointerId: 1 });
    await slider.trigger("pointerup", { clientY: 76, pointerId: 1 });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(wrapper.emitted("commit")).toBeUndefined();
    wrapper.unmount();
  });
});

describe("Fader 键盘与复位", () => {
  it("方向键 ±1 step、PageUp/PageDown ±10 step、Home/End 到边界", async () => {
    const wrapper = mountFader({ modelValue: 0.5, step: 0.1 });
    const slider = wrapper.get(".al-fader__slider");
    for (const key of ["ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft", "PageUp", "PageDown", "End", "Home"]) {
      await slider.trigger("keydown", { key });
      await syncModel(wrapper);
    }
    expect(updates(wrapper)).toEqual([0.6, 0.7, 0.6, 0.5, 1, 0, 1, 0]);
    expect(wrapper.emitted("commit")).toHaveLength(8);
    wrapper.unmount();
  });

  it("双击与 Backspace / Delete 派发 reset", async () => {
    const wrapper = mountFader();
    const slider = wrapper.get(".al-fader__slider");
    await slider.trigger("dblclick");
    await slider.trigger("keydown", { key: "Backspace" });
    await slider.trigger("keydown", { key: "Delete" });
    expect(wrapper.emitted("reset")).toHaveLength(3);
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    wrapper.unmount();
  });

  it("Enter 进入数值编辑，提交时量化并 clamp，Esc 取消", async () => {
    const wrapper = mountFader({ modelValue: 0.5, step: 0.1 });
    const slider = wrapper.get(".al-fader__slider");
    await slider.trigger("keydown", { key: "Enter" });
    const input = wrapper.get(".al-fader__input");
    expect((input.element as HTMLInputElement).value).toBe("0.5");
    await input.setValue("0.84");
    await input.trigger("keydown", { key: "Enter" });
    expect(updates(wrapper)).toEqual([0.8]);
    expect(wrapper.emitted("commit")).toHaveLength(1);
    expect(wrapper.find(".al-fader__input").exists()).toBe(false);
    await syncModel(wrapper);
    await wrapper.get(".al-fader__value").trigger("click");
    await wrapper.get(".al-fader__input").setValue("0.9");
    await wrapper.get(".al-fader__input").trigger("keydown", { key: "Escape" });
    expect(updates(wrapper)).toEqual([0.8]);
    expect(wrapper.find(".al-fader__input").exists()).toBe(false);
    await wrapper.get(".al-fader__value").trigger("click");
    await wrapper.get(".al-fader__input").setValue("7");
    await wrapper.get(".al-fader__input").trigger("blur");
    expect(updates(wrapper)).toEqual([0.8, 1]);
    wrapper.unmount();
  });
});

describe("Fader 状态与无障碍", () => {
  it("slider 无障碍属性齐全", () => {
    const wrapper = mountFader();
    const slider = wrapper.get(".al-fader__slider");
    expect(slider.attributes("role")).toBe("slider");
    expect(slider.attributes("tabindex")).toBe("0");
    expect(slider.attributes("aria-label")).toBe("混合");
    expect(slider.attributes("aria-valuemin")).toBe("0");
    expect(slider.attributes("aria-valuemax")).toBe("1");
    expect(slider.attributes("aria-valuenow")).toBe("0.5");
    expect(slider.attributes("aria-valuetext")).toBe("0.5 %");
    expect(slider.attributes("aria-invalid")).toBeUndefined();
    wrapper.unmount();
  });

  it("非法时 aria-invalid 与 aria-describedby 指向错误文本", () => {
    const wrapper = mountFader({ invalid: true, errorId: "param-error" });
    const slider = wrapper.get(".al-fader__slider");
    expect(wrapper.classes()).toContain("al-fader--invalid");
    expect(slider.attributes("aria-invalid")).toBe("true");
    expect(slider.attributes("aria-describedby")).toBe("param-error");
    wrapper.unmount();
  });

  it("禁用时不响应指针、键盘与双击", async () => {
    const wrapper = mountFader({ disabled: true });
    const slider = wrapper.get(".al-fader__slider");
    expect(wrapper.classes()).toContain("al-fader--disabled");
    expect(slider.attributes("aria-disabled")).toBe("true");
    expect(slider.attributes("tabindex")).toBe("-1");
    await slider.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    await slider.trigger("pointermove", { clientY: 76, pointerId: 1 });
    await slider.trigger("pointerup", { clientY: 76, pointerId: 1 });
    await slider.trigger("keydown", { key: "ArrowUp" });
    await slider.trigger("dblclick");
    await wrapper.get(".al-fader__value").trigger("click");
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(wrapper.emitted("commit")).toBeUndefined();
    expect(wrapper.emitted("reset")).toBeUndefined();
    expect(wrapper.find(".al-fader__input").exists()).toBe(false);
    wrapper.unmount();
  });

  it("已修改时读数下方出现来源圆点", () => {
    const wrapper = mountFader({ modified: true, source: "model" });
    const dot = wrapper.get(".al-fader__dot");
    expect(dot.classes()).toContain("al-fader__dot--model");
    expect(dot.attributes("title")).toBe("模型参数");
    const plain = mountFader();
    expect(plain.find(".al-fader__dot").exists()).toBe(false);
    wrapper.unmount();
    plain.unmount();
  });

  it("emit 顺序：update 先于 commit", async () => {
    const log: string[] = [];
    const wrapper = mount(Fader, {
      props: {
        ...BASE,
        "onUpdate:modelValue": () => log.push("update"),
        onCommit: () => log.push("commit"),
      },
    });
    const slider = wrapper.get(".al-fader__slider");
    await slider.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    await slider.trigger("pointermove", { clientY: 88, pointerId: 1 });
    await slider.trigger("pointermove", { clientY: 76, pointerId: 1 });
    await slider.trigger("pointerup", { clientY: 76, pointerId: 1 });
    expect(log).toEqual(["update", "update", "commit"]);
    wrapper.unmount();
  });
});
