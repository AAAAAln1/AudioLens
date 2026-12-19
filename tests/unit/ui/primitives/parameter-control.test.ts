// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { PARAM_SCHEMA_MAP } from "../../../../src/core/params/schema/index";
import type { ParamDefinition } from "../../../../src/core/params/types";
import ParameterControl from "../../../../src/ui/components/ParameterControl.vue";
import { t } from "../../../../src/ui/i18n/zh-CN";

/**
 * 读取必需定义。
 *
 * @param key 参数键
 * @returns 定义
 */
function definitionOf(key: string): ParamDefinition {
  const definition = PARAM_SCHEMA_MAP[key];
  if (!definition) {
    throw new Error(`缺少定义：${key}`);
  }
  return definition;
}

/**
 * 挂载控件。
 *
 * @param key 参数键
 * @param value 当前值
 * @param overrides 覆盖属性
 * @returns 包装器
 */
function mountControl(key: string, value: unknown, overrides: Record<string, unknown> = {}) {
  return mount(ParameterControl, {
    props: { definition: definitionOf(key), value, source: "default", ...overrides },
  });
}

/** 文本参数定义（Schema 中没有 string 参数）。 */
const TEXT_DEFINITION: ParamDefinition = {
  key: "test.string",
  module: "global",
  label: "测试文本",
  type: "string",
  default: "",
  unit: "—",
  tier: 3,
  hint: "仅测试",
  impact: "无",
};

describe("ParameterControl 容器", () => {
  it("根元素带 data-param-key，显示标签与单位", () => {
    const wrapper = mountControl("loudness.targetLufs", -16, { label: "响度目标" });
    expect(wrapper.attributes("data-param-key")).toBe("loudness.targetLufs");
    expect(wrapper.text()).toContain("响度目标");
    expect(wrapper.text()).toContain("LUFS");
    expect(wrapper.text()).toContain(t("parameter.range"));
    const title = wrapper.attributes("title") ?? "";
    const lines = title.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("响度目标");
    expect(lines[1]).toBe("-16 LUFS");
    expect(lines[2]).toBe(definitionOf("loudness.targetLufs").hint);
    expect(lines[3]).toBe(t("primitives.impact").replace("{impact}", definitionOf("loudness.targetLufs").impact));
    wrapper.unmount();
  });

  it("数值控件显示理由行", () => {
    const wrapper = mountControl("loudness.targetLufs", -16, { reason: "按目标响度推导", source: "derived" });
    expect(wrapper.text()).toContain(`${t("parameter.reason")}：按目标响度推导`);
    wrapper.unmount();
  });
});

describe("ParameterControl 控件选择", () => {
  it("loudness.targetLufs 渲染旋钮", () => {
    const wrapper = mountControl("loudness.targetLufs", -16);
    expect(wrapper.find(".al-knob").exists()).toBe(true);
    expect(wrapper.find(".al-knob__dial").attributes("role")).toBe("slider");
    wrapper.unmount();
  });

  it("saturation.mix 渲染推子", () => {
    const wrapper = mountControl("saturation.mix", 0.2);
    expect(wrapper.find(".al-fader").exists()).toBe(true);
    expect(wrapper.find(".al-fader__slider").attributes("aria-orientation")).toBe("vertical");
    wrapper.unmount();
  });

  it("eq.iterations 渲染步进器", () => {
    const wrapper = mountControl("eq.iterations", 2);
    expect(wrapper.find(".al-stepper").exists()).toBe(true);
    expect(wrapper.find(".al-stepper__unit").text()).toBe("轮");
    wrapper.unmount();
  });

  it("dynamics.enabled 渲染开关", () => {
    const wrapper = mountControl("dynamics.enabled", true);
    const toggle = wrapper.get('button[role="switch"]');
    expect(toggle.attributes("aria-checked")).toBe("true");
    wrapper.unmount();
  });

  it("output.bitDepth 渲染分段控件", () => {
    const wrapper = mountControl("output.bitDepth", "24");
    expect(wrapper.get('[role="radiogroup"]').attributes("aria-label")).toBe(definitionOf("output.bitDepth").label);
    expect(wrapper.findAll('[role="radio"]')).toHaveLength(3);
    wrapper.unmount();
  });

  it("eq.target 渲染 17 段编辑器", () => {
    const wrapper = mountControl("eq.target", definitionOf("eq.target").default);
    expect(wrapper.find(".al-band").exists()).toBe(true);
    const cells = wrapper.findAll("[data-band-index]");
    expect(cells).toHaveLength(17);
    expect(cells.every((cell) => cell.attributes("tabindex") === "0")).toBe(true);
    wrapper.unmount();
  });

  it("dynamics.crossoverHz 只开放前 3 段", () => {
    const wrapper = mountControl("dynamics.crossoverHz", definitionOf("dynamics.crossoverHz").default);
    const cells = wrapper.findAll("[data-band-index]");
    expect(cells).toHaveLength(17);
    expect(cells[2]?.attributes("tabindex")).toBe("0");
    expect(cells[3]?.attributes("tabindex")).toBe("-1");
    expect(cells[3]?.attributes("aria-disabled")).toBe("true");
    wrapper.unmount();
  });
});

describe("ParameterControl 数值交互", () => {
  it("旋钮拖拽后 emit number", async () => {
    const wrapper = mountControl("loudness.targetLufs", -16);
    const dial = wrapper.get(".al-knob__dial");
    await dial.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    await dial.trigger("pointermove", { clientY: 60, pointerId: 1 });
    expect(wrapper.emitted("update")).toBeUndefined();
    await dial.trigger("pointerup", { clientY: 60, pointerId: 1 });
    expect(wrapper.emitted("update")).toHaveLength(1);
    const emitted = wrapper.emitted("update")?.[0];
    expect(typeof emitted?.[0]).toBe("number");
    wrapper.unmount();
  });

  it("旋钮键盘后 emit number", async () => {
    const wrapper = mountControl("loudness.targetLufs", -16);
    await wrapper.get(".al-knob__dial").trigger("keydown", { key: "ArrowUp" });
    expect(wrapper.emitted("update")?.[0]).toEqual([-15.5]);
    wrapper.unmount();
  });

  it("推子拖拽后 emit number", async () => {
    const wrapper = mountControl("saturation.mix", 0.2);
    const slider = wrapper.get(".al-fader__slider");
    await slider.trigger("pointerdown", { clientY: 100, pointerId: 1, button: 0 });
    await slider.trigger("pointermove", { clientY: 60, pointerId: 1 });
    expect(wrapper.emitted("update")).toBeUndefined();
    await slider.trigger("pointerup", { clientY: 60, pointerId: 1 });
    expect(wrapper.emitted("update")).toHaveLength(1);
    const emitted = wrapper.emitted("update")?.[0];
    expect(typeof emitted?.[0]).toBe("number");
    wrapper.unmount();
  });

  it("步进器键盘后 emit number", async () => {
    const wrapper = mountControl("eq.iterations", 2);
    await wrapper.get(".al-stepper__input").trigger("keydown", { key: "ArrowUp" });
    expect(wrapper.emitted("update")?.[0]).toEqual([3]);
    wrapper.unmount();
  });

  it("禁用时数值控件不 emit", async () => {
    const wrapper = mountControl("loudness.targetLufs", -16, { disabled: true });
    await wrapper.get(".al-knob__dial").trigger("keydown", { key: "ArrowUp" });
    expect(wrapper.emitted("update")).toBeUndefined();
    wrapper.unmount();
  });
});

describe("ParameterControl 布尔与枚举", () => {
  it("开关 emit boolean", async () => {
    const wrapper = mountControl("dynamics.enabled", true);
    await wrapper.get('button[role="switch"]').trigger("click");
    expect(wrapper.emitted("update")?.[0]).toEqual([false]);
    wrapper.unmount();
  });

  it("禁用时开关不 emit", async () => {
    const wrapper = mountControl("dynamics.enabled", true, { disabled: true });
    await wrapper.get('button[role="switch"]').trigger("click");
    expect(wrapper.emitted("update")).toBeUndefined();
    wrapper.unmount();
  });

  it("分段控件 emit string", async () => {
    const wrapper = mountControl("output.bitDepth", "24");
    const target = wrapper.findAll('[role="radio"]').find((option) => option.text() === "16");
    expect(target).toBeDefined();
    await target?.trigger("click");
    expect(wrapper.emitted("update")?.[0]).toEqual(["16"]);
    wrapper.unmount();
  });
});

describe("ParameterControl 17 段与文本", () => {
  it("17 段键盘调整 emit 长度为 17 的数组", async () => {
    const wrapper = mountControl("eq.target", definitionOf("eq.target").default);
    const cell = wrapper.findAll("[data-band-index]")[0];
    expect(cell).toBeDefined();
    await cell?.trigger("keydown", { key: "ArrowUp" });
    const emitted = wrapper.emitted("update")?.[0]?.[0];
    expect(Array.isArray(emitted)).toBe(true);
    expect((emitted as number[]).length).toBe(17);
    wrapper.unmount();
  });

  it("文本控件 change 时 emit，禁用时不 emit", async () => {
    const disabled = mount(ParameterControl, {
      props: { definition: TEXT_DEFINITION, value: "旧值", source: "default", disabled: true },
    });
    const disabledInput = disabled.get('input[type="text"]');
    expect((disabledInput.element as HTMLInputElement).value).toBe("旧值");
    expect(disabledInput.attributes("disabled")).toBeDefined();
    await disabledInput.setValue("新值");
    await disabledInput.trigger("change");
    expect(disabled.emitted("update")).toBeUndefined();
    disabled.unmount();

    const enabled = mount(ParameterControl, {
      props: { definition: TEXT_DEFINITION, value: "旧值", source: "default" },
    });
    const input = enabled.get('input[type="text"]');
    await input.setValue("新值");
    await input.trigger("change");
    expect(enabled.emitted("update")?.[0]).toEqual(["新值"]);
    enabled.unmount();
  });
});

describe("ParameterControl 复位、非法态与来源点", () => {
  it("复位按钮 emit reset 且 aria-label 含标签", async () => {
    const wrapper = mountControl("loudness.targetLufs", -16, { label: "响度目标" });
    const reset = wrapper.get(".parameter-control__footer .al-button");
    expect(reset.text()).toBe(t("parameter.reset"));
    expect(reset.attributes("aria-label")).toBe(t("primitives.resetWithLabel").replace("{label}", "响度目标"));
    await reset.trigger("click");
    expect(wrapper.emitted("reset")).toHaveLength(1);
    wrapper.unmount();
  });

  it("禁用时复位按钮被禁用且不 emit", async () => {
    const wrapper = mountControl("loudness.targetLufs", -16, { disabled: true });
    const reset = wrapper.get(".parameter-control__footer .al-button");
    expect(reset.attributes("disabled")).toBeDefined();
    await reset.trigger("click");
    expect(wrapper.emitted("reset")).toBeUndefined();
    wrapper.unmount();
  });

  it("非法态给控件挂 aria-invalid 与 aria-describedby", () => {
    const wrapper = mountControl("loudness.targetLufs", -16, { invalid: true, errorId: "param-error" });
    const dial = wrapper.get(".al-knob__dial");
    expect(dial.attributes("aria-invalid")).toBe("true");
    expect(dial.attributes("aria-describedby")).toBe("param-error");
    wrapper.unmount();
  });

  it("文本控件非法态挂 aria-invalid 与 aria-describedby", () => {
    const wrapper = mount(ParameterControl, {
      props: {
        definition: TEXT_DEFINITION,
        value: "旧值",
        source: "default",
        invalid: true,
        errorId: "param-error",
      },
    });
    const input = wrapper.get('input[type="text"]');
    expect(input.attributes("aria-invalid")).toBe("true");
    expect(input.attributes("aria-describedby")).toBe("param-error");
    wrapper.unmount();
  });

  it("来源点随 source 变化且 title 含「来源」", async () => {
    const wrapper = mountControl("loudness.targetLufs", -16, { reason: "默认导出", source: "default" });
    const dot = wrapper.get(".al-provenance-dot");
    expect(dot.classes()).toContain("al-provenance-dot--default");
    expect(dot.attributes("title")).toContain("来源");
    await wrapper.setProps({ source: "user" });
    const next = wrapper.get(".al-provenance-dot");
    expect(next.classes()).toContain("al-provenance-dot--user");
    expect(next.attributes("title")).toContain("来源");
    wrapper.unmount();
  });
});
