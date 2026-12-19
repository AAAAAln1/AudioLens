import { describe, expect, it, vi } from "vitest";
import { AudioLensError } from "../../../src/core/errors";
import { ApprovalRegistry, executePlan } from "../../../src/core/agent/executor";
import { buildPlan } from "../../../src/core/agent/planner";
import type { AgentIntent, AgentPlan } from "../../../src/core/agent/types";

const INTENT: AgentIntent = {
  goal: "repair",
  target: "clarity",
  constraints: [],
  scope: "full",
  sectionId: null,
  rangeStartSample: null,
  rangeEndSample: null,
  referenceId: null,
  userText: "修复",
};

describe("Agent 执行器", () => {
  it("auto 模式下 apply_params 直接执行，不需要审批", async () => {
    const plan = buildPlan(INTENT);
    let called = false;
    const result = await executePlan(plan, {
      implementations: {
        apply_params: () => {
          called = true;
          return "applied";
        },
      },
    });
    const applyTrace = result.traces.find((trace) => trace.tool === "apply_params");
    expect(called).toBe(true);
    expect(applyTrace?.ok).toBe(true);
  });

  it("confirm 模式下 apply_params 需要确认令牌", async () => {
    const plan: AgentPlan = {
      goal: "repair",
      steps: [
        {
          stepId: "step-1",
          tool: "apply_params",
          args: { params: "proposed" },
          reason: "应用",
          requiresApproval: false,
        },
      ],
      maxTurns: 4,
      maxToolCalls: 8,
      version: 1,
    };
    let called = false;
    const blocked = await executePlan(
      plan,
      {
        implementations: {
          apply_params: () => {
            called = true;
            return "applied";
          },
        },
      },
      { executionMode: "confirm" },
    );
    expect(called).toBe(false);
    expect(blocked.traces[0]?.errorCode).toBe("AGENT_APPROVAL_REQUIRED");
    const registry = new ApprovalRegistry();
    const token = registry.issue("apply_params", { params: "proposed" });
    const allowed = await executePlan(
      { ...plan, steps: [{ ...plan.steps[0]!, args: { params: "proposed", approvalToken: token } }] },
      {
        implementations: {
          apply_params: () => {
            called = true;
            return "applied";
          },
        },
      },
      { approvals: registry, executionMode: "confirm" },
    );
    expect(called).toBe(true);
    expect(allowed.traces[0]?.ok).toBe(true);
  });

  it("确认令牌允许执行，且调用实现", async () => {
    const registry = new ApprovalRegistry();
    const token = registry.issue("apply_params", { params: "proposed" });
    const plan: AgentPlan = {
      goal: "repair",
      steps: [
        {
          stepId: "step-1",
          tool: "apply_params",
          args: { params: "proposed", approvalToken: token },
          reason: "应用",
          requiresApproval: true,
        },
      ],
      maxTurns: 4,
      maxToolCalls: 8,
      version: 1,
    };
    let called = false;
    const result = await executePlan(
      plan,
      {
        implementations: {
          apply_params: () => {
            called = true;
            return "applied";
          },
        },
      },
      { approvals: registry },
    );
    expect(called).toBe(true);
    expect(result.traces[0]?.ok).toBe(true);
  });

  it("令牌与参数绑定：参数变化后拒绝", async () => {
    const registry = new ApprovalRegistry();
    const token = registry.issue("export_audio", { artifactId: "preview", format: "wav" });
    const plan: AgentPlan = {
      goal: "repair",
      steps: [
        {
          stepId: "step-1",
          tool: "export_audio",
          args: { artifactId: "other", format: "wav", approvalToken: token },
          reason: "导出",
          requiresApproval: true,
        },
      ],
      maxTurns: 4,
      maxToolCalls: 8,
      version: 1,
    };
    let called = false;
    const result = await executePlan(
      plan,
      {
        implementations: {
          export_audio: () => {
            called = true;
            return "exported";
          },
        },
      },
      { approvals: registry },
    );
    expect(called).toBe(false);
    expect(result.traces[0]?.errorCode).toBe("AGENT_APPROVAL_REQUIRED");
  });

  it("令牌一次性：重复消费被拒绝", () => {
    const registry = new ApprovalRegistry();
    const args = { params: "proposed" };
    const token = registry.issue("apply_params", args);
    expect(registry.consume(token, "apply_params", { ...args, approvalToken: token })).toBe(true);
    expect(registry.consume(token, "apply_params", { ...args, approvalToken: token })).toBe(false);
  });

  function inspectionPlan(count: number): AgentPlan {
    const steps = Array.from({ length: count }, (_, index) => ({
      stepId: `s${index}`,
      tool: "inspect_file",
      args: { fileId: "current" },
      reason: "读取",
      requiresApproval: false,
    }));
    return { ...buildPlan(INTENT), steps, maxToolCalls: count };
  }

  it.each([1, 9, 128])("允许恰好执行 %i 步", async (count) => {
    const inspect = vi.fn(() => "ok");
    const result = await executePlan(inspectionPlan(count), { implementations: { inspect_file: inspect } });
    expect(inspect).toHaveBeenCalledTimes(count);
    expect(Object.keys(result.outputs)).toHaveLength(count);
  });

  it.each([0, 1.5, 129, NaN, Infinity])("拒绝无效预算 %s", async (maxToolCalls) => {
    const plan = { ...inspectionPlan(1), maxToolCalls };
    await expect(executePlan(plan, { implementations: {} })).rejects.toMatchObject({ code: "AGENT_TURN_LIMIT" });
  });

  it("超限整单在调用前拒绝，未知工具也占用步骤预算", async () => {
    const inspect = vi.fn();
    const context = { implementations: { inspect_file: inspect } };
    const plan = inspectionPlan(128);
    const unknown = { ...plan.steps[0]!, stepId: "extra", tool: "unknown" };
    await expect(executePlan({ ...plan, steps: [...plan.steps, unknown] }, context)).rejects.toMatchObject({
      code: "AGENT_TURN_LIMIT",
    });
    await expect(executePlan(plan, context, { maxToolCalls: 127 })).rejects.toMatchObject({ code: "AGENT_TURN_LIMIT" });
    expect(inspect).not.toHaveBeenCalled();
  });

  it("执行中追加的步骤不会绕过整单预算", async () => {
    const plan = inspectionPlan(1);
    const steps = [...plan.steps];
    const inspect = vi.fn(() => {
      if (steps.length === 1) steps.push({ ...steps[0]!, stepId: "extra" });
      return "ok";
    });
    await executePlan({ ...plan, steps }, { implementations: { inspect_file: inspect } });
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  it("直接提交的计划也在执行前拒绝重复 stepId", async () => {
    const inspect = vi.fn();
    const plan = inspectionPlan(2);
    const steps = plan.steps.map((step) => ({ ...step, stepId: "same" }));
    await expect(executePlan({ ...plan, steps }, { implementations: { inspect_file: inspect } })).rejects.toThrow(
      "stepId 重复",
    );
    expect(inspect).not.toHaveBeenCalled();
  });

  it("保留异步工具错误码，成功后重置连续失败计数", async () => {
    const inspect = vi
      .fn()
      .mockRejectedValueOnce(new AudioLensError("DECODE_FAILED", "解码失败"))
      .mockResolvedValueOnce("ok")
      .mockRejectedValueOnce(new Error("读取失败"));
    const result = await executePlan(inspectionPlan(3), { implementations: { inspect_file: inspect } });
    expect(result.traces.map((trace) => trace.errorCode)).toEqual(["DECODE_FAILED", null, "AGENT_TOOL_FAILED"]);
    expect(result.outputs).toEqual({ s1: "ok" });
  });

  it.each([{ ok: false }, { isError: true }])("显式失败 %o 不发布成功输出", async (flag) => {
    const result = await executePlan(inspectionPlan(1), {
      implementations: { inspect_file: () => ({ ...flag, errorCode: "DECODE_FAILED", resultSummary: "数据无效" }) },
    });
    expect(result.outputs).toEqual({});
    expect(result.traces[0]).toMatchObject({
      stepId: "s0",
      ok: false,
      errorCode: "DECODE_FAILED",
      resultSummary: "数据无效",
    });
    expect(result.traces[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("同一工具第二次失败时错误包含已完成的两条轨迹", async () => {
    const inspect = vi.fn(() => ({ isError: true }));
    await expect(executePlan(inspectionPlan(3), { implementations: { inspect_file: inspect } })).rejects.toMatchObject({
      details: {
        traces: [
          { stepId: "s0", ok: false },
          { stepId: "s1", ok: false },
        ],
      },
    });
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it("auto 模式尊重单步显式确认要求", async () => {
    const plan = inspectionPlan(1);
    const inspect = vi.fn();
    const result = await executePlan(
      { ...plan, steps: [{ ...plan.steps[0]!, requiresApproval: true }] },
      { implementations: { inspect_file: inspect } },
    );
    expect(inspect).not.toHaveBeenCalled();
    expect(result.traces[0]).toMatchObject({ stepId: "s0", errorCode: "AGENT_APPROVAL_REQUIRED" });
  });

  it("工具实现连续拒绝两次后不再调用", async () => {
    const inspect = vi.fn().mockRejectedValue(new Error("读取失败"));
    await expect(executePlan(inspectionPlan(3), { implementations: { inspect_file: inspect } })).rejects.toMatchObject({
      code: "AGENT_TOOL_FAILED",
    });
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it("同一工具连续失败 2 次后停止", async () => {
    const plan: AgentPlan = {
      goal: "repair",
      steps: [
        { stepId: "a", tool: "measure_audio", args: { fileId: "x" }, reason: "", requiresApproval: false },
        { stepId: "b", tool: "measure_audio", args: { fileId: "x" }, reason: "", requiresApproval: false },
      ],
      maxTurns: 4,
      maxToolCalls: 8,
      version: 1,
    };
    await expect(executePlan(plan, { implementations: {} })).rejects.toThrow();
  });
});
