import { describe, expect, it } from "vitest";
import { deriveParamsFromDiagnosis } from "../../src/core/params/auto-params";
import { createDefaultState } from "../../src/core/params/defaults";
import type { DiagnosisCode, DiagnosisFinding, DiagnosisReport } from "../../src/core/diagnose/types";
import { isParamAvailable } from "../../src/core/params/consumers";

/**
 * 构造发现。
 *
 * @param code 诊断码
 * @param repairability 可修性
 * @returns 发现
 */
function finding(
  code: DiagnosisCode,
  repairability: DiagnosisFinding["repairability"] = "repairable",
): DiagnosisFinding {
  return {
    code,
    severity: "warning",
    repairability,
    metricName: "m",
    measuredValue: 1,
    threshold: 0,
    unit: "dB",
    messageKey: code,
    suggestedOrder: 1,
  };
}

/**
 * 构造报告。
 *
 * @param findings 发现
 * @returns 报告
 */
function report(findings: DiagnosisFinding[]): DiagnosisReport {
  return {
    schemaVersion: 1,
    findings,
    repairableCount: findings.filter((entry) => entry.repairability === "repairable").length,
    irreversibleCount: 0,
    unrepairableCount: 0,
    recommendedOrder: [],
    summaryCode: findings.length > 0 ? "REPAIRABLE" : "HEALTHY",
  };
}

describe("诊断驱动批量参数", () => {
  it("按诊断码生成可解释参数，并跳过不可修项", () => {
    const derived = deriveParamsFromDiagnosis(
      report([
        finding("TONE_MUD"),
        finding("TONE_HARSH"),
        finding("NOISE_FLOOR_HIGH"),
        finding("ARTIFACT_CLIPPING", "needs_declip"),
        finding("PERFORMANCE_REGULAR", "unrepairable"),
      ]),
      createDefaultState(),
    );
    expect(derived.appliedCodes).toContain("TONE_MUD");
    expect(derived.appliedCodes).toContain("TONE_HARSH");
    expect(derived.appliedCodes).toContain("NOISE_FLOOR_HIGH");
    expect(derived.appliedCodes).not.toContain("PERFORMANCE_REGULAR");
    expect(derived.note).toContain("诊断驱动");
    expect(derived.state["eq.enabled"]?.value).toBe(true);
    expect(derived.state["deEsser.enabled"]?.value).toBe(true);
    expect(derived.state["denoise.enabled"]?.value).toBe(true);
    expect(derived.state["peak.declip"]?.value).toBe(true);
    for (const key of Object.keys(derived.state)) {
      if (derived.state[key]?.source === "derived") {
        expect(isParamAvailable(key, "product"), `派生参数必须有消费者：${key}`).toBe(true);
      }
    }
    expect(derived.state["eq.enabled"]?.reason).toContain("TONE_MUD");
  });

  it("无发现时保持基准参数不变", () => {
    const base = createDefaultState();
    const derived = deriveParamsFromDiagnosis(report([]), base);
    expect(derived.appliedCodes).toEqual([]);
    expect(derived.note).toContain("无额外修复");
    expect(derived.state["eq.step"]?.value).toBe(base["eq.step"]?.value);
  });

  it("动态与立体声诊断映射到真实消费参数", () => {
    const derived = deriveParamsFromDiagnosis(
      report([
        finding("DYNAMIC_CRUSHED", "irreversible"),
        finding("DYNAMIC_WIDE"),
        finding("STEREO_WIDTH_WIDE"),
        finding("MONO_COMPATIBILITY_LOW"),
        finding("SATURATION_NEEDED"),
      ]),
      createDefaultState(),
    );
    expect(derived.state["dynamics.maxBoostDb"]?.value).toBe(1);
    expect(derived.state["stereo.enabled"]?.value).toBe(true);
    expect(derived.state["stereo.width"]?.value).toBe(95);
    expect(derived.state["saturation.enabled"]?.value).toBe(true);
    expect(derived.appliedCodes).not.toContain("DYNAMIC_CRUSHED");
  });
});
