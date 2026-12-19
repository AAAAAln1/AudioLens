import { describe, expect, it } from "vitest";
import { executePlan } from "../../../src/core/agent/executor";
import { buildPlan, proposeParams } from "../../../src/core/agent/planner";
import { parseIntent } from "../../../src/core/agent/intent";
import type { AgentIntent, AgentPlan } from "../../../src/core/agent/types";

const INTENT: AgentIntent = {
  goal: "explain",
  target: "naturalness",
  constraints: [],
  scope: "full",
  sectionId: null,
  rangeStartSample: null,
  rangeEndSample: null,
  referenceId: null,
  userText: "解释一下",
};

describe("Agent 执行器补充分支", () => {
  it("未知工具记录类型化错误且不中断", async () => {
    const plan: AgentPlan = {
      goal: "repair",
      steps: [{ stepId: "x", tool: "delete_everything", args: {}, reason: "", requiresApproval: false }],
      maxTurns: 4,
      maxToolCalls: 8,
      version: 1,
    };
    const result = await executePlan(plan, { implementations: {} });
    expect(result.traces[0]?.errorCode).toBe("AGENT_TOOL_NOT_ALLOWED");
  });

  it("缺少实现时记录 AGENT_TOOL_FAILED 而不是成功", async () => {
    const plan: AgentPlan = {
      goal: "repair",
      steps: [{ stepId: "x", tool: "inspect_file", args: { fileId: "f" }, reason: "", requiresApproval: false }],
      maxTurns: 4,
      maxToolCalls: 8,
      version: 1,
    };
    const result = await executePlan(plan, { implementations: {} });
    expect(result.traces[0]?.ok).toBe(false);
    expect(result.traces[0]?.errorCode).toBe("AGENT_TOOL_FAILED");
  });

  it("实现抛错记录 AGENT_TOOL_FAILED", async () => {
    const plan: AgentPlan = {
      goal: "repair",
      steps: [
        {
          stepId: "x",
          tool: "measure_audio",
          args: { fileId: "f", scope: "full" },
          reason: "",
          requiresApproval: false,
        },
      ],
      maxTurns: 4,
      maxToolCalls: 8,
      version: 1,
    };
    const result = await executePlan(plan, {
      implementations: {
        measure_audio: () => {
          throw new Error("测量失败");
        },
      },
    });
    expect(result.traces[0]?.errorCode).toBe("AGENT_TOOL_FAILED");
  });
});

describe("计划与提案补充分支", () => {
  it("解释意图计划只到 explain_parameter", () => {
    const plan = buildPlan(INTENT);
    expect(plan.steps.some((step) => step.tool === "explain_parameter")).toBe(true);
    expect(plan.steps.some((step) => step.tool === "apply_params")).toBe(false);
  });

  it("不同音色提案与约束生效", () => {
    const base = { "eq.step": 0.85, "dynamics.maxBoostDb": 4 };
    const warmth = proposeParams({ ...INTENT, target: "warmth", goal: "repair" }, base);
    expect(warmth["dynamics.maxBoostDb"]).toBeGreaterThan(4);
    const loudness = proposeParams({ ...INTENT, target: "loudness", goal: "master" }, base);
    expect(loudness["loudness.targetLufs"]).toBe(-14);
    const punch = proposeParams({ ...INTENT, target: "punch", goal: "repair" }, base);
    expect(punch["transient.enabled"]).toBe(true);
    const width = proposeParams({ ...INTENT, target: "width", goal: "repair" }, base);
    expect(width["stereo.width"]).toBe(120);
    const constrained = proposeParams(
      {
        ...INTENT,
        goal: "repair",
        constraints: ["不要压动态", "不要加混响"],
      },
      base,
    );
    expect(constrained["dynamics.enabled"]).toBe(false);
    expect(constrained["dereverb.enabled"]).toBe(false);
  });

  it("第二段与无效范围在追问用尽后回退 full", () => {
    const secondSection = parseIntent("第 2 段处理一下", { clarificationCount: 1 }).intent;
    expect(secondSection?.scope).toBe("section");
    expect(secondSection?.sectionId).toBe("2");
    const invalidRange = parseIntent("从第 10 个采样点到第 5 个采样点处理", { clarificationCount: 2 }).intent;
    expect(invalidRange?.scope).toBe("full");
  });
});
