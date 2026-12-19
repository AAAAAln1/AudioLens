import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeWav } from "../../src/core/audio/wav";
import type { DiagnosisCode, DiagnosisFinding, DiagnosisReport, Repairability } from "../../src/core/diagnose/types";
import { DIAGNOSIS_CODES } from "../../src/core/diagnose/types";
import { measure } from "../../src/core/measure/index";
import type { MeasurementResult } from "../../src/core/measure/types";
import { createDefaultState } from "../../src/core/params/defaults";
import { PARAM_KEYS, buildSchemaSummary } from "../../src/core/params/schema/index";
import { validateState } from "../../src/core/params/validate";
import { explainFinding, suggestParams, templateTranslate } from "../../src/core/llm/template";
import type { TranslationRequest } from "../../src/core/llm/types";

const measurement = measure(
  decodeWav(new Uint8Array(fs.readFileSync(path.resolve("tests/fixtures/input/classroom.wav")))).samples,
  48000,
);

/**
 * 构造发现项。
 *
 * @param code 诊断码
 * @param repairability 可修性
 * @returns 发现项
 */
function finding(
  code: DiagnosisCode,
  repairability: Repairability = "repairable",
  measuredValue = 8,
  threshold = 6,
): DiagnosisFinding {
  return {
    code,
    severity: "warning",
    repairability,
    metricName: "metric",
    measuredValue,
    threshold,
    unit: "dB",
    messageKey: `diagnosis.${code}.title`,
    suggestedOrder: 1,
  };
}

/**
 * 构造诊断报告。
 *
 * @param findings 发现项
 * @returns 报告
 */
function report(findings: DiagnosisFinding[]): DiagnosisReport {
  return {
    schemaVersion: 1,
    findings,
    repairableCount: findings.filter((item) => item.repairability === "repairable").length,
    irreversibleCount: findings.filter((item) => item.repairability === "irreversible").length,
    unrepairableCount: findings.filter((item) => item.repairability === "unrepairable").length,
    recommendedOrder: findings.map((item) => item.code),
    summaryCode: "REPAIRABLE",
  };
}

/**
 * 构造请求。
 *
 * @param findings 发现项
 * @param overrides 测量覆盖
 * @returns 请求
 */
function requestFor(findings: DiagnosisFinding[], overrides: Partial<MeasurementResult> = {}): TranslationRequest {
  return {
    diagnosis: report(findings),
    measurement: { ...measurement, ...overrides },
    intent: "让声音更清晰",
    schema: buildSchemaSummary(),
    locale: "zh-CN",
  };
}

describe("explainFinding", () => {
  it("12 个诊断码均包含实测值、阈值与单位", () => {
    for (const code of DIAGNOSIS_CODES) {
      const text = explainFinding(finding(code));
      expect(text).toContain("实测 8.00dB");
      expect(text).toContain("阈值 6.00dB");
      expect(text.length).toBeGreaterThan(10);
    }
  });
});

describe("模板参数映射", () => {
  it("TONE_MUD 降低 220–420Hz 目标", () => {
    const suggestion = suggestParams(report([finding("TONE_MUD")]), {
      ...measurement,
      mudDb: 9,
    });
    const target = suggestion.params["eq.target"] as number[];
    expect(target[6]).toBeCloseTo(-1.4);
    expect(target[7]).toBeCloseTo(-2.4);
    expect(suggestion.reasons["eq.target"]).toContain("低中频堆积");
  });

  it("TONE_HARSH 降低目标并提高去齿音", () => {
    const suggestion = suggestParams(report([finding("TONE_HARSH")]), { ...measurement, harshDb: 6 });
    const target = suggestion.params["eq.target"] as number[];
    expect(target[12]).toBeCloseTo(-2.6);
    expect(target[13]).toBeCloseTo(-3.6);
    expect(suggestion.params["deEsser.enabled"]).toBe(true);
    expect(suggestion.params["deEsser.rangeDb"]).toBe(-3);
  });

  it("TONE_LOW_NULL 提高低频最大提升", () => {
    const suggestion = suggestParams(report([finding("TONE_LOW_NULL")]), { ...measurement, lowNullDb: 5 });
    const boost = suggestion.params["eq.maxBoost"] as number[];
    expect(boost[2]).toBeCloseTo(4.5);
    expect(boost[3]).toBe(6);
  });

  it("DYNAMIC_CRUSHED 与 DYNAMIC_WIDE", () => {
    const crushed = suggestParams(report([finding("DYNAMIC_CRUSHED", "irreversible")]), measurement);
    expect(crushed.params["dynamics.maxBoostDb"]).toBe(2);
    expect(crushed.params["eq.iterations"]).toBe(3);
    expect(crushed.warnings).toContain("DYNAMIC_IRREVERSIBLE");
    const wide = suggestParams(report([finding("DYNAMIC_WIDE")]), measurement);
    expect(wide.params["dynamics.maxBoostDb"]).toBe(1);
  });

  it("削波、DC、高频切断与立体声相位", () => {
    const clipping = suggestParams(report([finding("ARTIFACT_CLIPPING", "needs_declip")]), measurement);
    expect(clipping.params["peak.declip"]).toBe(true);
    expect(clipping.params["peak.peakIterations"]).toBe(6);

    const dc = suggestParams(report([finding("ARTIFACT_DC")]), measurement);
    expect(dc.params["peak.dcRemoval"]).toBe(true);

    const hf = suggestParams(report([finding("ARTIFACT_HF_CUTOFF", "needs_bwe")]), measurement);
    expect(hf.params["eq.onlyCut"]).toBe(true);
    expect((hf.params["eq.maxBoost"] as number[])[15]).toBe(0);
    expect((hf.params["eq.maxBoost"] as number[])[16]).toBe(0);
    expect(hf.warnings).toContain("NEEDS_BWE");

    const stereo = suggestParams(report([finding("STEREO_PHASE", "irreversible")]), measurement);
    expect(stereo.params["filter.monoBelowEnabled"]).toBe(true);
    expect(stereo.params["filter.monoBelowHz"]).toBe(150);
  });

  it("不可修问题不修改参数并给出理由", () => {
    for (const code of ["PERFORMANCE_REGULAR", "SILENCE_RATIO", "DYNAMIC_OK"] as const) {
      const repairability: Repairability =
        code === "PERFORMANCE_REGULAR" || code === "SILENCE_RATIO" ? "unrepairable" : "none";
      const suggestion = suggestParams(report([finding(code, repairability)]), measurement);
      expect(Object.keys(suggestion.params)).toHaveLength(0);
      expect(suggestion.warnings.some((warning) => warning.startsWith(`NO_PARAM_CHANGE:${code}`))).toBe(true);
    }
  });
});

describe("templateTranslate", () => {
  it("返回全量参数、理由与警告，并通过校验", () => {
    const result = templateTranslate(
      requestFor([finding("TONE_MUD"), finding("ARTIFACT_CLIPPING", "needs_declip")], { mudDb: 9 }),
    );
    expect(result.mode).toBe("template");
    expect(Object.keys(result.params)).toHaveLength(PARAM_KEYS.length);
    expect(result.changedKeys).toContain("eq.target");
    expect(result.changedKeys).toContain("peak.declip");
    for (const key of result.changedKeys) {
      expect(result.reasons[key]?.length).toBeGreaterThan(0);
    }
    const state = createDefaultState();
    for (const key of result.changedKeys) {
      state[key] = { value: result.params[key], source: "derived", reason: result.reasons[key] ?? null };
    }
    expect(validateState(state).ok).toBe(true);
  });

  it("无发现时返回默认参数", () => {
    const result = templateTranslate(requestFor([]));
    expect(result.changedKeys).toHaveLength(0);
    expect(result.params["loudness.targetLufs"]).toBe(-16);
    expect(result.warnings).toEqual([]);
  });

  it("异常输入不抛异常", () => {
    const result = templateTranslate(requestFor([finding("TONE_MUD")], { mudDb: Number.NaN }));
    expect(result.mode).toBe("template");
    expect(result.schemaVersion).toBe(1);
  });
});
