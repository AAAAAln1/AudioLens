import { describe, expect, it } from "vitest";
import { extractJsonObject, parseAgentProtocol, protocolGoalToSpec } from "../../../src/core/agent/protocol";
import { extractPatchFromProtocol, invalidParamKeys, isDestructiveTool } from "../../../src/core/agent/llm-bridge";

describe("Agent 协议校验", () => {
  it("合法 direct 计划通过", () => {
    const content = JSON.stringify({
      reply: "好的",
      goal: {
        type: "loudness",
        target: { lufs: -16, truePeakDbtp: -1 },
        tolerance: { lufs: 0.3 },
        constraints: ["no_clipping", "no_nan"],
        measurable: true,
      },
      plan: {
        mode: "direct",
        steps: [
          {
            stepId: "step-1",
            tool: "apply_params",
            args: { params: { "loudness.targetLufs": -16 } },
            reason: "提高响度",
            requiresApproval: false,
          },
        ],
      },
    });
    const result = parseAgentProtocol(content);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.plan?.mode).toBe("direct");
      expect(result.value.goal?.type).toBe("loudness");
      const spec = protocolGoalToSpec(result.value.goal!, "更响");
      expect(spec.measurable).toBe(true);
      expect(spec.userText).toBe("更响");
      const extracted = extractPatchFromProtocol(result.value);
      expect(extracted.patch["loudness.targetLufs"]).toBe(-16);
    }
  });

  it("拒绝非法 JSON、额外字段与越权工具", () => {
    expect(parseAgentProtocol("not json").ok).toBe(false);
    expect(parseAgentProtocol(JSON.stringify({ reply: "x", extra: 1 })).ok).toBe(false);
    expect(
      parseAgentProtocol(
        JSON.stringify({
          reply: "x",
          plan: { mode: "direct", steps: [{ stepId: "s", tool: "rm_rf", args: {}, reason: "x" }] },
        }),
      ).ok,
    ).toBe(false);
  });

  it("破坏性工具必须 requiresApproval=true，direct 不得包含破坏性工具", () => {
    const noApproval = parseAgentProtocol(
      JSON.stringify({
        reply: "x",
        goal: {
          type: "loudness",
          target: { lufs: -16 },
          tolerance: {},
          constraints: [],
          measurable: true,
        },
        plan: {
          mode: "confirm",
          steps: [
            {
              stepId: "s1",
              tool: "export_audio",
              args: { artifactId: "a", format: "wav", approvalToken: "t" },
              reason: "导出",
              requiresApproval: false,
            },
          ],
        },
      }),
    );
    expect(noApproval.ok).toBe(false);
    const directDestructive = parseAgentProtocol(
      JSON.stringify({
        reply: "x",
        goal: {
          type: "loudness",
          target: { lufs: -16 },
          tolerance: {},
          constraints: [],
          measurable: true,
        },
        plan: {
          mode: "direct",
          steps: [
            {
              stepId: "s1",
              tool: "export_audio",
              args: { artifactId: "a", format: "wav", approvalToken: "t" },
              reason: "导出",
              requiresApproval: true,
            },
          ],
        },
      }),
    );
    expect(directDestructive.ok).toBe(false);
  });

  it("direct 计划必须带可度量 goal", () => {
    const result = parseAgentProtocol(
      JSON.stringify({
        reply: "x",
        plan: {
          mode: "direct",
          steps: [
            {
              stepId: "s1",
              tool: "apply_params",
              args: { params: { "eq.step": 0.5 } },
              reason: "x",
              requiresApproval: false,
            },
          ],
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join(" ")).toContain("goal");
    }
  });

  it("支持代码块包裹并拒绝未知参数键", () => {
    const wrapped = [
      "```json",
      JSON.stringify({
        reply: "x",
        goal: { type: "clarity", target: { mudDbDelta: -1 }, tolerance: {}, constraints: [], measurable: true },
        plan: {
          mode: "suggest",
          steps: [
            {
              stepId: "s1",
              tool: "apply_params",
              args: { params: { "nope.param": 1 } },
              reason: "x",
              requiresApproval: false,
            },
          ],
        },
      }),
      "```",
    ].join("\n");
    const parsed = parseAgentProtocol(wrapped);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const extracted = extractPatchFromProtocol(parsed.value);
      expect(extracted.notes.join(" ")).toContain("nope.param");
      expect(invalidParamKeys(["nope.param", "eq.step"])).toEqual(["nope.param"]);
    }
    expect(extractJsonObject('prefix {"a":1} suffix').ok).toBe(true);
    expect(isDestructiveTool("export_audio")).toBe(true);
    expect(isDestructiveTool("apply_params")).toBe(false);
  });
});
