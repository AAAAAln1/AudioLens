/**
 * Agent LLM 桥接：上下文摘要、提示构造、补丁提取与只读工具描述。
 */
import { describe, expect, it } from "vitest";
import {
  buildAgentMessages,
  buildSystemPrompt,
  buildUserPrompt,
  collectActiveParams,
  describeReadOnlyTool,
  extractPatchFromProtocol,
  invalidParamKeys,
  isDestructiveTool,
  summarizeMeasurement,
  type AgentContextSummary,
  type ToolHostSnapshot,
} from "../../../src/core/agent/llm-bridge";
import type { AgentProtocolResponse } from "../../../src/core/agent/protocol";
import { AGENT_DEFAULTS } from "../../../src/core/llm/limits";
import { createDefaultState } from "../../../src/core/params/defaults";
import { setValue } from "../../../src/core/params/store";
import { measurementFixture } from "./measurement-fixture";

/**
 * 构造上下文。
 *
 * @param overrides 覆盖
 * @returns 上下文
 */
function context(overrides: Partial<AgentContextSummary> = {}): AgentContextSummary {
  return {
    fileName: "voice.wav",
    audioInfo: "48000 Hz · 2 声道 · 48000 采样",
    summaryCode: "OK",
    codes: ["TONE_MUD"],
    metrics: { lufs: -16 },
    activeParams: {},
    selection: null,
    ...overrides,
  };
}

/**
 * 构造宿主快照。
 *
 * @param overrides 覆盖
 * @returns 快照
 */
function snapshot(overrides: Partial<ToolHostSnapshot> = {}): ToolHostSnapshot {
  return {
    fileName: "voice.wav",
    audioInfo: "48000 Hz · 2 声道",
    metrics: { lufs: -16, truePeakDbtp: -1.2 },
    summaryCode: "OK",
    codes: ["TONE_MUD"],
    paramCount: 64,
    evaluation: "partial（置信度 60%）",
    ...overrides,
  };
}

describe("提示构造", () => {
  it.each([1, 9, 128])("第五个参数将当前预算 %i 写入系统提示", (limit) => {
    const [system] = buildAgentMessages(context(), "更响", [], null, limit);
    expect(system?.content).toContain(`steps 为 1–${limit} 个对象`);
    expect(system?.content).toContain("stepId 必须唯一");
  });

  it("未传或无效的提示预算回退到共享默认值", () => {
    for (const limit of [undefined, 0, 1.5, 129, NaN]) {
      expect(buildSystemPrompt(limit)).toContain(`steps 为 1–${AGENT_DEFAULTS.maxToolCalls} 个对象`);
    }
  });

  it("系统提示包含协议与禁止项", () => {
    const prompt = buildSystemPrompt();
    expect(prompt).toContain("只输出 JSON");
    expect(prompt).toContain("禁止输出音频数据");
    expect(prompt).toContain("requiresApproval");
  });

  it("消息列表为 system + user，包含选区与有效键", () => {
    const messages = buildAgentMessages(context({ selection: { startSample: 0, endSample: 4800 } }), "更响", [
      "loudness.targetLufs",
    ]);
    expect(messages).toHaveLength(2);
    expect(messages[0]?.role).toBe("system");
    const user = messages[1]?.content ?? "";
    expect(user).toContain("更响");
    expect(user).toContain("voice.wav");
    expect(user).toContain("0–4800 采样");
    expect(user).toContain("loudness.targetLufs");
  });

  it("无选区与未导入文件时给出占位说明", () => {
    const prompt = buildUserPrompt(context({ fileName: null, audioInfo: null, selection: null }), "更响", []);
    expect(prompt).toContain("选区：无");
    expect(prompt).toContain("文件：未导入");
    expect(prompt).toContain("音频：未知");
    expect(prompt).toContain("有效参数键：");
  });
});

describe("参数摘要", () => {
  it("collectActiveParams 跳过默认来源并限制数量", () => {
    let params = createDefaultState();
    params = setValue(params, "loudness.targetLufs", -14);
    params = setValue(params, "eq.step", 0.9);
    const active = collectActiveParams(params);
    expect(active["loudness.targetLufs"]).toBe(-14);
    expect(Object.keys(active).length).toBeLessThanOrEqual(24);
    const limited = collectActiveParams(params, 1);
    expect(Object.keys(limited)).toHaveLength(1);
  });

  it("summarizeMeasurement 保留两位小数，非有限值回退 -120", () => {
    const summary = summarizeMeasurement(measurementFixture({ lufs: -16.12345, lra: Number.NaN }));
    expect(summary["lufs"]).toBe(-16.12);
    expect(summary["lra"]).toBe(-120);
  });
});

describe("补丁提取", () => {
  /**
   * 构造协议响应。
   *
   * @param steps 步骤
   * @returns 响应
   */
  function response(steps: readonly { tool: string; args: Record<string, unknown> }[]): AgentProtocolResponse {
    return {
      reply: "x",
      goal: null,
      plan: {
        mode: "direct",
        steps: steps.map((entry, index) => ({
          stepId: `s${index + 1}`,
          tool: entry.tool,
          args: entry.args,
          reason: "x",
          requiresApproval: false,
        })),
      },
    };
  }

  it("合并非空 params 对象，忽略非对象与未知参数", () => {
    const extracted = extractPatchFromProtocol(
      response([
        { tool: "apply_params", args: { params: { "eq.step": 0.9, "nope.param": 1 } } },
        { tool: "apply_params", args: { params: [1, 2] } },
        { tool: "rollback_params", args: { params: { "eq.step": 0.1 } } },
      ]),
    );
    expect(extracted.patch).toEqual({ "eq.step": 0.9 });
    expect(extracted.notes.join(" ")).toContain("nope.param");
    expect(extracted.notes.join(" ")).toContain("不是对象");
    expect(invalidParamKeys(["eq.step", "nope.param"])).toEqual(["nope.param"]);
    expect(isDestructiveTool("export_audio")).toBe(true);
    expect(isDestructiveTool("apply_params")).toBe(false);
  });
});

describe("只读工具描述", () => {
  it("inspect_file / measure_audio / diagnose_audio / get_param_schema", () => {
    expect(describeReadOnlyTool("inspect_file", {}, snapshot()).ok).toBe(true);
    expect(describeReadOnlyTool("inspect_file", {}, snapshot({ fileName: null, audioInfo: null }))).toMatchObject({
      ok: true,
    });
    expect(describeReadOnlyTool("measure_audio", {}, snapshot()).ok).toBe(true);
    expect(describeReadOnlyTool("measure_audio", {}, snapshot({ metrics: null })).ok).toBe(false);
    expect(describeReadOnlyTool("diagnose_audio", {}, snapshot()).ok).toBe(true);
    expect(describeReadOnlyTool("diagnose_audio", {}, snapshot({ summaryCode: null })).ok).toBe(false);
    const schema = describeReadOnlyTool("get_param_schema", {}, snapshot());
    expect(schema.ok && schema.summary).toContain("64");
  });

  it("explain_parameter 校验参数键", () => {
    const ok = describeReadOnlyTool("explain_parameter", { paramKey: "eq.step" }, snapshot());
    expect(ok.ok && ok.summary).toContain("eq.step");
    expect(describeReadOnlyTool("explain_parameter", { paramKey: "nope" }, snapshot()).ok).toBe(false);
  });

  it("评估类工具依赖最近评估，未接入工具明确失败", () => {
    for (const tool of ["evaluate_goal", "evaluate_result", "compare_metrics"]) {
      expect(describeReadOnlyTool(tool, {}, snapshot()).ok).toBe(true);
      expect(describeReadOnlyTool(tool, {}, snapshot({ evaluation: null })).ok).toBe(false);
    }
    expect(describeReadOnlyTool("list_workspace", {}, snapshot()).ok).toBe(false);
    expect(describeReadOnlyTool("apply_params", {}, snapshot()).ok).toBe(false);
  });
});
