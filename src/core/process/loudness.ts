/**
 * 响度归一：LUFS 目标 + LRA 保护 + 真峰值收敛，最多 4 轮。
 */
import { integratedLufs, loudnessRange, truePeakDbtp } from "../dsp/loudness";
import { AudioLensError } from "../errors";
import { convergeTruePeak, softClipChannels, type PeakConvergenceSettings } from "./limiter";

/** 响度归一设置。 */
export interface LoudnessSettings {
  /** 目标 LUFS。 */
  readonly targetLufs: number;
  /** 目标真峰值。 */
  readonly targetTruePeakDbtp: number;
  /** LRA 保护。 */
  readonly lraProtection: boolean;
  /** 峰值收敛设置。 */
  readonly peak: PeakConvergenceSettings;
}

/** 单轮记录。 */
export interface LoudnessRoundRecord {
  /** 轮次，从 1 开始。 */
  readonly iteration: number;
  /** 该轮结束后的 LUFS。 */
  readonly lufs: number;
  /** 该轮结束后的真峰值。 */
  readonly truePeakDbtp: number;
  /** 该轮施加的增益。 */
  readonly gainDb: number;
}

/** 响度归一结果。 */
export interface LoudnessResult {
  /** 处理后的声道。 */
  readonly samples: Float32Array[];
  /** 轮次记录。 */
  readonly rounds: LoudnessRoundRecord[];
  /** 警告。 */
  readonly warnings: string[];
}

/**
 * 施加恒定增益。
 *
 * @param channels 声道
 * @param gain 线性增益
 * @returns 新声道
 */
function applyGain(channels: readonly Float32Array[], gain: number): Float32Array[] {
  return channels.map((channel) => {
    const output = new Float32Array(channel.length);
    for (let i = 0; i < channel.length; i += 1) {
      output[i] = (channel[i] ?? 0) * gain;
    }
    return output;
  });
}

/**
 * 执行响度归一。
 *
 * @param channels 输入声道（不修改）
 * @param sampleRate 采样率
 * @param settings 设置
 * @param signal 中止信号
 * @returns 归一结果
 * @throws AudioLensError 中止
 */
export function normalizeLoudness(
  channels: readonly Float32Array[],
  sampleRate: number,
  settings: LoudnessSettings,
  signal?: AbortSignal,
): LoudnessResult {
  let current = channels.map((channel) => channel.slice());
  const rounds: LoudnessRoundRecord[] = [];
  const warnings: string[] = [];
  const initialLra = loudnessRange(current, sampleRate);
  const protectionDb = settings.lraProtection && initialLra > 12 ? 0.35 * (initialLra - 12) : 0;
  const effectiveTarget = settings.targetLufs - protectionDb;

  for (let iteration = 1; iteration <= 4; iteration += 1) {
    if (signal?.aborted) {
      throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
    }
    const lufs = integratedLufs(current, sampleRate);
    if (!Number.isFinite(lufs)) {
      warnings.push("LOUDNESS_SILENCE");
      break;
    }
    const error = effectiveTarget - lufs;
    const gainDb = Math.abs(error) > 0.05 ? error : 0;
    if (gainDb !== 0) {
      current = applyGain(current, Math.pow(10, gainDb / 20));
    }
    let peak = truePeakDbtp(current, sampleRate);
    if (Number.isFinite(peak) && peak > settings.targetTruePeakDbtp) {
      const clipped = softClipChannels(current, settings.peak.softClip, signal);
      const converged = convergeTruePeak(clipped, sampleRate, settings.peak, signal);
      current = converged.samples;
      peak = truePeakDbtp(current, sampleRate);
      warnings.push(...converged.warnings);
    }
    const finalLufs = integratedLufs(current, sampleRate);
    rounds.push({ iteration, lufs: finalLufs, truePeakDbtp: peak, gainDb });
    if (Math.abs(finalLufs - effectiveTarget) <= 0.05) {
      break;
    }
    if (iteration === 4) {
      warnings.push("LOUDNESS_TARGET_NOT_REACHED");
    }
  }
  return { samples: current, rounds, warnings: Array.from(new Set(warnings)) };
}
