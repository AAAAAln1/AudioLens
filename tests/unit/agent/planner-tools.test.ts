import { describe, expect, it } from "vitest";
import { buildPlan } from "../../../src/core/agent/planner";
import { summarizeArgs, TOOL_DEFINITIONS, TOOL_NAMES, validateToolCall } from "../../../src/core/agent/tools";
import type { AgentIntent } from "../../../src/core/agent/types";
import { AGENT_DEFAULTS } from "../../../src/core/llm/limits";

const INTENT: AgentIntent = {
  goal: "repair",
  target: "clarity",
  constraints: [],
  scope: "full",
  sectionId: null,
  rangeStartSample: null,
  rangeEndSample: null,
  referenceId: null,
  userText: "让声音更清晰",
};

describe("Agent 计划与工具", () => {
  it("计划采用共享预算且全部步骤通过 Schema 校验", () => {
    const plan = buildPlan(INTENT);
    expect(plan.maxTurns).toBe(AGENT_DEFAULTS.maxTurns);
    expect(plan.maxToolCalls).toBe(AGENT_DEFAULTS.maxToolCalls);
    expect(plan.steps.length).toBeLessThanOrEqual(plan.maxToolCalls);
    for (const step of plan.steps) {
      expect(validateToolCall(step.tool, step.args)).toEqual([]);
      expect(TOOL_NAMES).toContain(step.tool);
    }
    expect(plan.steps.some((step) => step.tool === "apply_params" && !step.requiresApproval)).toBe(true);
  });

  it("视频与导出计划包含确认步骤", () => {
    const video = buildPlan({ ...INTENT, goal: "video" });
    expect(video.steps.some((step) => step.tool === "request_video_mux" && step.requiresApproval)).toBe(true);
    expect(video.steps.length).toBeLessThanOrEqual(video.maxToolCalls);
    const exportPlan = buildPlan({ ...INTENT, goal: "export" });
    expect(exportPlan.steps.some((step) => step.tool === "export_audio" && step.requiresApproval)).toBe(true);
  });

  it("工具白名单为 20 个，非法工具与参数被拒绝", () => {
    expect(TOOL_DEFINITIONS).toHaveLength(20);
    expect(validateToolCall("not_a_tool", {})).toContain("工具不在白名单：not_a_tool");
    expect(validateToolCall("measure_audio", { fileId: "current" })).toContain("缺少参数：scope");
    expect(validateToolCall("inspect_file", { fileId: 1 })).toContain("参数类型错误：fileId（需要 string）");
  });

  it("参数摘要隐藏确认令牌", () => {
    const summary = summarizeArgs({ params: "proposed", approvalToken: "secret-token" });
    expect(summary).toContain("approvalToken=***");
    expect(summary.includes("secret-token")).toBe(false);
  });
});
