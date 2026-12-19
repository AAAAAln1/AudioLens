/**
 * 参考曲匹配（Phase 13）：17 段曲线、响度与宽度匹配，增益受上下限约束。
 */
import type { MeasurementResult } from "../measure/types";

/** 参考曲档案。 */
export interface ReferenceProfile {
  /** 17 段能量 dB。 */
  readonly bandsDb: readonly number[];
  /** 积分响度 LUFS。 */
  readonly lufs: number;
  /** 响度范围 LU。 */
  readonly lra: number;
  /** Side/Mid 比 dB。 */
  readonly widthDb?: number;
}

/** 设置。 */
export interface ReferenceMatchSettings {
  /** 启用。 */
  readonly enabled: boolean;
  /** 混合比例 0–1。 */
  readonly blend: number;
  /** 单段最大提升 dB。 */
  readonly maxBoostDb: number;
  /** 单段最大衰减 dB。 */
  readonly maxCutDb: number;
  /** 是否匹配响度。 */
  readonly matchLoudness: boolean;
  /** 是否匹配宽度。 */
  readonly matchWidth: boolean;
}

/** 结果。 */
export interface ReferenceMatchResult {
  /** 17 段增益 dB。 */
  readonly gains: number[];
  /** 目标 LUFS。 */
  readonly targetLufs: number;
  /** 目标宽度 dB；不匹配时为 null。 */
  readonly targetWidthDb: number | null;
  /** 警告。 */
  readonly warnings: string[];
  /** 参考指纹。 */
  readonly fingerprint: string;
}

/**
 * 计算 FNV-1a 指纹。
 *
 * @param values 数值
 * @returns 16 位十六进制
 */
function fingerprintOf(values: readonly number[]): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const value of values) {
    const rounded = Math.round(value * 100);
    const text = `${rounded};`;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= BigInt(text.charCodeAt(i));
      hash = (hash * prime) & mask;
    }
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * 计算参考匹配。
 *
 * @param current 当前测量
 * @param reference 参考档案
 * @param settings 设置
 * @returns 结果
 */
export function computeReferenceMatch(
  current: MeasurementResult,
  reference: ReferenceProfile,
  settings: ReferenceMatchSettings,
): ReferenceMatchResult {
  const warnings: string[] = [];
  const bandCount = current.bands.length;
  const gains = new Array<number>(bandCount).fill(0);
  if (reference.bandsDb.length !== bandCount) {
    warnings.push("REFERENCE_PROFILE_INCOMPATIBLE");
  } else {
    const blend = Math.max(0, Math.min(1, settings.blend));
    const maxBoost = Math.max(0, Math.min(6, settings.maxBoostDb));
    const maxCut = Math.max(0, Math.min(6, settings.maxCutDb));
    for (let i = 0; i < bandCount; i += 1) {
      const currentDb = current.bands[i]?.energyDb ?? -120;
      const referenceDb = reference.bandsDb[i] ?? currentDb;
      const gain = (referenceDb - currentDb) * blend;
      gains[i] = Math.max(-maxCut, Math.min(maxBoost, Number.isFinite(gain) ? gain : 0));
    }
  }
  let targetLufs = current.lufs;
  if (settings.matchLoudness && Number.isFinite(reference.lufs)) {
    targetLufs = Math.max(-24, Math.min(-9, reference.lufs));
  }
  const targetWidthDb =
    settings.matchWidth && typeof reference.widthDb === "number" && Number.isFinite(reference.widthDb)
      ? reference.widthDb
      : null;
  return {
    gains,
    targetLufs,
    targetWidthDb,
    warnings,
    fingerprint: fingerprintOf([...reference.bandsDb, reference.lufs, reference.lra]),
  };
}
