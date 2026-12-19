import type { ParamState } from "../params/types";
import { bool, num } from "./product-chain-helpers";

export interface LinkedEnvelope {
  readonly size: number;
  readonly gains: Float32Array;
}

export function loudnessGoal(
  params: ParamState,
  original: number,
  levels: { lufs: number; lra: number; tp: number } | null,
  reference: number | null,
) {
  if (!levels || ![levels.lufs, levels.tp, levels.lra].every(Number.isFinite) || levels.lufs <= -120) return null;
  const configured = num(params, "loudness.targetLufs", -16);
  if (reference !== null || !bool(params, "loudness.preserveInput", true)) {
    const target = reference ?? configured;
    return { target, minimum: target, fixed: true };
  }
  if (!Number.isFinite(original) || original <= -120) return null;
  const ceiling = num(params, "loudness.targetTruePeakDbtp", -1);
  const reserve = num(params, "peak.limiterMarginDb", 0.8);
  const headroom = levels.lufs + ceiling - levels.tp - reserve;
  // 动态保护只减少可选的提升量，始终以未处理的原声为下限。
  const protection = bool(params, "loudness.lraProtection", true) ? Math.max(0, levels.lra - 12) * 0.35 : 0;
  const optional = Math.min(configured, headroom, original + 3) - protection;
  return { target: Math.max(original, optional), minimum: original, fixed: false };
}

// 强修复后、软削波后的残余响度损耗最多再补偿约两倍振幅。
export const MAX_MAKEUP_DB = 6;

export function peakFrames(total: number, sampleRate: number, ceilingDb: number) {
  const size = Math.max(32, Math.round(sampleRate * 0.002));
  const peaks = new Float32Array(Math.ceil(total / size));
  const threshold = 10 ** ((ceilingDb - MAX_MAKEUP_DB - 7) / 20);
  return { size, peaks, threshold };
}

/** 用相邻帧中较低的增益约束每个插值端点，左右声道共用包络。 */
export function linkedEnvelope(
  frames: ReturnType<typeof peakFrames>,
  sampleRate: number,
  ceilingDb: number,
  makeupDb: number,
): LinkedEnvelope {
  const { size, peaks } = frames;
  const ceiling = 10 ** ((ceilingDb - 0.02) / 20);
  const makeup = 10 ** (makeupDb / 20);
  const gains = new Float32Array(peaks.length + 1);
  const attack = Math.exp(-size / (sampleRate * 0.002));
  const release = Math.exp(-size / (sampleRate * 0.035));
  let previous = makeup;
  for (let i = 0; i < gains.length; i += 1) {
    const peak = Math.max(peaks[i - 1] ?? 0, peaks[i] ?? 0);
    previous = Math.min(peak > 0 ? ceiling / peak : makeup, makeup + (previous - makeup) * release);
    gains[i] = previous;
  }
  for (let i = gains.length - 2; i >= 0; i -= 1) {
    gains[i] = Math.min(gains[i]!, makeup + (gains[i + 1]! - makeup) * attack);
  }
  return { size, gains };
}
