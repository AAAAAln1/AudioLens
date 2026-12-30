// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import AgentApproval from "../../../src/ui/components/AgentApproval.vue";
import AgentChat from "../../../src/ui/components/AgentChat.vue";
import { parseIntent } from "../../../src/core/agent/intent";
import { buildPlan } from "../../../src/core/agent/planner";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { DiagnosisReport } from "../../../src/core/diagnose/types";
import type { ParamState } from "../../../src/core/params/types";
import type { ProcessResult } from "../../../src/core/process/types";
import { measurementFixture } from "./measurement-fixture";
import { studioFixture } from "./agent-ui-fixture";

const DIAGNOSIS: DiagnosisReport = {
  schemaVersion: 1,
  findings: [],
  repairableCount: 0,
  irreversibleCount: 0,
  unrepairableCount: 0,
  recommendedOrder: [],
  summaryCode: "HEALTHY",
};

/**
 * 构造最小处理结果。
 *
 * @returns 处理结果
 */
function processResult(): ProcessResult {
  return {
    samples: [new Float32Array(16), new Float32Array(16)],
    sampleRate: 48000,
    stages: [],
    metricsBefore: measurementFixture(),
    metricsAfter: measurementFixture(),
    warnings: [],
    deterministicFingerprint: "fixture-fingerprint",
  };
}

/**
 * 按文本查找按钮。
 *
 * @param wrapper 组件
 * @param label 文本
 * @returns 按钮
 */
function buttonByText(wrapper: ReturnType<typeof mount>, label: string) {
  return wrapper.findAll("button").find((button) => button.text().trim() === label);
}

/**
 * 挂载 AgentChat。
 *
 * @param options 覆盖依赖
 * @returns 组件与依赖
 */
function mountChat(
  options: {
    applyParams?: (params: ParamState) => Promise<ProcessResult>;
    restoreParams?: (params: ParamState) => void;
  } = {},
) {
  const applyParams = vi.fn(options.applyParams ?? (async () => processResult()));
  const restoreParams = vi.fn(options.restoreParams ?? (() => undefined));
  const studio = studioFixture();
  const wrapper = mount(AgentChat, {
    props: {
      diagnosis: DIAGNOSIS,
      ...studio.props,
      applyParams,
      restoreParams,
      getResultFingerprint: () => "fixture-fingerprint",
    },
  });
  return { wrapper, applyParams, restoreParams, ...studio };
}

describe("Agent UI", () => {
  it("AgentApproval 默认焦点在拒绝并转发事件", async () => {
    const wrapper = mount(AgentApproval, {
      props: {
        changeCount: 2,
        changes: [
          { paramKey: "eq.step", from: 0.85, to: 0.9 },
          { paramKey: "filter.deEssAmountDb", from: 3, to: 4 },
        ],
      },
      attachTo: document.body,
    });
    const buttons = wrapper.findAll("button");
    expect(buttons).toHaveLength(2);
    expect(document.activeElement?.textContent?.trim()).toBe("拒绝");
    await buttons[0]?.trigger("click");
    await buttons[1]?.trigger("click");
    expect(wrapper.emitted("reject")).toHaveLength(1);
    expect(wrapper.emitted("approve")).toHaveLength(1);
    wrapper.unmount();
  });

  it("未诊断时显示空状态且输入禁用", () => {
    const wrapper = mount(AgentChat, {
      props: {
        params: createDefaultState(),
        applyParams: async () => processResult(),
        restoreParams: () => undefined,
        getResultFingerprint: () => null,
      },
    });
    expect(wrapper.find('[data-testid="agent-empty"]').exists()).toBe(true);
    expect(wrapper.find("#agent-input").attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });

  it("自动模式只准备试听，显式提交一次并通过同一事务撤销", async () => {
    const { wrapper, applyParams, restoreParams, process, commitChosen, undoCommitted, props } = mountChat();
    await wrapper.find("#agent-input").setValue("让声音更清晰一点，别太刺耳");
    await buttonByText(wrapper, "发送")?.trigger("click");
    await flushPromises();
    expect(process).toHaveBeenCalled();
    expect(applyParams).not.toHaveBeenCalled();
    expect(props.params).toEqual(createDefaultState());
    expect(wrapper.find(".agent-txn").exists()).toBe(false);
    await wrapper.get('[data-testid="agent-select-1"]').trigger("click");
    expect(wrapper.text()).toContain("仍未改全曲");
    expect(commitChosen).not.toHaveBeenCalled();
    const apply = wrapper.get('[data-testid="agent-apply-whole"]');
    await Promise.all([apply.trigger("click"), apply.trigger("click")]);
    await flushPromises();
    expect(commitChosen).toHaveBeenCalledTimes(1);
    expect(commitChosen.mock.calls[0]?.[0].params).not.toEqual(props.params);
    expect(wrapper.find('[data-testid^="agent-transaction-"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("第 1 轮");
    const undo = buttonByText(wrapper, "撤销本次修改");
    expect(undo).toBeDefined();
    await undo?.trigger("click");
    await flushPromises();
    expect(restoreParams).not.toHaveBeenCalled();
    expect(undoCommitted).toHaveBeenCalledTimes(1);
    expect(undoCommitted).toHaveBeenCalledWith("txn-1");
    expect(wrapper.text()).toContain("已撤销本次全曲修改");
    expect(wrapper.find('[data-testid="agent-apply-whole"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("执行前确认模式不自动执行，确认后才应用", async () => {
    const { wrapper, applyParams, commitChosen, undoCommitted } = mountChat();
    const modeSwitch = wrapper.get('[role="switch"][aria-label="执行前确认"]');
    await modeSwitch.trigger("click");
    expect(modeSwitch.attributes("aria-checked")).toBe("true");
    await wrapper.find("#agent-input").setValue("让声音更清楚一点");
    await buttonByText(wrapper, "发送")?.trigger("click");
    await flushPromises();
    expect(applyParams).not.toHaveBeenCalled();
    expect(wrapper.get('[data-testid="agent-candidate-details"]').attributes("open")).toBeDefined();
    await wrapper.get('[data-testid="agent-select-1"]').trigger("click");
    await wrapper.get('[data-testid="agent-withdraw"]').trigger("click");
    expect(wrapper.find('[data-testid="agent-apply-whole"]').exists()).toBe(false);
    expect(undoCommitted).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="agent-select-1"]').trigger("click");
    expect(commitChosen).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="agent-apply-whole"]').trigger("click");
    await flushPromises();
    expect(commitChosen).toHaveBeenCalledTimes(1);
    expect(applyParams).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("宿主确认只提交当前选中的试听方案，撤回和提交后均清空差异", async () => {
    const { wrapper, applyParams, commitChosen } = mountChat();
    try {
      await wrapper.get('[role="switch"][aria-label="执行前确认"]').trigger("click");
      await wrapper.get("#agent-input").setValue("让声音更清晰一点");
      await wrapper.get("#agent-input").trigger("keydown.enter");
      await flushPromises();
      expect(wrapper.vm.pendingCount).toBe(0);
      await wrapper.get('[data-testid="agent-select-1"]').trigger("click");
      expect(wrapper.vm.pendingCount).toBe(0);
      expect(wrapper.findAll(".agent-pending__row").length).toBeGreaterThan(0);
      await wrapper.get('[data-testid="agent-withdraw"]').trigger("click");
      expect(wrapper.vm.pendingChanges).toHaveLength(0);
      await wrapper.vm.applyPending();
      expect(commitChosen).not.toHaveBeenCalled();
      await wrapper.get('[data-testid="agent-select-1"]').trigger("click");
      await wrapper.vm.applyPending();
      await flushPromises();
      expect(commitChosen).not.toHaveBeenCalled();
      await wrapper.get('[data-testid="agent-apply-whole"]').trigger("click");
      await flushPromises();
      expect(commitChosen).toHaveBeenCalledTimes(1);
      expect(applyParams).not.toHaveBeenCalled();
      expect(wrapper.vm.pendingCount).toBe(0);
      expect(wrapper.get(".agent-txn").exists()).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });

  it("缺少目标时追问", async () => {
    const { wrapper } = mountChat();
    await wrapper.find("#agent-input").setValue("帮我看看这个");
    await buttonByText(wrapper, "发送")?.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("你想修复、母带、诊断、对比、解释还是导出？");
    wrapper.unmount();
  });

  it("计划版本递增，可逆 apply_params 不要求审批", () => {
    const intent = parseIntent("修复一下", { clarificationCount: 1 }).intent;
    if (!intent) {
      throw new Error("意图解析失败");
    }
    expect(buildPlan(intent, 2).version).toBe(2);
    const applyStep = buildPlan(intent, 2).steps.find((step) => step.tool === "apply_params");
    expect(applyStep?.requiresApproval).toBe(false);
  });
});
