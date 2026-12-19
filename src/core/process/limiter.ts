/**
 * 软削波与真峰值收敛。
 */
import { truePeakDbtp } from "../dsp/truepeak";
import { AudioLensError } from "../errors";

/** 软削波设置。 */
export interface SoftClipSettings {
  /** 拐点，0.1–0.9。 */
  readonly knee: number;
  /** 上限，0.5–1.0。 */
  readonly ceiling: number;
  /** 曲线类型。 */
  readonly type: "tanh" | "atan" | "cubic";
  /** 干湿比，0–1。 */
  readonly mix: number;
}

/** 峰值收敛设置。 */
export interface PeakConvergenceSettings {
  /** 目标真峰值。 */
  readonly targetTruePeakDbtp: number;
  /** 限幅余量。 */
  readonly limiterMarginDb: number;
  /** 最大轮数。 */
  readonly maxIterations: number;
  /** 软削波设置。 */
  readonly softClip: SoftClipSettings;
}

/** 单轮记录。 */
export interface PeakRoundRecord {
  /** 轮次，从 1 开始。 */
  readonly iteration: number;
  /** 该轮结束后的真峰值。 */
  readonly truePeakDbtp: number;
  /** 该轮施加的增益。 */
  readonly gainDb: number;
}

/** 峰值收敛结果。 */
export interface PeakConvergenceResult {
  /** 处理后的声道。 */
  readonly samples: Float32Array[];
  /** 轮次记录。 */
  readonly rounds: PeakRoundRecord[];
  /** 警告。 */
  readonly warnings: string[];
}

/**
 * 软削波整形函数。
 *
 * @param value 输入幅度（可超过 1）
 * @param settings 设置
 * @returns 整形后的幅度
 */
export function softClipSample(value: number, settings: SoftClipSettings): number {
  const ceiling = settings.ceiling;
  const knee = Math.min(settings.knee, ceiling - 1e-9);
  const absolute = Math.abs(value);
  const sign = value < 0 ? -1 : 1;
  let shaped = absolute;
  if (absolute > knee) {
    const t = Math.min(1, (absolute - knee) / (1 - knee));
    let curve = 0;
    if (settings.type === "tanh") {
      curve = Math.tanh(t);
    } else if (settings.type === "atan") {
      curve = Math.atan(2 * t) / Math.atan(2);
    } else {
      curve = 1 - Math.pow(1 - t, 3);
    }
    shaped = knee + (ceiling - knee) * curve;
  } else {
    shaped = absolute;
  }
  const wet = sign * shaped;
  const dry = value;
  return dry * (1 - settings.mix) + wet * settings.mix;
}

/**
 * 对全部声道应用软削波。
 *
 * @param channels 输入声道（不修改）
 * @param settings 设置
 * @param signal 中止信号
 * @returns 新声道
 * @throws AudioLensError 中止
 */
export function softClipChannels(
  channels: readonly Float32Array[],
  settings: SoftClipSettings,
  signal?: AbortSignal,
): Float32Array[] {
  return channels.map((channel) => {
    const output = new Float32Array(channel.length);
    for (let i = 0; i < channel.length; i += 1) {
      if ((i & 4095) === 0 && signal?.aborted) {
        throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
      }
      output[i] = softClipSample(channel[i] ?? 0, settings);
    }
    return output;
  });
}

/**
 * 迭代收敛真峰值。
 *
 * @param channels 输入声道（不修改）
 * @param sampleRate 采样率
 * @param settings 设置
 * @param signal 中止信号
 * @returns 收敛结果
 * @throws AudioLensError 中止
 */
export function convergeTruePeak(
  channels: readonly Float32Array[],
  sampleRate: number,
  settings: PeakConvergenceSettings,
  signal?: AbortSignal,
): PeakConvergenceResult {
  let current = channels.map((channel) => channel.slice());
  const rounds: PeakRoundRecord[] = [];
  const warnings: string[] = [];
  for (let iteration = 1; iteration <= settings.maxIterations; iteration += 1) {
    if (signal?.aborted) {
      throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
    }
    const currentTp = truePeakDbtp(current, sampleRate);
    if (!Number.isFinite(currentTp) || currentTp <= settings.targetTruePeakDbtp) {
      break;
    }
    const gainDb = settings.targetTruePeakDbtp - currentTp - settings.limiterMarginDb;
    const gain = Math.pow(10, gainDb / 20);
    current = current.map((channel) => {
      const output = new Float32Array(channel.length);
      for (let i = 0; i < channel.length; i += 1) {
        output[i] = (channel[i] ?? 0) * gain;
      }
      return output;
    });
    current = softClipChannels(current, settings.softClip, signal);
    rounds.push({ iteration, truePeakDbtp: truePeakDbtp(current, sampleRate), gainDb });
  }
  const finalTp = truePeakDbtp(current, sampleRate);
  if (Number.isFinite(finalTp) && finalTp > settings.targetTruePeakDbtp + 0.1) {
    warnings.push("PEAK_TARGET_NOT_REACHED");
  }
  return { samples: current, rounds, warnings };
}
