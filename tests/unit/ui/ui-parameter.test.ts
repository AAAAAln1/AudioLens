// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { createDefaultState } from "../../../src/core/params/defaults";
import { isParamAvailable } from "../../../src/core/params/consumers";
import { PARAM_KEYS, PARAM_SCHEMA_MAP } from "../../../src/core/params/schema/index";
import type { ParamDefinition } from "../../../src/core/params/types";
import { t } from "../../../src/ui/i18n/zh-CN";
import ParameterControl from "../../../src/ui/components/ParameterControl.vue";
import ParameterPanel from "../../../src/ui/components/ParameterPanel.vue";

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

describe("ParameterControl", () => {
  // 控件类型的完整覆盖见 tests/unit/ui/primitives/parameter-control.test.ts；
  // 这里只锁定面板依赖的契约：参数键、标签、来源点与复位事件。
  it("根元素带参数键、显示标签与来源点，复位按钮派发 reset", async () => {
    const wrapper = mount(ParameterControl, {
      props: {
        definition: definitionOf("loudness.targetLufs"),
        value: -16,
        source: "derived",
        reason: "测量推导",
        label: "整体音量",
      },
    });
    expect(wrapper.get(".parameter-control").attributes("data-param-key")).toBe("loudness.targetLufs");
    expect(wrapper.text()).toContain("整体音量");
    expect(wrapper.get(".al-provenance-dot").attributes("title")).toContain("测量推导");
    const reset = wrapper.findAll("button").find((button) => button.attributes("aria-label")?.includes("整体音量"));
    expect(reset).toBeDefined();
    await reset?.trigger("click");
    expect(wrapper.emitted("reset")).toHaveLength(1);
  });

  it("禁用时不派发更新", async () => {
    const wrapper = mount(ParameterControl, {
      props: { definition: definitionOf("dynamics.enabled"), value: true, source: "default", disabled: true },
    });
    await wrapper.get('[role="switch"]').trigger("click");
    expect(wrapper.emitted("update")).toBeUndefined();
  });
});

describe("ParameterPanel", () => {
  it("产品链渲染全部生效参数并隐藏未接入参数", async () => {
    const wrapper = mount(ParameterPanel, { props: { params: createDefaultState(), chain: "product" } });
    const expertPanel = wrapper.find("#parameter-l3-panel");
    expect((expertPanel.element as HTMLElement).style.display).toBe("none");
    await vi.waitFor(() => expect(wrapper.findAll(".parameter-panel__what")).toHaveLength(15));
    await wrapper.setProps({ mode: "pro" });
    const rendered = wrapper.findAll("[data-param-key]").map((element) => element.attributes("data-param-key"));
    const expected = PARAM_KEYS.filter((key) => isParamAvailable(key, "product"));
    const hidden = PARAM_KEYS.filter((key) => !isParamAvailable(key, "product"));
    expect(new Set(rendered).size).toBe(expected.length);
    for (const key of expected) {
      expect(rendered).toContain(key);
    }
    for (const key of hidden) {
      expect(rendered).not.toContain(key);
    }
    for (const key of ["loudness.targetLufs", "eq.step", "dynamics.maxBoostDb"]) {
      expect(rendered).toContain(key);
    }
    expect(rendered).not.toContain("filter.deEssAmountDb");
    expect(wrapper.findAll(".module-accordion")).toHaveLength(15);
    expect(wrapper.find('[data-testid="inactive-params"]').text()).toContain(String(hidden.length));

    expect(wrapper.findAll(".parameter-panel__legend .provenance-badge")).toHaveLength(4);
    // 简单模式只挂载主控控件，其余参数以键占位保留在 DOM。
    const renderedControls = wrapper.findAll(".parameter-control .al-provenance-dot").length;
    const placeholders = wrapper.findAll(".parameter-panel__placeholder").length;
    expect(placeholders).toBe(0);
    expect(renderedControls).toBe(expected.length);
  });

  it("竞赛链隐藏产品专属参数并保留竞赛去齿音", async () => {
    const wrapper = mount(ParameterPanel, { props: { params: createDefaultState(), chain: "competition" } });
    const rendered = wrapper.findAll("[data-param-key]").map((element) => element.attributes("data-param-key"));
    expect(rendered).toContain("filter.deEssAmountDb");
    expect(rendered).not.toContain("dynamicEq.enabled");
    expect(rendered).not.toContain("deEsser.enabled");
    expect(rendered).not.toContain("reference.enabled");
    await vi.waitFor(() => expect(wrapper.findAll(".module-accordion")).toHaveLength(6));
  });

  it("专家模式展开后显示 17 段与生效诊断阈值", async () => {
    const wrapper = mount(ParameterPanel, { props: { params: createDefaultState(), chain: "product" } });
    const toggle = wrapper.findAll("button").find((button) => button.text() === t("parameter.expert"));
    expect(toggle).toBeDefined();
    await toggle?.trigger("click");
    const expertPanel = wrapper.find("#parameter-l3-panel");
    expect((expertPanel.element as HTMLElement).style.display).toBe("");
    for (const key of ["eq.target", "eq.maxBoost", "eq.maxCut", "diagnosis.clippingLevel", "global.processingMode"]) {
      expect(wrapper.find(`[data-param-key="${key}"]`).exists()).toBe(true);
    }
    for (const key of ["diagnosis.mudDb", "global.uiTheme", "eq.maskingThresholdDb"]) {
      expect(wrapper.find(`[data-param-key="${key}"]`).exists()).toBe(false);
    }
  });

  it("参数更新与非法状态禁用主按钮", async () => {
    const wrapper = mount(ParameterPanel, {
      props: { params: createDefaultState(), invalidMessage: "响度越界" },
    });
    const slider = wrapper.get('[data-param-key="loudness.targetLufs"] [role="slider"]');
    await slider.trigger("keydown", { key: "ArrowUp" });
    expect(wrapper.emitted("update")?.[0]?.[0]).toBe("loudness.targetLufs");
    expect(wrapper.text()).toContain("参数不合法");
    const apply = wrapper.findAll("button").find((button) => button.text() === t("parameter.apply"));
    expect(apply?.attributes("disabled")).toBeDefined();
    const preview = wrapper.findAll("button").find((button) => button.text() === t("parameter.preview"));
    expect(preview?.attributes("disabled")).toBeDefined();
  });

  it("处理中显示取消与进度", async () => {
    const wrapper = mount(ParameterPanel, {
      props: {
        params: createDefaultState(),
        processing: true,
        progress: { stageName: "闭环 EQ", completedStages: 6, totalStages: 13 },
      },
    });
    expect(wrapper.find('[role="progressbar"]').attributes("aria-valuenow")).toBe("46");
    const cancel = wrapper.findAll("button").find((button) => button.text() === t("parameter.cancel"));
    expect(cancel).toBeDefined();
    await cancel?.trigger("click");
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    const apply = wrapper.findAll("button").find((button) => button.text() === t("parameter.apply"));
    expect(apply?.attributes("disabled")).toBeDefined();
  });

  it("Preset 事件转发", async () => {
    const wrapper = mount(ParameterPanel, {
      props: {
        params: createDefaultState(),
        presets: [{ name: "课堂", note: "保守", createdBy: "user" }],
      },
    });
    await wrapper.find("#preset-name").setValue("新 Preset");
    await wrapper.find("#preset-note").setValue("备注");
    const buttons = wrapper.findAll("button");
    await buttons.find((button) => button.text() === t("preset.save"))?.trigger("click");
    await buttons.find((button) => button.text() === t("preset.export"))?.trigger("click");
    await buttons.find((button) => button.text() === t("preset.load"))?.trigger("click");
    await buttons.find((button) => button.text() === t("preset.delete"))?.trigger("click");
    expect(wrapper.emitted("preset-save")?.[0]).toEqual(["新 Preset", "备注"]);
    expect(wrapper.emitted("preset-export")?.[0]).toEqual(["新 Preset", "备注"]);
    expect(wrapper.emitted("preset-load")?.[0]).toEqual(["课堂"]);
    expect(wrapper.emitted("preset-remove")?.[0]).toEqual(["课堂"]);
    const importInput = wrapper.find("#preset-import-file");
    const file = new File(["{}"], "preset.json", { type: "application/json" });
    Object.defineProperty(importInput.element, "files", { value: [file], configurable: true });
    await importInput.trigger("change");
    expect(wrapper.emitted("preset-import")?.[0]?.[0]).toBe(file);
  });
});
