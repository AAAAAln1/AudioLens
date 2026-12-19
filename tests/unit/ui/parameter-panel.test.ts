// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { createDefaultState } from "../../../src/core/params/defaults";
import { t } from "../../../src/ui/i18n/zh-CN";
import ParameterPanel from "../../../src/ui/components/ParameterPanel.vue";

/**
 * 挂载参数面板。
 *
 * @param overrides 覆盖属性
 * @returns 包装器
 */
function mountPanel(overrides: Record<string, unknown> = {}) {
  return mount(ParameterPanel, { props: { params: createDefaultState(), chain: "product", ...overrides } });
}

/**
 * 读取全部渲染的参数键。
 *
 * @param wrapper 包装器
 * @returns 参数键列表
 */
function renderedKeys(wrapper: ReturnType<typeof mount>): string[] {
  return wrapper.findAll("[data-param-key]").map((element) => element.attributes("data-param-key") ?? "");
}

/**
 * 按模块标题查找机架单元。
 *
 * @param wrapper 包装器
 * @param module 模块
 * @returns 单元
 */
function unitOf(wrapper: ReturnType<typeof mount>, module: string) {
  const title = t(`parameter.module.${module}`, module);
  return wrapper.findAll(".module-accordion").find((unit) => unit.get(".al-unit__title").text().trim() === title);
}

describe("参数面板结构", () => {
  it("整体音量可切换原响度，归一关闭时禁用，重置目标时一并恢复保护", async () => {
    const wrapper = mountPanel({ mode: "pro" });
    const params = createDefaultState();
    const toggle = wrapper.get('[data-param-key="loudness.targetLufs"] [role="switch"]');
    expect(toggle.attributes("aria-checked")).toBe("true");
    await toggle.trigger("click");
    expect(wrapper.emitted("update")).toEqual([["loudness.preserveInput", false]]);
    await wrapper.setProps({
      params: { ...params, "loudness.preserveInput": { value: false, source: "user", reason: null } },
    });
    expect(toggle.attributes("aria-checked")).toBe("false");
    await wrapper.setProps({
      params: { ...params, "loudness.normalize": { value: false, source: "user", reason: null } },
    });
    expect(toggle.attributes("disabled")).toBeDefined();
    await wrapper.setProps({ params, processing: true });
    expect(toggle.attributes("disabled")).toBeDefined();
    await wrapper.setProps({ processing: false });
    await wrapper.get('input[type="search"]').setValue("保持原响度");
    expect(renderedKeys(wrapper)).toEqual(["loudness.preserveInput"]);
    await wrapper.get('input[type="search"]').setValue("loudness.targetLufs");
    await wrapper
      .findAll(".rack-filter button")
      .find((button) => button.text() === t("ink.reset"))
      ?.trigger("click");
    expect(wrapper.emitted("reset-group")).toEqual([[["loudness.targetLufs", "loudness.preserveInput"]]]);
    wrapper.unmount();
  });

  it("四个基础旋钮保留标签，移除底部说明，响度保护只出现一次", () => {
    const wrapper = mountPanel();
    const l1 = wrapper.get('[data-tour="l1-strip"]');
    expect(l1.findAll(".parameter-panel__l1-item")).toHaveLength(4);
    expect(l1.find(".parameter-panel__l1-hint").exists()).toBe(false);
    expect(l1.text()).toContain(t("parameter.l1.overallVolume"));
    expect(l1.text()).toContain(t("parameter.l1.preserve"));
    expect(wrapper.findAll('[data-param-key="loudness.preserveInput"]')).toHaveLength(1);
    expect(l1.text()).toContain(t("parameter.l1.peakCeiling"));
    expect(l1.text()).not.toContain(t("parameter.l1.deEss"));
  });

  it("机架渲染 15 个模块单元，常开模块没有开关", async () => {
    const wrapper = mountPanel();
    await vi.waitFor(() => expect(wrapper.findAll(".module-accordion")).toHaveLength(15));
    const units = wrapper.findAll(".module-accordion");
    expect(units).toHaveLength(15);
    const peakUnit = unitOf(wrapper, "peak");
    expect(peakUnit?.find('.al-unit__actions [role="switch"]').exists()).toBe(false);
    expect(peakUnit?.text()).toContain(t("primitives.moduleAlwaysOn"));
    const eqUnit = unitOf(wrapper, "eq");
    expect(eqUnit?.find('.al-unit__actions [role="switch"]').exists()).toBe(true);
  });

  it("未接入参数提示为 27 项", () => {
    const wrapper = mountPanel();
    expect(wrapper.get('[data-testid="inactive-params"]').text()).toContain("27");
  });

  it("简单模式只挂载主控参数、不伪造键占位，专业模式全部挂载", async () => {
    const wrapper = mountPanel({ mode: "simple" });
    // 机架控件分批挂载，等待全部批次完成。
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(wrapper.find('[data-param-key="eq.smoothingBins"]').exists()).toBe(false);
    expect(wrapper.find('[data-param-key="eq.iterations"].parameter-control').exists()).toBe(true);
    expect(new Set(renderedKeys(wrapper)).size).toBe(renderedKeys(wrapper).length);
    expect(wrapper.findAll(".parameter-control").length).toBeLessThan(60);

    await wrapper.setProps({ mode: "pro" });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(wrapper.find('[data-param-key="eq.smoothingBins"].parameter-control').exists()).toBe(true);
    expect(wrapper.findAll(".parameter-panel__placeholder")).toHaveLength(0);
    expect(renderedKeys(wrapper)).toContain("loudness.preserveInput");
    expect(new Set(renderedKeys(wrapper)).size).toBe(146);
    expect(renderedKeys(wrapper)).toHaveLength(146);
    expect(wrapper.findAll(".parameter-control__body, .parameter-panel__preserve [role=switch]")).toHaveLength(146);
  });

  it("简单模式提供「展开全部参数」并切换到专业模式", async () => {
    const wrapper = mountPanel({ mode: "simple" });
    const expand = wrapper.findAll("button").find((button) => button.text().trim() === t("primitives.showAllParams"));
    expect(expand).toBeDefined();
    await expand?.trigger("click");
    expect(wrapper.emitted("update:mode")?.[0]).toEqual(["pro"]);
  });

  it("切换模式时参数列表回到顶部，已折叠的模块保持折叠", async () => {
    const wrapper = mountPanel({ mode: "simple" });
    await vi.waitFor(() => expect(unitOf(wrapper, "dynamicEq")).toBeDefined());
    const grid = () => wrapper.get('[data-module="dynamicEq"] .parameter-panel__grid').element;
    const toggle = wrapper.get('[data-module="eq"] .al-unit__toggle');
    await toggle.trigger("click");
    grid().scrollTop = 120;
    await wrapper.setProps({ mode: "pro" });
    expect(grid().scrollTop).toBe(0);
    expect(toggle.attributes("aria-expanded")).toBe("false");
  });

  it("模块开关派发启用键的取反值", async () => {
    const wrapper = mountPanel();
    await unitOf(wrapper, "eq")?.get('.al-unit__actions [role="switch"]').trigger("click");
    expect(wrapper.emitted("update")?.[0]).toEqual(["eq.enabled", false]);
  });

  it("展开模块单元时派发选中模块", async () => {
    const wrapper = mountPanel();
    await unitOf(wrapper, "eq")?.get("button.module-accordion__header").trigger("click");
    expect(wrapper.emitted("select-module")?.[0]).toEqual(["eq"]);
  });

  it("专家抽屉默认收起，专业模式自动展开", async () => {
    const wrapper = mountPanel();
    const drawer = wrapper.get("#parameter-l3-panel");
    expect((drawer.element as HTMLElement).style.display).toBe("none");
    await wrapper.setProps({ mode: "pro" });
    expect((wrapper.get("#parameter-l3-panel").element as HTMLElement).style.display).toBe("");
  });

  it("参数非法时禁用试听与应用", () => {
    const wrapper = mountPanel({ invalidMessage: "响度越界" });
    expect(wrapper.text()).toContain(t("parameter.invalid"));
    const apply = wrapper.findAll("button").find((button) => button.text().trim() === t("parameter.apply"));
    const preview = wrapper.findAll("button").find((button) => button.text().trim() === t("parameter.preview"));
    expect(apply?.attributes("disabled")).toBeDefined();
    expect(preview?.attributes("disabled")).toBeDefined();
  });

  it("处理中显示取消与进度", async () => {
    const wrapper = mountPanel({
      processing: true,
      progress: { stageName: "闭环 EQ", completedStages: 6, totalStages: 13 },
    });
    expect(wrapper.get('[role="progressbar"]').attributes("aria-valuenow")).toBe("46");
    const cancel = wrapper.findAll("button").find((button) => button.text().trim() === t("parameter.cancel"));
    expect(cancel).toBeDefined();
    await cancel?.trigger("click");
    expect(wrapper.emitted("cancel")).toHaveLength(1);
  });

  it("竞赛链隐藏产品专属模块", () => {
    const wrapper = mountPanel({ chain: "competition" });
    const keys = renderedKeys(wrapper);
    expect(keys).toContain("filter.deEssAmountDb");
    expect(keys).not.toContain("loudness.preserveInput");
    expect(keys).not.toContain("dynamicEq.enabled");
    expect(wrapper.findAll(".module-accordion").length).toBeLessThan(15);
  });
});
