import { describe, expect, it } from "vitest";
import { createContractRequest } from "../../src/core/llm/contract";
import {
  PROMPT_VERSION,
  SYSTEM_PROMPT,
  buildMeasurementSummary,
  buildUserPrompt,
  serializeSchema,
} from "../../src/core/llm/prompt";

const request = createContractRequest("让声音更清晰一点");

describe("Prompt", () => {
  it("系统提示词包含全部固定句子", () => {
    expect(PROMPT_VERSION).toBe("v1");
    for (const line of [
      "You are an audio parameter translator.",
      "You never process audio.",
      "You never call tools.",
      "You output only one JSON object.",
      "You must not invent parameter keys.",
      "You must not output values outside the ranges in the schema.",
      "If a value is uncertain, use the schema default.",
      "Every changed parameter must include a Chinese reason.",
    ]) {
      expect(SYSTEM_PROMPT).toContain(line);
    }
  });

  it("用户提示词包含诊断、测量、意图、Schema 与输出形状", () => {
    const prompt = buildUserPrompt(request);
    expect(prompt).toContain("诊断摘要");
    expect(prompt).toContain("测量摘要");
    expect(prompt).toContain(request.intent);
    expect(prompt).toContain("参数 Schema");
    expect(prompt).toContain("输出 JSON 形状");
    expect(prompt).toContain("禁止事项");
    expect(prompt).toContain("loudness.targetLufs");
    expect(prompt).toContain('"summaryCode"');
    expect(prompt).toContain('"lufs"');
  });

  it("测量摘要排除频谱原始数组与共振列表", () => {
    const summary = buildMeasurementSummary(request.measurement);
    const text = JSON.stringify(summary);
    expect(text).not.toContain('"bands"');
    expect(text).not.toContain('"resonances"');
    expect(summary.sampleRate).toBe(48000);
    expect(Number.isFinite(summary.mudDb)).toBe(true);
  });

  it("Schema 摘要包含 60 个以上参数", () => {
    const schema = JSON.parse(serializeSchema(request.schema)) as { params: unknown[] };
    expect(schema.params.length).toBeGreaterThanOrEqual(60);
    expect(serializeSchema(request.schema)).toContain('"key":"eq.target"');
  });

  it("意图为空时给出占位说明", () => {
    const prompt = buildUserPrompt({ ...request, intent: "" });
    expect(prompt).toContain("（未提供）");
  });
});
