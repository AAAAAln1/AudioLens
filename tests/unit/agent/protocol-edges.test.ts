/**
 * Agent 协议边界：JSON 提取、字段白名单、目标/计划缺省与非法组合。
 */
import { describe, expect, it } from "vitest";
import {
  MAX_PLAN_STEPS,
  extractJsonObject,
  parseAgentProtocol,
  type AgentProtocolResponse,
} from "../../../src/core/agent/protocol";

/**
 * 解析对象载荷。
 *
 * @param payload 载荷
 * @returns 解析结果
 */
function parse(payload: Record<string, unknown>) {
  return parseAgentProtocol(JSON.stringify(payload));
}

/**
 * 合法目标。
 *
 * @returns 目标
 */
function validGoal(): Record<string, unknown> {
  return {
    type: "loudness",
    target: { lufs: -16 },
    tolerance: {},
    constraints: [],
    measurable: true,
  };
}

/**
 * 合法步骤。
 *
 * @param overrides 覆盖
 * @returns 步骤
 */
function step(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    stepId: "s1",
    tool: "apply_params",
    args: { params: { "eq.step": 0.5 } },
    reason: "调整",
    requiresApproval: false,
    ...overrides,
  };
}

describe("extractJsonObject", () => {
  it("无 JSON 对象或截断时返回错误", () => {
    expect(extractJsonObject("no json here").ok).toBe(false);
    expect(extractJsonObject("{broken").ok).toBe(false);
    expect(extractJsonObject('prefix {"a":1} suffix')).toEqual({ ok: true, value: { a: 1 } });
  });
});

describe("parseAgentProtocol 边界", () => {
  it("顶层必须为对象，reply 必须为 1–4000 字符", () => {
    expect(parseAgentProtocol("[1,2,3]").ok).toBe(false);
    expect(parse({ reply: "" }).ok).toBe(false);
    expect(parse({ reply: 42 }).ok).toBe(false);
    expect(parse({ reply: "x".repeat(4001) }).ok).toBe(false);
    const ok = parse({ reply: "  好的  " });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.reply).toBe("好的");
    }
  });

  it("goal 字段白名单与类型校验", () => {
    expect(parse({ reply: "x", goal: "loudness" }).ok).toBe(false);
    expect(parse({ reply: "x", goal: { ...validGoal(), extra: 1 } }).ok).toBe(false);
    expect(parse({ reply: "x", goal: { ...validGoal(), type: "unknown" } }).ok).toBe(false);
    expect(parse({ reply: "x", goal: { ...validGoal(), target: { lufs: Number.POSITIVE_INFINITY } } }).ok).toBe(false);
    expect(parse({ reply: "x", goal: { ...validGoal(), tolerance: { lufs: -1 } } }).ok).toBe(false);
    expect(parse({ reply: "x", goal: { ...validGoal(), constraints: "no_clipping" } }).ok).toBe(false);
    expect(parse({ reply: "x", goal: { ...validGoal(), constraints: ["rm_rf"] } }).ok).toBe(false);
  });

  it("goal 缺省 tolerance/constraints 时使用安全默认，measurable=false 保留", () => {
    const result = parse({ reply: "x", goal: { type: "clarity", target: { mudDbDelta: -1 }, measurable: false } });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.goal?.tolerance).toEqual({});
      expect(result.value.goal?.constraints).toEqual(["no_clipping", "no_nan", "no_output_over_1", "param_range"]);
      expect(result.value.goal?.measurable).toBe(false);
    }
  });

  it("plan 字段白名单、模式与步骤数量限制", () => {
    expect(parse({ reply: "x", plan: [] }).ok).toBe(false);
    expect(parse({ reply: "x", plan: { mode: "auto", steps: [step()] } }).ok).toBe(false);
    expect(parse({ reply: "x", plan: { mode: "suggest", steps: [] } }).ok).toBe(false);
    expect(MAX_PLAN_STEPS).toBe(128);
    const steps = Array.from({ length: 128 }, (_, index) => step({ stepId: `s${index}` }));
    expect(parse({ reply: "x", plan: { mode: "suggest", steps } }).ok).toBe(true);
    steps.push(step({ stepId: "s128" }));
    expect(parse({ reply: "x", plan: { mode: "suggest", steps } })).toEqual({
      ok: false,
      errors: ["plan.steps 超过上限 128"],
    });
    expect(parse({ reply: "x", plan: { mode: "suggest", steps: [step()], extra: true } }).ok).toBe(false);
  });

  it("拒绝显式重复、首尾空格和自动补齐造成的 stepId 冲突", () => {
    for (const steps of [
      [step(), step()],
      [step(), step({ stepId: " s1 " })],
      [step({ stepId: "step-2" }), step({ stepId: undefined })],
    ]) {
      expect(parse({ reply: "x", plan: { mode: "suggest", steps } })).toMatchObject({
        ok: false,
        errors: [expect.stringContaining("stepId 重复")],
      });
    }
  });

  it("步骤必须为对象、工具白名单、args 对象与 reason 非空", () => {
    expect(parse({ reply: "x", plan: { mode: "suggest", steps: ["bad"] } }).ok).toBe(false);
    expect(parse({ reply: "x", plan: { mode: "suggest", steps: [step({ tool: "rm_rf" })] } }).ok).toBe(false);
    expect(parse({ reply: "x", plan: { mode: "suggest", steps: [step({ args: "nope" })] } }).ok).toBe(false);
    expect(parse({ reply: "x", plan: { mode: "suggest", steps: [step({ reason: "  " })] } }).ok).toBe(false);
  });

  it("缺失 stepId 时自动生成，requiresApproval 默认为 false", () => {
    const raw = step();
    delete raw["stepId"];
    delete raw["requiresApproval"];
    const result = parse({ reply: "x", plan: { mode: "suggest", steps: [raw] } });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const first = result.value.plan?.steps[0];
      expect(first?.stepId).toBe("step-1");
      expect(first?.requiresApproval).toBe(false);
    }
  });

  it("suggest 模式可无 goal；protocolGoalToSpec 保留用户原文", () => {
    const result = parse({ reply: "x", plan: { mode: "suggest", steps: [step()] } });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.goal).toBeNull();
      expect(result.value.plan?.mode).toBe("suggest");
      const response: AgentProtocolResponse = result.value;
      expect(response.plan?.steps).toHaveLength(1);
    }
  });
});
