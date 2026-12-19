// @vitest-environment jsdom
/**
 * Agent 计划卡片：步骤、审批标记与工具轨迹。
 */
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import AgentPlan from "../../../src/ui/components/AgentPlan.vue";
import type { AgentPlan as AgentPlanSpec, AgentToolTrace } from "../../../src/core/agent/types";

const PLAN: AgentPlanSpec = {
  goal: "repair",
  steps: [
    {
      stepId: "step-1",
      tool: "apply_params",
      args: { params: { "eq.step": 0.9 } },
      reason: "提高清晰度",
      requiresApproval: false,
    },
    {
      stepId: "step-2",
      tool: "export_audio",
      args: { format: "wav" },
      reason: "导出结果",
      requiresApproval: true,
    },
  ],
  maxTurns: 4,
  maxToolCalls: 8,
  version: 2,
};

const TRACES: readonly AgentToolTrace[] = [
  { tool: "apply_params", argsSummary: "1 个参数", resultSummary: "已应用", ok: true, errorCode: null },
];

describe("AgentPlan", () => {
  it("展示版本、步骤、审批标记与工具轨迹", () => {
    const wrapper = mount(AgentPlan, { props: { plan: PLAN, traces: TRACES } });
    const text = wrapper.text();
    expect(text).toContain("计划（版本 2）");
    expect(text).toContain("apply_params");
    expect(text).toContain("提高清晰度");
    expect(text).toContain("需要确认");
    expect(text).toContain("工具轨迹明细");
    expect(text).toContain("已应用");
    wrapper.unmount();
  });

  it("没有轨迹时不渲染轨迹区", () => {
    const wrapper = mount(AgentPlan, { props: { plan: PLAN } });
    expect(wrapper.text()).not.toContain("工具轨迹明细");
    wrapper.unmount();
  });
});
