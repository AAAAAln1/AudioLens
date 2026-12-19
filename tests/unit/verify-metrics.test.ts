import { describe, expect, it } from "vitest";
import type { MeasurementResult } from "../../src/core/measure/types";
import { buildVerifyReport } from "../../src/core/verify/metrics-diff";

/** 构造测量结果。 */
function measurement(overrides: Partial<MeasurementResult> = {}): MeasurementResult {
  return {
    schemaVersion: 1,
    sampleRate: 48000,
    channels: 2,
    samplesPerChannel: 48000,
    peakDb: -6,
    rmsDb: -20,
    crestDb: 14,
    lufs: -16,
    lra: 10,
    truePeakDbtp: -1.1,
    clipping: { count: 0, longestRun: 0, ratio: 0 },
    dcOffset: { left: 0, right: 0, maxAbs: 0 },
    correlation: 0.9,
    sideMidDb: -20,
    silenceRatio: 0,
    bands: [],
    mudDb: 3,
    harshDb: 2,
    lowNullDb: 0,
    hfCutoffHz: 20000,
    resonances: [],
    performance: { onsetCount: 10, intervalCv: 0.2, sectionEnergyRangeDb: 3, regularityFlag: false },
    repair: {
      noiseFloorDb: -80,
      snrDb: 60,
      hum50Db: 0,
      hum60Db: 0,
      clicks: { count: 0, positions: [] },
      dropouts: { count: 0, positions: [] },
      reverbRatio: 0,
      sibilanceRatio: 0,
      plosiveCount: 0,
    },
    stereoBand: {
      low: { correlation: 0.9, widthDb: -20, monoLossDb: 0, phaseRisk: false },
      mid: { correlation: 0.9, widthDb: -20, monoLossDb: 0, phaseRisk: false },
      high: { correlation: 0.9, widthDb: -20, monoLossDb: 0, phaseRisk: false },
      monoLossDb: 0,
    },
    ...overrides,
  };
}

const OPTIONS = { targetLufs: -16, targetTruePeakDbtp: -1 };

/** 取指标状态。 */
function status(report: ReturnType<typeof buildVerifyReport>, key: string): string {
  return report.metrics.find((item) => item.key === key)?.status ?? "missing";
}

describe("指标变化", () => {
  it("7 项指标全部存在，字段完整，delta 正确", () => {
    const report = buildVerifyReport(measurement(), measurement({ mudDb: 2.5 }), OPTIONS);
    expect(report.schemaVersion).toBe(1);
    expect(report.metrics.map((item) => item.key)).toEqual([
      "lufs",
      "lra",
      "truePeak",
      "mud",
      "harsh",
      "hfCutoff",
      "correlation",
    ]);
    for (const item of report.metrics) {
      expect(item.label.length).toBeGreaterThan(0);
      expect(item.unit.length).toBeGreaterThan(0);
      expect(item.delta).toBe(item.after - item.before);
      expect(["pass", "warn", "fail"]).toContain(item.status);
      expect(["lower", "higher", "target"]).toContain(item.direction);
    }
    const mud = report.metrics.find((item) => item.key === "mud");
    expect(mud?.delta).toBeCloseTo(-0.5, 10);
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });

  it("全部通过时 overallStatus=pass，等响度增益正确", () => {
    const before = measurement({ lufs: -18 });
    const after = measurement({ lufs: -16, mudDb: 1, harshDb: 1, truePeakDbtp: -1.1, lra: 10 });
    const report = buildVerifyReport(before, after, OPTIONS);
    expect(report.loudnessMatchGainDb).toBe(-2);
    expect(report.overallStatus).toBe("pass");
  });

  it("LUFS：≤0.3 pass，≤0.6 warn，否则 fail", () => {
    expect(status(buildVerifyReport(measurement(), measurement({ lufs: -16.2 }), OPTIONS), "lufs")).toBe("pass");
    expect(status(buildVerifyReport(measurement(), measurement({ lufs: -16.5 }), OPTIONS), "lufs")).toBe("warn");
    expect(status(buildVerifyReport(measurement(), measurement({ lufs: -18 }), OPTIONS), "lufs")).toBe("fail");
  });

  it("LRA：保持 pass，轻微下降 warn，大幅下降 fail，原值 <6 为 warn", () => {
    expect(status(buildVerifyReport(measurement({ lra: 10 }), measurement({ lra: 10.5 }), OPTIONS), "lra")).toBe(
      "pass",
    );
    expect(status(buildVerifyReport(measurement({ lra: 10 }), measurement({ lra: 9.5 }), OPTIONS), "lra")).toBe("warn");
    expect(status(buildVerifyReport(measurement({ lra: 10 }), measurement({ lra: 8 }), OPTIONS), "lra")).toBe("fail");
    expect(status(buildVerifyReport(measurement({ lra: 5 }), measurement({ lra: 5 }), OPTIONS), "lra")).toBe("warn");
  });

  it("真峰值：≤target+0.1 pass，≤target+0.5 warn，否则 fail", () => {
    const base = measurement();
    expect(status(buildVerifyReport(base, measurement({ truePeakDbtp: -1.0 }), OPTIONS), "truePeak")).toBe("pass");
    expect(status(buildVerifyReport(base, measurement({ truePeakDbtp: -0.7 }), OPTIONS), "truePeak")).toBe("warn");
    expect(status(buildVerifyReport(base, measurement({ truePeakDbtp: -0.3 }), OPTIONS), "truePeak")).toBe("fail");
  });

  it("Mud/Harsh：下降 pass，上升 ≤0.5 warn，更高 fail", () => {
    for (const key of ["mud", "harsh"]) {
      const before = measurement({ mudDb: 5, harshDb: 5 });
      expect(status(buildVerifyReport(before, measurement({ mudDb: 4, harshDb: 4 }), OPTIONS), key)).toBe("pass");
      expect(status(buildVerifyReport(before, measurement({ mudDb: 5.4, harshDb: 5.4 }), OPTIONS), key)).toBe("warn");
      expect(status(buildVerifyReport(before, measurement({ mudDb: 6, harshDb: 6 }), OPTIONS), key)).toBe("fail");
    }
  });

  it("高频上限：不下降 pass，下降 warn", () => {
    const base = measurement({ hfCutoffHz: 18000 });
    expect(status(buildVerifyReport(base, measurement({ hfCutoffHz: 19000 }), OPTIONS), "hfCutoff")).toBe("pass");
    expect(status(buildVerifyReport(base, measurement({ hfCutoffHz: 17000 }), OPTIONS), "hfCutoff")).toBe("warn");
  });

  it("相关性：≥before-0.05 pass，≥before-0.15 warn，否则 fail", () => {
    const base = measurement({ correlation: 0.9 });
    expect(status(buildVerifyReport(base, measurement({ correlation: 0.86 }), OPTIONS), "correlation")).toBe("pass");
    expect(status(buildVerifyReport(base, measurement({ correlation: 0.8 }), OPTIONS), "correlation")).toBe("warn");
    expect(status(buildVerifyReport(base, measurement({ correlation: 0.6 }), OPTIONS), "correlation")).toBe("fail");
  });

  it("NaN 输入判定为 fail", () => {
    const report = buildVerifyReport(measurement(), measurement({ mudDb: Number.NaN }), OPTIONS);
    expect(status(report, "mud")).toBe("fail");
    expect(report.overallStatus).toBe("fail");
  });

  it("overallStatus：任一 fail → fail，任一 warn → warn，全部 pass → pass", () => {
    const allPass = buildVerifyReport(measurement(), measurement({ mudDb: 2, harshDb: 1 }), OPTIONS);
    expect(allPass.overallStatus).toBe("pass");
    const withWarn = buildVerifyReport(measurement({ lra: 5 }), measurement({ lra: 5 }), OPTIONS);
    expect(withWarn.overallStatus).toBe("warn");
    const withFail = buildVerifyReport(measurement(), measurement({ truePeakDbtp: 0 }), OPTIONS);
    expect(withFail.overallStatus).toBe("fail");
  });
});
