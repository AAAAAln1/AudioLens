/**
 * 高级 Declip（Phase 13）：cubic 插值与 AR 预测，长 run 跳过。
 */
import { AudioLensError } from "../errors";

/** 设置。 */
export interface DeclipAdvancedSettings {
  /** 模式。 */
  readonly mode: "cubic" | "ar";
  /** 最长修复 run。 */
  readonly maxRun: number;
  /** AR 阶数。 */
  readonly arOrder: number;
  /** 修复混合 0–1。 */
  readonly blend: number;
  /** 削波阈值。 */
  readonly clippingLevel: number;
}

/** 结果。 */
export interface DeclipAdvancedResult {
  /** 输出。 */
  readonly samples: Float32Array[];
  /** 警告。 */
  readonly warnings: string[];
  /** 修复样本数。 */
  readonly repairedSamples: number;
  /** THD 改善估计 dB。 */
  readonly thdImprovementDb: number;
}

/**
 * 计算二阶差分能量。
 *
 * @param data 数据
 * @param start 起始
 * @param end 结束
 * @returns 能量
 */
function secondDifferenceEnergy(data: Float32Array, start: number, end: number): number {
  let sum = 0;
  for (let i = Math.max(1, start); i < Math.min(data.length - 1, end); i += 1) {
    const value = (data[i + 1] ?? 0) - 2 * (data[i] ?? 0) + (data[i - 1] ?? 0);
    sum += value * value;
  }
  return sum;
}

/**
 * Levinson-Durbin 求 AR 系数。
 *
 * @param autocorrelation 自相关 r[0..p]
 * @param order 阶数
 * @returns AR 系数（不含 1）
 */
function levinson(autocorrelation: readonly number[], order: number): number[] {
  const coefficients = new Array<number>(order).fill(0);
  if ((autocorrelation[0] ?? 0) <= 1e-12) {
    return coefficients;
  }
  let error = autocorrelation[0] ?? 0;
  const a: number[][] = Array.from({ length: order + 1 }, () => new Array<number>(order + 1).fill(0));
  for (let m = 1; m <= order; m += 1) {
    const current = a[m];
    const previous = a[m - 1];
    if (!current || !previous) {
      break;
    }
    let reflection = autocorrelation[m] ?? 0;
    for (let i = 1; i < m; i += 1) {
      reflection -= (previous[i] ?? 0) * (autocorrelation[m - i] ?? 0);
    }
    reflection = error > 0 ? reflection / error : 0;
    current[m] = reflection;
    for (let i = 1; i < m; i += 1) {
      current[i] = (previous[i] ?? 0) - reflection * (previous[m - i] ?? 0);
    }
    error *= 1 - reflection * reflection;
    if (error <= 0) {
      break;
    }
  }
  const last = a[order];
  if (last) {
    for (let i = 0; i < order; i += 1) {
      coefficients[i] = last[i + 1] ?? 0;
    }
  }
  return coefficients;
}

/**
 * 用 AR 系数向前预测一个样本。
 *
 * @param data 数据
 * @param index 当前索引
 * @param coefficients AR 系数
 * @returns 预测值
 */
function predict(data: Float32Array, index: number, coefficients: readonly number[]): number {
  let value = 0;
  for (let i = 0; i < coefficients.length; i += 1) {
    value += (coefficients[i] ?? 0) * (data[index - 1 - i] ?? 0);
  }
  return value;
}

/**
 * 应用高级 Declip。
 *
 * @param channels 输入声道（不修改）
 * @param settings 设置
 * @param signal 中止信号
 * @returns 结果
 * @throws AudioLensError 中止
 */
export function declipAdvanced(
  channels: readonly Float32Array[],
  settings: DeclipAdvancedSettings,
  signal?: AbortSignal,
): DeclipAdvancedResult {
  const threshold = Math.max(0.5, Math.min(1, settings.clippingLevel));
  const maxRun = Math.max(16, Math.min(256, Math.round(settings.maxRun)));
  const order = Math.max(2, Math.min(16, Math.round(settings.arOrder)));
  const blend = Math.max(0, Math.min(1, settings.blend));
  const warnings: string[] = [];
  let repairedSamples = 0;
  let energyBefore = 0;
  let energyAfter = 0;

  const samples = channels.map((channel) => {
    const output = channel.slice();
    let index = 0;
    while (index < output.length) {
      if ((index & 65535) === 0 && signal?.aborted) {
        throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
      }
      if (Math.abs(output[index] ?? 0) < threshold) {
        index += 1;
        continue;
      }
      const runStart = index;
      while (index < output.length && Math.abs(output[index] ?? 0) >= threshold) {
        index += 1;
      }
      const runEnd = index;
      const run = runEnd - runStart;
      if (run > maxRun) {
        warnings.push("DECLIP_SKIPPED_LONG_RUN");
        continue;
      }
      energyBefore += secondDifferenceEnergy(output, runStart - 64, runEnd + 64);
      const before = runStart > 0 ? (output[runStart - 1] ?? 0) : 0;
      const after = runEnd < output.length ? (output[runEnd] ?? 0) : before;
      let coefficients: number[] = [];
      if (settings.mode === "ar") {
        const autocorrelation = new Array<number>(order + 1).fill(0);
        const start = Math.max(0, runStart - order * 4);
        for (let lag = 0; lag <= order; lag += 1) {
          let sum = 0;
          for (let i = start; i + lag < runStart; i += 1) {
            sum += (output[i] ?? 0) * (output[i + lag] ?? 0);
          }
          autocorrelation[lag] = sum;
        }
        coefficients = levinson(autocorrelation, order);
      }
      for (let i = 0; i < run; i += 1) {
        const t = run > 1 ? (i + 0.5) / run : 0.5;
        const cubic = before * (1 - t) + after * t + 0.15 * Math.sin(Math.PI * t) * (after - before);
        const predicted = settings.mode === "ar" ? predict(output, runStart + i, coefficients) : cubic;
        const target = settings.mode === "ar" ? cubic * 0.3 + predicted * 0.7 : cubic;
        const original = output[runStart + i] ?? 0;
        output[runStart + i] = Math.max(-0.999999, Math.min(0.999999, original * (1 - blend) + target * blend));
      }
      repairedSamples += run;
      energyAfter += secondDifferenceEnergy(output, runStart - 64, runEnd + 64);
    }
    return output;
  });
  const thdImprovementDb =
    energyAfter > 0 && energyBefore > 0 ? Math.max(0, Math.min(60, 10 * Math.log10(energyBefore / energyAfter))) : 0;
  if (repairedSamples > 0) {
    warnings.push(`DECLIP_REPAIRED_${repairedSamples}`);
  }
  return {
    samples,
    warnings: Array.from(new Set(warnings)),
    repairedSamples,
    thdImprovementDb,
  };
}
