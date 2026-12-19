/**
 * 基础 Declip：对不超过 64 个采样点的削波 run 做三次 Hermite 插值。
 */
import { averagePowerSpectrum } from "../dsp/bands";
import { AudioLensError } from "../errors";

const MAX_RUN = 64;

/** Declip 结果。 */
export interface DeclipResult {
  /** 处理后的声道。 */
  readonly samples: Float32Array[];
  /** 警告。 */
  readonly warnings: string[];
  /** 修复样本数。 */
  readonly repairedSamples: number;
  /** 修复前 THD（dB）。 */
  readonly thdBeforeDb: number;
  /** 修复后 THD（dB）。 */
  readonly thdAfterDb: number;
  /** THD 改善量（dB，正值表示改善）。 */
  readonly thdImprovementDb: number;
}

/**
 * 计算 THD（以平均功率谱的基频与 2–10 次谐波计算）。
 *
 * @param channels 声道
 * @returns THD dB；无法计算时返回 -120
 */
export function measureThd(channels: readonly Float32Array[]): number {
  const power = averagePowerSpectrum(channels, 4096);
  let fundamentalBin = 0;
  let fundamentalPower = 0;
  for (let k = 2; k < power.length; k += 1) {
    const value = power[k] ?? 0;
    if (value > fundamentalPower) {
      fundamentalPower = value;
      fundamentalBin = k;
    }
  }
  if (fundamentalPower <= 0 || fundamentalBin === 0) {
    return -120;
  }
  let harmonicPower = 0;
  for (let harmonic = 2; harmonic <= 10; harmonic += 1) {
    const center = Math.round(fundamentalBin * harmonic);
    for (let k = center - 1; k <= center + 1; k += 1) {
      if (k > 0 && k < power.length) {
        harmonicPower += power[k] ?? 0;
      }
    }
  }
  const ratio = harmonicPower / fundamentalPower;
  return Math.max(-120, 10 * Math.log10(Math.max(ratio, 1e-12)));
}

/**
 * 对削波 run 做三次 Hermite 插值修复。
 *
 * @param channels 输入声道（不修改）
 * @param clippingLevel 削波判定阈值
 * @param signal 中止信号
 * @returns 修复结果
 * @throws AudioLensError 中止
 */
export function declip(channels: readonly Float32Array[], clippingLevel: number, signal?: AbortSignal): DeclipResult {
  const output = channels.map((channel) => channel.slice());
  const warnings: string[] = [];
  let repairedSamples = 0;
  const thdBeforeDb = measureThd(channels);

  for (const channel of output) {
    let index = 0;
    while (index < channel.length) {
      if ((index & 4095) === 0 && signal?.aborted) {
        throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
      }
      if (Math.abs(channel[index] ?? 0) < clippingLevel) {
        index += 1;
        continue;
      }
      const start = index;
      while (index < channel.length && Math.abs(channel[index] ?? 0) >= clippingLevel) {
        index += 1;
      }
      const end = index - 1;
      const runLength = end - start + 1;
      if (runLength > MAX_RUN) {
        warnings.push("DECLIP_SKIPPED_LONG_RUN");
        continue;
      }
      if (start < 3 || end + 3 >= channel.length) {
        warnings.push("DECLIP_BOUNDARY_SKIPPED");
        continue;
      }
      const before3 = channel[start - 3] ?? 0;
      const before1 = channel[start - 1] ?? 0;
      const after1 = channel[end + 1] ?? 0;
      const after3 = channel[end + 3] ?? 0;
      const span = end + 1 - (start - 1);
      const tangent0 = (before1 - before3) / 2;
      const tangent1 = (after3 - after1) / 2;
      for (let i = start; i <= end; i += 1) {
        const t = (i - (start - 1)) / span;
        const t2 = t * t;
        const t3 = t2 * t;
        const h00 = 2 * t3 - 3 * t2 + 1;
        const h10 = t3 - 2 * t2 + t;
        const h01 = -2 * t3 + 3 * t2;
        const h11 = t3 - t2;
        const value = h00 * before1 + h10 * span * tangent0 + h01 * after1 + h11 * span * tangent1;
        channel[i] = Math.max(-1, Math.min(1, value));
        repairedSamples += 1;
      }
    }
  }

  const thdAfterDb = repairedSamples > 0 ? measureThd(output) : thdBeforeDb;
  const thdImprovementDb = repairedSamples > 0 ? thdBeforeDb - thdAfterDb : 0;
  if (repairedSamples > 0) {
    warnings.push(`DECLIP_THD_IMPROVEMENT_${thdImprovementDb.toFixed(2)}dB`);
  }
  return { samples: output, warnings, repairedSamples, thdBeforeDb, thdAfterDb, thdImprovementDb };
}
