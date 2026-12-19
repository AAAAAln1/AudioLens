/**
 * 修复类诊断规则：噪声、哼声、点击、掉音、混响、齿音、爆音与立体声/瞬态/参考/段落。
 */
import thresholds from "../../../config/diagnosis-thresholds.json";
import { finding, referenceDistance, repairOf, type DiagnosisRule } from "./rules-shared";

const NOISE_FLOOR_RULE: DiagnosisRule = (measurement) => {
  const repair = repairOf(measurement);
  if (repair.noiseFloorDb > thresholds.noiseFloorHighDbfs) {
    return finding(
      "NOISE_FLOOR_HIGH",
      "warning",
      "repairable",
      "repair.noiseFloorDb",
      repair.noiseFloorDb,
      thresholds.noiseFloorHighDbfs,
      "dBFS",
      12,
    );
  }
  return null;
};

const SNR_RULE: DiagnosisRule = (measurement) => {
  const repair = repairOf(measurement);
  if (repair.noiseFloorDb > -90 && repair.snrDb < thresholds.snrLowDb) {
    return finding("SNR_LOW", "warning", "repairable", "repair.snrDb", repair.snrDb, thresholds.snrLowDb, "dB", 12);
  }
  return null;
};

const HUM50_RULE: DiagnosisRule = (measurement) => {
  const repair = repairOf(measurement);
  if (repair.hum50Db > thresholds.humProminenceDb) {
    return finding(
      "HUM_50",
      "warning",
      "repairable",
      "repair.hum50Db",
      repair.hum50Db,
      thresholds.humProminenceDb,
      "dB",
      13,
    );
  }
  return null;
};

const HUM60_RULE: DiagnosisRule = (measurement) => {
  const repair = repairOf(measurement);
  if (repair.hum60Db > thresholds.humProminenceDb) {
    return finding(
      "HUM_60",
      "warning",
      "repairable",
      "repair.hum60Db",
      repair.hum60Db,
      thresholds.humProminenceDb,
      "dB",
      13,
    );
  }
  return null;
};

const CLICK_RULE: DiagnosisRule = (measurement) => {
  const repair = repairOf(measurement);
  if (repair.clicks.count > 0) {
    return finding(
      "CLICK_DETECTED",
      "warning",
      "repairable",
      "repair.clicks.count",
      repair.clicks.count,
      0,
      "events",
      14,
    );
  }
  return null;
};

const DROPOUT_RULE: DiagnosisRule = (measurement) => {
  const repair = repairOf(measurement);
  if (repair.dropouts.count > 0) {
    return finding(
      "DROPOUT_DETECTED",
      "warning",
      "unrepairable",
      "repair.dropouts.count",
      repair.dropouts.count,
      0,
      "events",
      14,
    );
  }
  return null;
};

const REVERB_RULE: DiagnosisRule = (measurement) => {
  const repair = repairOf(measurement);
  if (repair.reverbRatio > thresholds.reverbRatioHigh) {
    return finding(
      "REVERB_HIGH",
      "warning",
      "repairable",
      "repair.reverbRatio",
      repair.reverbRatio,
      thresholds.reverbRatioHigh,
      "ratio",
      15,
    );
  }
  return null;
};

const SIBILANCE_RULE: DiagnosisRule = (measurement) => {
  const repair = repairOf(measurement);
  if (repair.sibilanceRatio > thresholds.sibilanceRatioHigh) {
    return finding(
      "SIBILANCE_HIGH",
      "warning",
      "repairable",
      "repair.sibilanceRatio",
      repair.sibilanceRatio,
      thresholds.sibilanceRatioHigh,
      "ratio",
      16,
    );
  }
  return null;
};

const PLOSIVE_RULE: DiagnosisRule = (measurement) => {
  const repair = repairOf(measurement);
  if (repair.plosiveCount > thresholds.plosiveCountHigh) {
    return finding(
      "PLOSIVE_HIGH",
      "warning",
      "repairable",
      "repair.plosiveCount",
      repair.plosiveCount,
      thresholds.plosiveCountHigh,
      "events",
      17,
    );
  }
  return null;
};

const PHASE_COMB_RULE: DiagnosisRule = (measurement) => {
  const bands = measurement.stereoBand;
  if (measurement.channels >= 2 && bands && bands.low.correlation < 0.2 && bands.mid.correlation > 0.5) {
    return finding(
      "PHASE_COMB",
      "warning",
      "unrepairable",
      "stereoBand.low.correlation",
      bands.low.correlation,
      0.2,
      "ratio",
      18,
    );
  }
  return null;
};

const WIDTH_NARROW_RULE: DiagnosisRule = (measurement) => {
  if (measurement.sideMidDb < thresholds.widthNarrowDb) {
    return finding(
      "STEREO_WIDTH_NARROW",
      "info",
      "repairable",
      "sideMidDb",
      measurement.sideMidDb,
      thresholds.widthNarrowDb,
      "dB",
      19,
    );
  }
  return null;
};

const WIDTH_WIDE_RULE: DiagnosisRule = (measurement) => {
  if (measurement.sideMidDb > thresholds.widthWideDb) {
    return finding(
      "STEREO_WIDTH_WIDE",
      "info",
      "repairable",
      "sideMidDb",
      measurement.sideMidDb,
      thresholds.widthWideDb,
      "dB",
      19,
    );
  }
  return null;
};

const MONO_RULE: DiagnosisRule = (measurement) => {
  const monoLoss = measurement.stereoBand?.monoLossDb ?? 0;
  if (measurement.channels >= 2 && monoLoss > thresholds.monoLossDb) {
    return finding(
      "MONO_COMPATIBILITY_LOW",
      "warning",
      "repairable",
      "stereoBand.monoLossDb",
      monoLoss,
      thresholds.monoLossDb,
      "dB",
      19,
    );
  }
  return null;
};

const TRANSIENT_WEAK_RULE: DiagnosisRule = (measurement) => {
  if (measurement.rmsDb > -60 && measurement.crestDb > 0 && measurement.crestDb < thresholds.transientWeakCrestDb) {
    return finding(
      "TRANSIENT_WEAK",
      "info",
      "repairable",
      "crestDb",
      measurement.crestDb,
      thresholds.transientWeakCrestDb,
      "dB",
      20,
    );
  }
  return null;
};

const TRANSIENT_HARSH_RULE: DiagnosisRule = (measurement) => {
  if (measurement.crestDb > thresholds.transientHarshCrestDb) {
    return finding(
      "TRANSIENT_HARSH",
      "info",
      "repairable",
      "crestDb",
      measurement.crestDb,
      thresholds.transientHarshCrestDb,
      "dB",
      20,
    );
  }
  return null;
};

const SATURATION_RULE: DiagnosisRule = (measurement) => {
  if (
    measurement.rmsDb > -30 &&
    measurement.lufs > -30 &&
    measurement.crestDb > 0 &&
    measurement.crestDb < thresholds.saturationCrestDb
  ) {
    return finding(
      "SATURATION_NEEDED",
      "info",
      "repairable",
      "crestDb",
      measurement.crestDb,
      thresholds.saturationCrestDb,
      "dB",
      20,
    );
  }
  return null;
};

const REFERENCE_RULE: DiagnosisRule = (measurement) => {
  const distance = referenceDistance(measurement);
  if (distance > thresholds.referenceDistanceDb) {
    return finding(
      "REFERENCE_MISMATCH",
      "info",
      "repairable",
      "bands.deviationRmsDb",
      distance,
      thresholds.referenceDistanceDb,
      "dB",
      21,
    );
  }
  return null;
};

const SECTION_RULE: DiagnosisRule = (measurement) => {
  const range = measurement.performance.sectionEnergyRangeDb;
  if (range > thresholds.sectionEnergyRangeDb) {
    return finding(
      "SECTION_IMBALANCE",
      "info",
      "repairable",
      "performance.sectionEnergyRangeDb",
      range,
      thresholds.sectionEnergyRangeDb,
      "dB",
      22,
    );
  }
  return null;
};

/** 修复类规则集合。 */
export const REPAIR_RULES = {
  NOISE_FLOOR_HIGH: NOISE_FLOOR_RULE,
  SNR_LOW: SNR_RULE,
  HUM_50: HUM50_RULE,
  HUM_60: HUM60_RULE,
  CLICK_DETECTED: CLICK_RULE,
  DROPOUT_DETECTED: DROPOUT_RULE,
  REVERB_HIGH: REVERB_RULE,
  SIBILANCE_HIGH: SIBILANCE_RULE,
  PLOSIVE_HIGH: PLOSIVE_RULE,
  PHASE_COMB: PHASE_COMB_RULE,
  STEREO_WIDTH_NARROW: WIDTH_NARROW_RULE,
  STEREO_WIDTH_WIDE: WIDTH_WIDE_RULE,
  MONO_COMPATIBILITY_LOW: MONO_RULE,
  TRANSIENT_WEAK: TRANSIENT_WEAK_RULE,
  TRANSIENT_HARSH: TRANSIENT_HARSH_RULE,
  SATURATION_NEEDED: SATURATION_RULE,
  REFERENCE_MISMATCH: REFERENCE_RULE,
  SECTION_IMBALANCE: SECTION_RULE,
} as const satisfies Record<string, DiagnosisRule>;
