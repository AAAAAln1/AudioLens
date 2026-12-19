// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import ValueStepper from "../../../../src/ui/primitives/ValueStepper.vue";

interface StepperProps {
  modelValue: number;
  min: number;
  max: number;
  step?: number;
  defaultValue: number;
  unit: string;
  label: string;
  disabled?: boolean;
  invalid?: boolean;
  modified?: boolean;
  source?: "default" | "derived" | "model" | "user";
  errorId?: string;
}

const BASE: StepperProps = {
  modelValue: 5,
  min: 0,
  max: 10,
  step: 1,
  defaultValue: 5,
  unit: "dB",
  label: "轮数",
};

/**
 * 挂载步进器。
 *
 * @param overrides 覆盖的 props
 * @returns wrapper
 */
function mountStepper(overrides: Partial<StepperProps> = {}) {
  return mount(ValueStepper, { props: { ...BASE, ...overrides } });
}

/**
 * 把最近一次 update:modelValue 回写为 props，模拟 v-model。
 *
 * @param wrapper 组件 wrapper
 */
async function syncModel(wrapper: ReturnType<typeof mountStepper>): Promise<void> {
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
function updates(wrapper: ReturnType<typeof mountStepper>): unknown[] {
  return (wrapper.emitted("update:modelValue") ?? []).map((entry) => entry[0]);
}

describe("ValueStepper 结构", () => {
  it("按钮、输入框与单位按设计稿渲染", () => {
    const wrapper = mountStepper();
    const decrease = wrapper.get(".al-stepper__button--decrease");
    const increase = wrapper.get(".al-stepper__button--increase");
    expect(decrease.attributes("aria-label")).toBe("减小 轮数");
    expect(increase.attributes("aria-label")).toBe("增大 轮数");
    expect(decrease.attributes("type")).toBe("button");
    const input = wrapper.get(".al-stepper__input");
    expect(input.attributes("type")).toBe("number");
    expect((input.element as HTMLInputElement).value).toBe("5");
    expect(input.attributes("aria-label")).toBe("输入 轮数 的数值");
    expect(wrapper.get(".al-stepper__unit").text()).toBe("dB");
    wrapper.unmount();
  });

  it("输入框宽度按字符数在 48–96px 之间", async () => {
    const wrapper = mountStepper({ modelValue: 5 });
    expect(wrapper.get(".al-stepper__input").attributes("style")).toContain("width: 48px");
    await wrapper.setProps({ modelValue: 123456 });
    expect(wrapper.get(".al-stepper__input").attributes("style")).toContain("width: 54px");
    await wrapper.setProps({ modelValue: 1234567890123 });
    expect(wrapper.get(".al-stepper__input").attributes("style")).toContain("width: 96px");
    wrapper.unmount();
  });

  it("到达 min / max 时对应按钮禁用", async () => {
    const wrapper = mountStepper({ modelValue: 0 });
    expect(wrapper.get(".al-stepper__button--decrease").attributes("disabled")).toBeDefined();
    expect(wrapper.get(".al-stepper__button--increase").attributes("disabled")).toBeUndefined();
    await wrapper.setProps({ modelValue: 10 });
    expect(wrapper.get(".al-stepper__button--decrease").attributes("disabled")).toBeUndefined();
    expect(wrapper.get(".al-stepper__button--increase").attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });
});

describe("ValueStepper 步进", () => {
  it("− / + 每次 1 step 并提交", async () => {
    const wrapper = mountStepper();
    const decrease = wrapper.get(".al-stepper__button--decrease");
    const increase = wrapper.get(".al-stepper__button--increase");
    await decrease.trigger("click");
    expect(updates(wrapper)).toEqual([4]);
    await syncModel(wrapper);
    await increase.trigger("click");
    expect(updates(wrapper)).toEqual([4, 5]);
    expect(wrapper.emitted("commit")).toHaveLength(2);
    wrapper.unmount();
  });

  it("缺省步长为 (max - min) / 100", async () => {
    const wrapper = mountStepper({ modelValue: 0.5, min: 0, max: 1, step: undefined });
    await wrapper.get(".al-stepper__button--increase").trigger("click");
    expect(updates(wrapper)).toEqual([0.51]);
    wrapper.unmount();
  });

  it("按住 400ms 后每 100ms 连续 1 step，抬起统一提交", async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mountStepper();
      const increase = wrapper.get(".al-stepper__button--increase");
      await increase.trigger("pointerdown", { pointerId: 1, button: 0 });
      expect(updates(wrapper)).toEqual([6]);
      await syncModel(wrapper);
      vi.advanceTimersByTime(399);
      await syncModel(wrapper);
      expect(updates(wrapper)).toEqual([6]);
      vi.advanceTimersByTime(1);
      await syncModel(wrapper);
      vi.advanceTimersByTime(100);
      await syncModel(wrapper);
      vi.advanceTimersByTime(100);
      await syncModel(wrapper);
      vi.advanceTimersByTime(100);
      await syncModel(wrapper);
      expect(updates(wrapper)).toEqual([6, 7, 8, 9]);
      expect(wrapper.emitted("commit")).toBeUndefined();
      await increase.trigger("pointerup", { pointerId: 1 });
      expect(wrapper.emitted("commit")).toHaveLength(1);
      vi.advanceTimersByTime(1000);
      expect(updates(wrapper)).toEqual([6, 7, 8, 9]);
      wrapper.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("边界处按钮不步进", async () => {
    const wrapper = mountStepper({ modelValue: 10 });
    await wrapper.get(".al-stepper__button--increase").trigger("click");
    await wrapper.get(".al-stepper__button--increase").trigger("pointerdown", { pointerId: 1, button: 0 });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(wrapper.emitted("commit")).toBeUndefined();
    wrapper.unmount();
  });
});

describe("ValueStepper 输入框", () => {
  it("ArrowUp / ArrowDown ±1 step，Shift+Arrow ±10 step", async () => {
    const wrapper = mountStepper();
    const input = wrapper.get(".al-stepper__input");
    await input.trigger("keydown", { key: "ArrowUp" });
    expect(updates(wrapper)).toEqual([6]);
    await syncModel(wrapper);
    await input.trigger("keydown", { key: "ArrowDown" });
    expect(updates(wrapper)).toEqual([6, 5]);
    await syncModel(wrapper);
    await input.trigger("keydown", { key: "ArrowUp", shiftKey: true });
    expect(updates(wrapper)).toEqual([6, 5, 10]);
    expect(wrapper.emitted("commit")).toHaveLength(3);
    wrapper.unmount();
  });

  it("Enter 提交并量化 clamp，Esc 取消，失焦提交", async () => {
    const wrapper = mountStepper();
    const input = wrapper.get(".al-stepper__input");
    await input.setValue("3.7");
    await input.trigger("keydown", { key: "Enter" });
    expect(updates(wrapper)).toEqual([4]);
    await syncModel(wrapper);
    await input.setValue("99");
    await input.trigger("keydown", { key: "Enter" });
    expect(updates(wrapper)).toEqual([4, 10]);
    await syncModel(wrapper);
    await input.setValue("1");
    await input.trigger("keydown", { key: "Escape" });
    expect(updates(wrapper)).toEqual([4, 10]);
    expect((input.element as HTMLInputElement).value).toBe("10");
    await input.setValue("7");
    await input.trigger("blur");
    expect(updates(wrapper)).toEqual([4, 10, 7]);
    expect(wrapper.emitted("commit")).toHaveLength(3);
    wrapper.unmount();
  });

  it("非法输入回退到当前值且不派发", async () => {
    const wrapper = mountStepper();
    const input = wrapper.get(".al-stepper__input");
    await input.setValue("");
    await input.trigger("blur");
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect((input.element as HTMLInputElement).value).toBe("5");
    wrapper.unmount();
  });

  it("外部值变化同步到输入框", async () => {
    const wrapper = mountStepper();
    await wrapper.setProps({ modelValue: 8 });
    expect((wrapper.get(".al-stepper__input").element as HTMLInputElement).value).toBe("8");
    wrapper.unmount();
  });
});

describe("ValueStepper 状态与无障碍", () => {
  it("禁用时不响应按钮与键盘", async () => {
    const wrapper = mountStepper({ disabled: true });
    expect(wrapper.classes()).toContain("al-stepper--disabled");
    expect(wrapper.get(".al-stepper__input").attributes("disabled")).toBeDefined();
    expect(wrapper.get(".al-stepper__button--increase").attributes("disabled")).toBeDefined();
    await wrapper.get(".al-stepper__button--increase").trigger("click");
    await wrapper.get(".al-stepper__button--increase").trigger("pointerdown", { pointerId: 1, button: 0 });
    await wrapper.get(".al-stepper__input").trigger("keydown", { key: "ArrowUp" });
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(wrapper.emitted("commit")).toBeUndefined();
    wrapper.unmount();
  });

  it("非法时输入框带 aria-invalid 与 aria-describedby", () => {
    const wrapper = mountStepper({ invalid: true, errorId: "param-error" });
    const input = wrapper.get(".al-stepper__input");
    expect(wrapper.classes()).toContain("al-stepper--invalid");
    expect(input.attributes("aria-invalid")).toBe("true");
    expect(input.attributes("aria-describedby")).toBe("param-error");
    const plain = mountStepper();
    expect(plain.get(".al-stepper__input").attributes("aria-invalid")).toBeUndefined();
    wrapper.unmount();
    plain.unmount();
  });

  it("已修改时根节点带来源类", () => {
    const wrapper = mountStepper({ modified: true, source: "derived" });
    expect(wrapper.classes()).toContain("al-stepper--modified");
    expect(wrapper.classes()).toContain("al-stepper--source-derived");
    const plain = mountStepper();
    expect(plain.classes()).not.toContain("al-stepper--modified");
    wrapper.unmount();
    plain.unmount();
  });

  it("emit 顺序：update 先于 commit", async () => {
    const log: string[] = [];
    const wrapper = mount(ValueStepper, {
      props: {
        ...BASE,
        "onUpdate:modelValue": () => log.push("update"),
        onCommit: () => log.push("commit"),
      },
    });
    await wrapper.get(".al-stepper__button--increase").trigger("click");
    expect(log).toEqual(["update", "commit"]);
    wrapper.unmount();
  });
});
