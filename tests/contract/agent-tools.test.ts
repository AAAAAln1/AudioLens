import { describe, expect, it } from "vitest";
import { buildPlan } from "../../src/core/agent/planner";
import { summarizeArgs, TOOL_DEFINITIONS, validateToolCall } from "../../src/core/agent/tools";
import type { AgentIntent } from "../../src/core/agent/types";

const INTENT: AgentIntent = {
  goal: "repair",
  target: "clarity",
  constraints: [],
  scope: "full",
  sectionId: null,
  rangeStartSample: null,
  rangeEndSample: null,
  referenceId: null,
  userText: "契约测试",
};

describe("Agent 工具契约", () => {
  it("全部工具都有唯一名称与必填 Schema", () => {
    const names = TOOL_DEFINITIONS.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(20);
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.description.length).toBeGreaterThan(0);
      expect(Object.keys(tool.required).length).toBeGreaterThan(0);
    }
  });

  it("计划中的每个调用都通过 Schema 校验", () => {
    for (const goal of ["repair", "master", "diagnose", "compare", "explain", "export", "video"] as const) {
      const plan = buildPlan({ ...INTENT, goal });
      for (const step of plan.steps) {
        expect(validateToolCall(step.tool, step.args)).toEqual([]);
      }
      expect(plan.steps.length).toBeLessThanOrEqual(8);
    }
  });

  it("修改音频与需确认工具标记正确", () => {
    const map = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));
    expect(map.get("apply_params")?.requiresApproval).toBe(false);
    expect(map.get("apply_params")?.modifiesAudio).toBe(true);
    expect(map.get("request_video_mux")?.requiresApproval).toBe(true);
    expect(map.get("export_audio")?.requiresApproval).toBe(true);
    expect(map.get("measure_audio")?.modifiesAudio).toBe(false);
    expect(map.get("measure_audio")?.requiresApproval).toBe(false);
  });

  it("摘要不泄露确认令牌", () => {
    expect(summarizeArgs({ approvalToken: "sensitive" })).toBe("approvalToken=***");
  });
});
