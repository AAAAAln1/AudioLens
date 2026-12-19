/**
 * 基础诊断规则：直流、音色、削波、动态、高频截止、演奏规律、立体声与静音。
 */
import thresholds from "../../../config/diagnosis-thresholds.json";
import type { DiagnosisSeverity } from "./types";
import { finding, type DiagnosisRule } from "./rules-shared";

const DC_RULE: DiagnosisRule = (measurement) => {
  if (measurement.dcOffset.maxAbs > thresholds.dcOffset) {
    return finding(
      "ARTIFACT_DC",
      "warning",
      "repairable",
      "dcOffset.maxAbs",
      measurement.dcOffset.maxAbs,
      thresholds.dcOffset,
      "linear",
      1,
    );
  }
  return null;
};

const MUD_RULE: DiagnosisRule = (measurement) => {
  if (measurement.mudDb > thresholds.mudDb) {
    const severity: DiagnosisSeverity = measurement.mudDb > 12 ? "critical" : "warning";
    return finding("TONE_MUD", severity, "repairable", "mudDb", measurement.mudDb, thresholds.mudDb, "dB", 2);
  }
  return null;
};

const HARSH_RULE: DiagnosisRule = (measurement) => {
  if (measurement.harshDb > thresholds.harshDb) {
    const severity: DiagnosisSeverity = measurement.harshDb > 8 ? "critical" : "warning";
    return finding("TONE_HARSH", severity, "repairable", "harshDb", measurement.harshDb, thresholds.harshDb, "dB", 3);
  }
  return null;
};

const LOW_NULL_RULE: DiagnosisRule = (measurement) => {
  if (measurement.lowNullDb > thresholds.lowNullDb) {
    return finding(
      "TONE_LOW_NULL",
      "warning",
      "repairable",
      "lowNullDb",
      measurement.lowNullDb,
      thresholds.lowNullDb,
      "dB",
      4,
    );
  }
  return null;
};

const CLIPPING_RULE: DiagnosisRule = (measurement) => {
  if (measurement.clipping.count > 0) {
    return finding(
      "ARTIFACT_CLIPPING",
      "warning",
      "needs_declip",
      "clipping.count",
      measurement.clipping.count,
      0,
      "samples",
      5,
    );
  }
  return null;
};

const CRUSHED_RULE: DiagnosisRule = (measurement) => {
  if (measurement.lra < thresholds.lraLow) {
    return finding("DYNAMIC_CRUSHED", "warning", "irreversible", "lra", measurement.lra, thresholds.lraLow, "LU", 6);
  }
  return null;
};

const DYNAMIC_OK_RULE: DiagnosisRule = (measurement) => {
  if (measurement.lra >= thresholds.lraLow && measurement.lra <= thresholds.lraHigh) {
    return finding("DYNAMIC_OK", "info", "none", "lra", measurement.lra, thresholds.lraHigh, "LU", 99);
  }
  return null;
};

const WIDE_RULE: DiagnosisRule = (measurement) => {
  if (measurement.lra > thresholds.lraHigh) {
    return finding("DYNAMIC_WIDE", "info", "repairable", "lra", measurement.lra, thresholds.lraHigh, "LU", 7);
  }
  return null;
};

const HF_CUTOFF_RULE: DiagnosisRule = (measurement) => {
  if (measurement.hfCutoffHz < thresholds.hfCutoffHz) {
    return finding(
      "ARTIFACT_HF_CUTOFF",
      "warning",
      "needs_bwe",
      "hfCutoffHz",
      measurement.hfCutoffHz,
      thresholds.hfCutoffHz,
      "Hz",
      8,
    );
  }
  return null;
};

const PERFORMANCE_RULE: DiagnosisRule = (measurement) => {
  if (measurement.performance.regularityFlag) {
    return finding("PERFORMANCE_REGULAR", "warning", "unrepairable", "performance.regularityFlag", 1, 0, "flag", 9);
  }
  return null;
};

const STEREO_RULE: DiagnosisRule = (measurement) => {
  if (measurement.channels >= 2 && measurement.correlation < thresholds.correlationMin) {
    return finding(
      "STEREO_PHASE",
      "warning",
      "unrepairable",
      "correlation",
      measurement.correlation,
      thresholds.correlationMin,
      "ratio",
      10,
    );
  }
  return null;
};

const SILENCE_RULE: DiagnosisRule = (measurement) => {
  if (measurement.silenceRatio > 0.5) {
    return finding("SILENCE_RATIO", "info", "unrepairable", "silenceRatio", measurement.silenceRatio, 0.5, "ratio", 11);
  }
  return null;
};

/** 基础规则集合。 */
export const CORE_RULES = {
  ARTIFACT_DC: DC_RULE,
  TONE_MUD: MUD_RULE,
  TONE_HARSH: HARSH_RULE,
  TONE_LOW_NULL: LOW_NULL_RULE,
  ARTIFACT_CLIPPING: CLIPPING_RULE,
  DYNAMIC_CRUSHED: CRUSHED_RULE,
  DYNAMIC_OK: DYNAMIC_OK_RULE,
  DYNAMIC_WIDE: WIDE_RULE,
  ARTIFACT_HF_CUTOFF: HF_CUTOFF_RULE,
  PERFORMANCE_REGULAR: PERFORMANCE_RULE,
  STEREO_PHASE: STEREO_RULE,
  SILENCE_RATIO: SILENCE_RULE,
} as const satisfies Record<string, DiagnosisRule>;
