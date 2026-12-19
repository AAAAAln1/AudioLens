/**
 * 动态 EQ（Phase 13）：每 band 带通检测 + 峰值滤波器逐采样增益。
 *
 * 修复要点：旧实现用 0 dB 峰值滤波器提取“带内分量”，而 0 dB 峰值滤波器
 * 在数学上恒等于直通，导致衰减作用于全频带（相邻频段被相位干涉抬升），
 * 动态 EQ 退化为宽带压缩器。现在改为：
 * 1. 侧链频率处的带通滤波器只负责检测带内电平；
 * 2. 信号路径使用峰值滤波器，按包络逐采样计算负增益系数；
 * 3. 未触发时输出与输入逐位一致，触发时只衰减目标频段，不会抬升相邻频段。
 */
import { bandPass, peakingTerms } from "../dsp/biquad";
import { AudioLensError } from "../errors";

/** 单 band 设置。 */
export interface DynamicEqBandSettings {
  /** 中心频率 Hz。 */
  readonly frequencyHz: number;
  /** Q。 */
  readonly q: number;
  /** 阈值 dB。 */
  readonly thresholdDb: number;
  /** 压缩比。 */
  readonly ratio: number;
  /** 最大衰减 dB（负数）。 */
  readonly rangeDb: number;
  /** 启动采样数。 */
  readonly attackSamples: number;
  /** 释放采样数。 */
  readonly releaseSamples: number;
  /** 侧链检测频率 Hz。 */
  readonly sidechainHz: number;
}

/** 动态 EQ 设置。 */
export interface DynamicEqSettings {
  /** 是否启用。 */
  readonly enabled: boolean;
  /** band 列表（已按 bandCount 截断）。 */
  readonly bands: readonly DynamicEqBandSettings[];
}

/** 单 band 统计。 */
export interface DynamicEqBandStat {
  /** band 序号（1 起）。 */
  readonly band: number;
  /** 最大衰减 dB。 */
  readonly maxReductionDb: number;
  /** 触发次数。 */
  readonly triggers: number;
}

/** 结果。 */
export interface DynamicEqResult {
  /** 输出声道。 */
  readonly samples: Float32Array[];
  /** 警告。 */
  readonly warnings: string[];
  /** band 统计。 */
  readonly stats: DynamicEqBandStat[];
}

/**
 * 把频率限制在奈奎斯特范围内。
 *
 * @param frequency 频率
 * @param sampleRate 采样率
 * @returns 安全频率
 */
function safeFrequency(frequency: number, sampleRate: number): number {
  return Math.max(20, Math.min(frequency, sampleRate / 2 - 100));
}

/**
 * 应用动态 EQ。
 *
 * @param channels 输入声道（不修改）
 * @param sampleRate 采样率
 * @param settings 设置
 * @param signal 中止信号
 * @returns 结果
 * @throws AudioLensError 中止
 */
export function applyDynamicEq(
  channels: readonly Float32Array[],
  sampleRate: number,
  settings: DynamicEqSettings,
  signal?: AbortSignal,
): DynamicEqResult {
  if (!settings.enabled || settings.bands.length === 0) {
    return { samples: channels.map((channel) => channel.slice()), warnings: [], stats: [] };
  }
  let working = channels.map((channel) => channel.slice());
  const stats: DynamicEqBandStat[] = [];
  let bandIndex = 0;
  for (const band of settings.bands) {
    bandIndex += 1;
    const detectorCoefficients = bandPass(sampleRate, safeFrequency(band.sidechainHz, sampleRate), band.q);
    const { alpha, negTwoCos } = peakingTerms(sampleRate, safeFrequency(band.frequencyHz, sampleRate), band.q);
    const attack = Math.exp(-1 / Math.max(1, band.attackSamples));
    const release = Math.exp(-1 / Math.max(1, band.releaseSamples));
    const maxReduction = Math.min(0, band.rangeDb);
    let maxSeen = 0;
    let triggers = 0;
    working = working.map((channel) => {
      const output = new Float32Array(channel.length);
      // 检测带通状态（Direct Form II Transposed）。
      let d1 = 0;
      let d2 = 0;
      // 信号峰值滤波器状态。
      let s1 = 0;
      let s2 = 0;
      let envelope = 0;
      for (let i = 0; i < channel.length; i += 1) {
        if ((i & 8191) === 0 && signal?.aborted) {
          throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
        }
        const x0 = channel[i] ?? 0;
        const d0 = detectorCoefficients.b0 * x0 + d1;
        d1 = detectorCoefficients.b1 * x0 - detectorCoefficients.a1 * d0 + d2;
        d2 = detectorCoefficients.b2 * x0 - detectorCoefficients.a2 * d0;
        const detector = Math.abs(Math.fround(d0));
        envelope = detector > envelope ? attack * envelope + (1 - attack) * detector : release * envelope;
        const envelopeDb = 20 * Math.log10(Math.max(envelope, 1e-6));
        let reduction = 0;
        if (envelopeDb > band.thresholdDb) {
          reduction = Math.min(
            Math.abs(maxReduction),
            (envelopeDb - band.thresholdDb) * (1 - 1 / Math.max(1, band.ratio)),
          );
          triggers += 1;
          maxSeen = Math.max(maxSeen, reduction);
        }
        if (reduction > 0) {
          // 峰值滤波器负增益：a = 10^(gainDb/40)，gainDb = -reduction。
          const a = Math.pow(10, -reduction / 40);
          const inv = 1 / (1 + alpha / a);
          const b0 = (1 + alpha * a) * inv;
          const b1 = negTwoCos * inv;
          const b2 = (1 - alpha * a) * inv;
          const a1 = negTwoCos * inv;
          const a2 = (1 - alpha / a) * inv;
          const y0 = b0 * x0 + s1;
          s1 = b1 * x0 - a1 * y0 + s2;
          s2 = b2 * x0 - a2 * y0;
          output[i] = Math.fround(y0);
        } else {
          // 0 dB 峰值滤波器恒等于直通；状态保持为零，逐位直通。
          output[i] = x0;
          s1 = 0;
          s2 = 0;
        }
      }
      return output;
    });
    stats.push({ band: bandIndex, maxReductionDb: maxSeen, triggers });
  }
  const warnings = stats
    .filter((stat) => stat.triggers > 0)
    .map((stat) => `DYNAMIC_EQ_BAND${stat.band}_MAX_${stat.maxReductionDb.toFixed(2)}DB`);
  return { samples: working, warnings, stats };
}
