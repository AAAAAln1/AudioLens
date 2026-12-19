// @vitest-environment jsdom
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import ModelParameter from "../../../src/ui/components/agent/ModelParameter.vue";
import { t } from "../../../src/ui/i18n/zh-CN";

enableAutoUnmount(afterEach);

function renderParameter(field: "temperature" | "maxTokens", value?: number) {
  const wrapper = mount(ModelParameter, { props: { field, value } });
  const input = wrapper.get<HTMLInputElement>('input[type="number"]');
  const slider = wrapper.get<HTMLInputElement>('input[type="range"]');
  return { wrapper, input, slider };
}

describe("ModelParameter", () => {
  it("温度零值占第一格，清空后回到默认格", async () => {
    const { wrapper, input, slider } = renderParameter("temperature", 0);
    expect(input.element.value).toBe("0");
    expect(slider.element.value).toBe("1");
    expect(slider.attributes("aria-valuetext")).toBe("0");
    expect(wrapper.classes()).toContain("model-parameter--set");

    await input.setValue("");
    expect(wrapper.emitted("change")).toStrictEqual([[undefined]]);
    await wrapper.setProps({ value: undefined });
    expect(slider.element.value).toBe("0");
    expect(slider.attributes("aria-valuetext")).toBe(t("models.default"));
    expect(wrapper.classes()).not.toContain("model-parameter--set");
  });

  it("数字框提交数值类型的零和小数，回填后同步推子", async () => {
    const { wrapper, input, slider } = renderParameter("temperature");
    await input.setValue("0");
    await input.setValue("0.37");
    expect(wrapper.emitted("change")).toStrictEqual([[0], [0.37]]);
    await wrapper.setProps({ value: 0.37 });
    expect(slider.element.value).toBe("38");
  });

  it("温度推子按百分之一递增，第零格恢复默认", async () => {
    const { wrapper, slider } = renderParameter("temperature");
    expect(slider.element.max).toBe("201");
    for (const position of [1, 2, 76, 201, 0]) await slider.setValue(String(position));
    expect(wrapper.emitted("change")).toStrictEqual([[0], [0.01], [0.75], [2], [undefined]]);
  });

  it("Token 推子包含上下限和常用档位", async () => {
    const { wrapper, slider } = renderParameter("maxTokens");
    const tokens = [1, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072];
    expect(slider.element.max).toBe(String(tokens.length));
    for (const index of tokens.keys()) await slider.setValue(String(index + 1));
    expect(wrapper.emitted("change")).toStrictEqual(tokens.map((value) => [value]));
  });

  it("Token 数字框保留非档位整数，推子指向下一档", async () => {
    const { wrapper, input, slider } = renderParameter("maxTokens");
    await input.setValue("513");
    expect(wrapper.emitted("change")).toStrictEqual([[513]]);
    await wrapper.setProps({ value: 513 });
    expect(input.element.value).toBe("513");
    expect(slider.element.value).toBe("4");
    expect(slider.attributes("aria-valuetext")).toBe("513");
  });

  it("Token 数字框允许上下限，越界或非整数触发 invalid", async () => {
    const { wrapper, input } = renderParameter("maxTokens");
    for (const value of [1, 131072]) {
      await input.setValue(String(value));
      expect(input.element.checkValidity()).toBe(true);
    }
    expect(wrapper.emitted("invalid")).toBeUndefined();
    for (const value of [0, 131073, 1.5]) {
      await input.setValue(String(value));
      expect(input.element.checkValidity()).toBe(false);
    }
    expect(wrapper.emitted("invalid")).toHaveLength(3);
  });

  it("双击推子恢复默认，回填后清空数字框", async () => {
    const { wrapper, input, slider } = renderParameter("maxTokens", 4096);
    await slider.trigger("dblclick");
    expect(wrapper.emitted("change")).toStrictEqual([[undefined]]);
    await wrapper.setProps({ value: undefined });
    expect(input.element.value).toBe("");
    expect(slider.element.value).toBe("0");
  });
});
