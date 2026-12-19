/**
 * 瞬态整形（Phase 13）：快/慢包络差驱动 attack/sustain 增益。
 */
import { AudioLensError } from "../errors";

/** 设置。 */
export interface TransientSettings {
  /** 启用。 */
  readonly enabled: boolean;
  /** 起音增益 dB。 */
  readonly attackDb: number;
  /** 延音增益 dB。 */
  readonly sustainDb: number;
  /** 灵敏度 0–1。 */
  readonly sensitivity: number;
  /** 快包络采样数。 */
  readonly fastSamples: number;
  /** 慢包络采样数。 */
  readonly slowSamples: number;
}

/** 结果。 */
export interface TransientResult {
  /** 输出。 */
  readonly samples: Float32Array[];
  /** 警告。 */
  readonly warnings: string[];
  /** 起音实际作用量 dB。 */
  readonly appliedAttackDb: number;
  /** 延音实际作用量 dB。 */
  readonly appliedSustainDb: number;
}

/**
 * 应用瞬态整形。
 *
 * @param channels 输入声道（不修改）
 * @param settings 设置
 * @param signal 中止信号
 * @returns 结果
 * @throws AudioLensError 中止
 */
export function applyTransient(
  channels: readonly Float32Array[],
  settings: TransientSettings,
  signal?: AbortSignal,
): TransientResult {
  if (!settings.enabled || (settings.attackDb === 0 && settings.sustainDb === 0)) {
    return {
      samples: channels.map((channel) => channel.slice()),
      warnings: [],
      appliedAttackDb: 0,
      appliedSustainDb: 0,
    };
  }
  const attackDb = Math.max(-6, Math.min(6, settings.attackDb));
  const sustainDb = Math.max(-6, Math.min(6, settings.sustainDb));
  const fast = Math.exp(-1 / Math.max(1, settings.fastSamples));
  const slow = Math.exp(-1 / Math.max(1, settings.slowSamples));
  const sensitivity = Math.max(0, Math.min(1, settings.sensitivity));
  let inputPeak = 0;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      inputPeak = Math.max(inputPeak, Math.abs(channel[i] ?? 0));
    }
  }
  let appliedAttackDb = 0;
  let appliedSustainDb = 0;
  let processed = channels.map((channel) => {
    const output = new Float32Array(channel.length);
    let fastEnvelope = 0;
    let slowEnvelope = 0;
    for (let i = 0; i < channel.length; i += 1) {
      if ((i & 8191) === 0 && signal?.aborted) {
        throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
      }
      const value = channel[i] ?? 0;
      const magnitude = Math.abs(value);
      fastEnvelope = magnitude > fastEnvelope ? fast * fastEnvelope + (1 - fast) * magnitude : fast * fastEnvelope;
      slowEnvelope = magnitude > slowEnvelope ? slow * slowEnvelope + (1 - slow) * magnitude : slow * slowEnvelope;
      const ratio = fastEnvelope / Math.max(slowEnvelope, 1e-6);
      const isAttack = ratio > 1 + 0.5 * (1 - sensitivity);
      const gainDb = isAttack ? attackDb : sustainDb;
      if (isAttack) {
        appliedAttackDb = attackDb;
      } else if (sustainDb !== 0) {
        appliedSustainDb = sustainDb;
      }
      output[i] = value * Math.pow(10, gainDb / 20);
    }
    return output;
  });
  let outputPeak = 0;
  for (const channel of processed) {
    for (let i = 0; i < channel.length; i += 1) {
      outputPeak = Math.max(outputPeak, Math.abs(channel[i] ?? 0));
    }
  }
  const warnings: string[] = [];
  const peakLimit = inputPeak * Math.pow(10, 1 / 20);
  if (outputPeak > peakLimit && outputPeak > 0) {
    const scale = peakLimit / outputPeak;
    processed = processed.map((channel) => {
      const scaled = new Float32Array(channel.length);
      for (let i = 0; i < channel.length; i += 1) {
        scaled[i] = (channel[i] ?? 0) * scale;
      }
      return scaled;
    });
    warnings.push("TRANSIENT_PEAK_LIMITED");
  }
  return {
    samples: processed,
    warnings,
    appliedAttackDb,
    appliedSustainDb,
  };
}
