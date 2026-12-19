/**
 * 高级去齿音（Phase 13）：split / sidechain 两种模式。
 */
import { cascade, highPass, lowPass } from "../dsp/biquad";
import { AudioLensError } from "../errors";

/** 设置。 */
export interface DeEsserSettings {
  /** 启用。 */
  readonly enabled: boolean;
  /** 中心频率 Hz。 */
  readonly frequencyHz: number;
  /** Q。 */
  readonly q: number;
  /** 阈值 dB。 */
  readonly thresholdDb: number;
  /** 最大衰减 dB（负数）。 */
  readonly rangeDb: number;
  /** 启动采样数。 */
  readonly attackSamples: number;
  /** 释放采样数。 */
  readonly releaseSamples: number;
  /** 模式。 */
  readonly mode: "split" | "sidechain";
}

/** 结果。 */
export interface DeEsserResult {
  /** 输出。 */
  readonly samples: Float32Array[];
  /** 警告。 */
  readonly warnings: string[];
  /** 触发次数。 */
  readonly triggers: number;
  /** 最大衰减 dB。 */
  readonly maxReductionDb: number;
}

/**
 * 应用去齿音。
 *
 * @param channels 输入声道（不修改）
 * @param sampleRate 采样率
 * @param settings 设置
 * @param signal 中止信号
 * @returns 结果
 * @throws AudioLensError 中止
 */
export function applyDeEsser(
  channels: readonly Float32Array[],
  sampleRate: number,
  settings: DeEsserSettings,
  signal?: AbortSignal,
): DeEsserResult {
  if (!settings.enabled) {
    return { samples: channels.map((channel) => channel.slice()), warnings: [], triggers: 0, maxReductionDb: 0 };
  }
  const lowCut = Math.max(2000, Math.min(4000, settings.frequencyHz / 2));
  const highCut = Math.min(sampleRate / 2 - 100, Math.max(6000, settings.frequencyHz * 1.7));
  const highPassCoefficients = highPass(sampleRate, lowCut, settings.q);
  const lowPassCoefficients = lowPass(sampleRate, highCut, settings.q);
  const attack = Math.exp(-1 / Math.max(1, settings.attackSamples));
  const release = Math.exp(-1 / Math.max(1, settings.releaseSamples));
  const maxReduction = Math.min(0, settings.rangeDb);
  let triggers = 0;
  let maxSeen = 0;

  const samples = channels.map((channel) => {
    const band = cascade(channel, [highPassCoefficients, lowPassCoefficients]);
    const output = new Float32Array(channel.length);
    let envelope = 0;
    for (let i = 0; i < channel.length; i += 1) {
      if ((i & 8191) === 0 && signal?.aborted) {
        throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
      }
      const detector = Math.abs(band[i] ?? 0);
      envelope = detector > envelope ? attack * envelope + (1 - attack) * detector : release * envelope;
      const envelopeDb = 20 * Math.log10(Math.max(envelope, 1e-6));
      let reduction = 0;
      if (envelopeDb > settings.thresholdDb) {
        reduction = Math.min(Math.abs(maxReduction), (envelopeDb - settings.thresholdDb) * (1 - 1 / 3));
        triggers += 1;
        maxSeen = Math.max(maxSeen, reduction);
      }
      const gain = Math.pow(10, -reduction / 20);
      if (settings.mode === "split") {
        const bandValue = band[i] ?? 0;
        output[i] = (channel[i] ?? 0) - bandValue + bandValue * gain;
      } else {
        output[i] = (channel[i] ?? 0) * gain;
      }
    }
    return output;
  });
  const warnings = triggers > 0 ? [`DE_ESSER_MAX_${maxSeen.toFixed(2)}DB`] : [];
  return { samples, warnings, triggers, maxReductionDb: maxSeen };
}
