/**
 * vNext 协议：tools 模式最小字段、不混写旧格式、逐批工具与旧模式兼容。
 */
import { describe, expect, it } from "vitest";
import { PLAN_MODES, parseAgentProtocol } from "../../../src/core/agent/protocol";

function parse(payload: Record<string, unknown>) {
  return parseAgentProtocol(JSON.stringify(payload));
}

describe("vNext tools 协议", () => {
  it("纯工具批次可省略 reply、reason、requiresApproval 与 goal", () => {
    const result = parse({
      plan: {
        mode: "tools",
        steps: [{ tool: "measure_audio", args: { scope: "clip" } }],
      },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.reply).toBe("");
      expect(result.value.goal).toBeNull();
      expect(result.value.plan?.mode).toBe("tools");
      expect(result.value.plan?.steps[0]).toMatchObject({
        stepId: "step-1",
        tool: "measure_audio",
        reason: "",
        requiresApproval: false,
      });
    }
  });

  it("显式 stepId 保留且必须唯一，缺省自动补齐", () => {
    const ok = parse({
      plan: {
        mode: "tools",
        steps: [
          { stepId: "m", tool: "compare_metrics", args: { left: "clip", right: "c7" } },
          { tool: "get_param_schema", args: { keys: ["deEsser.rangeDb"] } },
        ],
      },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.plan?.steps.map((step) => step.stepId)).toEqual(["m", "step-2"]);
    const dup = parse({
      plan: {
        mode: "tools",
        steps: [
          { stepId: "m", tool: "measure_audio", args: { scope: "clip" } },
          { stepId: "m", tool: "diagnose_audio", args: { scope: "clip" } },
        ],
      },
    });
    expect(dup.ok).toBe(false);
  });

  it("tools 模式与旧格式不混写", () => {
    for (const extra of [{ reason: "理由" }, { requiresApproval: false }, { requiresApproval: true }]) {
      const result = parse({
        reply: "x",
        plan: { mode: "tools", steps: [{ tool: "measure_audio", args: { scope: "clip" }, ...extra }] },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.join(" ")).toMatch(/只允许|混写/);
    }
    const oldMissingReason = parse({
      reply: "x",
      plan: { mode: "suggest", steps: [{ tool: "measure_audio", args: {} }] },
    });
    expect(oldMissingReason.ok).toBe(false);
  });

  it("无步骤必须省略 plan 并提供非空 reply；tools 计划必须非空", () => {
    expect(parse({ reply: "好的" }).ok).toBe(true);
    expect(parse({}).ok).toBe(false);
    expect(parse({ reply: "   " }).ok).toBe(false);
    expect(parse({ reply: "x", plan: { mode: "tools", steps: [] } }).ok).toBe(false);
    expect(parse({ plan: { mode: "tools", steps: [] } }).ok).toBe(false);
  });

  it("工具名按语法接受，由本地目录决定是否可用；非法语法拒绝", () => {
    const arbitrary = parse({ plan: { mode: "tools", steps: [{ tool: "render_preview", args: {} }] } });
    expect(arbitrary.ok).toBe(true);
    expect(parse({ plan: { mode: "tools", steps: [{ tool: "Bad-Name", args: {} }] } }).ok).toBe(false);
    expect(parse({ plan: { mode: "tools", steps: [{ tool: "", args: {} }] } }).ok).toBe(false);
    expect(parse({ plan: { mode: "tools", steps: [{ tool: "measure_audio", args: [] }] } }).ok).toBe(false);
  });

  it("合法 reply 仍限制 4000 字符并裁剪首尾空白", () => {
    const result = parse({
      reply: "  两版只改齿音。  ",
      plan: { mode: "tools", steps: [{ tool: "measure_audio", args: { scope: "clip" } }] },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.reply).toBe("两版只改齿音。");
    expect(
      parse({
        reply: "x".repeat(4001),
        plan: { mode: "tools", steps: [{ tool: "measure_audio", args: { scope: "clip" } }] },
      }).ok,
    ).toBe(false);
  });

  it("支持全部旧模式与新增 tools 模式", () => {
    expect(PLAN_MODES).toEqual(["direct", "suggest", "confirm", "tools"]);
  });
});
