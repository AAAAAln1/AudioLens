import { describe, expect, it } from "vitest";
import referenceCurve from "../../config/reference-curve.json";
import { bandDeviationDb } from "../../src/core/dsp/bands";
import { applyBandGainDb, buildGainCurve, closedLoopEq, type EqSettings } from "../../src/core/process/eq";

const SAMPLE_RATE = 48000;
const TARGET = Float64Array.from(referenceCurve.targetDb);
const EDGES = referenceCurve.bandEdgesHz;
const WIDTHS = Array.from({ length: 17 }, (_, index) => (EDGES[index + 1] ?? 20000) - (EDGES[index] ?? 20));

/** 确定性白噪声。 */
function noise(seconds: number, seed = 4242): Float32Array {
  const length = Math.floor(seconds * SAMPLE_RATE);
  const output = new Float32Array(length);
  let x = seed >>> 0 || 1;
  let y = 362436069;
  let z = 521288629;
  let w = 88675123;
  for (let i = 0; i < length; i += 1) {
    const t = (x ^ (x << 11)) >>> 0;
    x = y;
    y = z;
    z = w;
    w = (w ^ (w >>> 19) ^ (t ^ (t >>> 8))) >>> 0;
    output[i] = (w / 4294967296 - 0.5) * 0.2;
  }
  return output;
}

/** 用带宽预补偿把白噪声塑形成指定 17 段曲线。 */
function precompensated(curve: readonly number[], seconds = 1, seed = 4242): Float32Array[] {
  const pre = curve.map((value, index) => value - 10 * Math.log10(WIDTHS[index] ?? 1));
  return applyBandGainDb([noise(seconds, seed)], SAMPLE_RATE, 4096, pre, 0);
}

/** 迭代塑形，使实测曲线收敛到指定曲线。 */
function matchCurve(curve: readonly number[], seed = 4242): Float32Array {
  let channels = [noise(1, seed)];
  for (let pass = 0; pass < 120; pass += 1) {
    const measured = bandDeviationDb(channels, SAMPLE_RATE, Float64Array.from(curve), 4096);
    let maxError = 0;
    const errors: number[] = [];
    for (let i = 0; i < 17; i += 1) {
      const error = (curve[i] ?? 0) - (measured[i] ?? 0);
      errors.push(Math.max(-10, Math.min(10, error * 0.6)));
      maxError = Math.max(maxError, Math.abs(error));
    }
    if (maxError < 0.05) {
      break;
    }
    channels = applyBandGainDb(channels, SAMPLE_RATE, 4096, errors, 0);
  }
  return channels[0] ?? new Float32Array(0);
}

/** 默认 EQ 设置。 */
function settings(overrides: Partial<EqSettings> = {}): EqSettings {
  return {
    fftSize: 4096,
    iterations: 2,
    step: 0.85,
    smoothingBins: 0,
    onlyCut: false,
    maxBoostDb: referenceCurve.maxBoostDb,
    maxCutDb: referenceCurve.maxCutDb,
    targetDb: referenceCurve.targetDb,
    ...overrides,
  };
}

/** 平均绝对残差。 */
function meanAbsResidual(signal: Float32Array): number {
  const measured = bandDeviationDb([signal], SAMPLE_RATE, TARGET, 4096);
  let sum = 0;
  for (let i = 0; i < 17; i += 1) {
    sum += Math.abs((TARGET[i] ?? 0) - (measured[i] ?? 0));
  }
  return sum / 17;
}

describe("闭环 EQ", () => {
  it("对已匹配目标曲线的信号，每段误差 ≤ 0.5 dB", () => {
    const matched = matchCurve(referenceCurve.targetDb);
    const result = closedLoopEq([matched], SAMPLE_RATE, settings());
    const measured = bandDeviationDb(result.samples, SAMPLE_RATE, TARGET, 4096);
    for (let i = 0; i < 17; i += 1) {
      expect(Math.abs((TARGET[i] ?? 0) - (measured[i] ?? 0))).toBeLessThanOrEqual(0.5);
    }
  });

  it("迭代收敛：iterations=2 的残差低于 iterations=0", () => {
    const tilted = referenceCurve.targetDb.map((value, index) => value + (index - 8) * 0.4);
    const shaped = precompensated(tilted);
    const initial = closedLoopEq(shaped, SAMPLE_RATE, settings({ iterations: 0 }));
    const converged = closedLoopEq(shaped, SAMPLE_RATE, settings({ iterations: 2 }));
    expect(meanAbsResidual(converged.samples[0] ?? new Float32Array(0))).toBeLessThan(
      meanAbsResidual(initial.samples[0] ?? new Float32Array(0)),
    );
    expect(converged.iterations.length).toBe(3);
    const last = converged.iterations[converged.iterations.length - 1];
    expect(last?.meanAbsResidual).toBeLessThan(initial.iterations[0]?.meanAbsResidual ?? Infinity);
  });

  it("撞顶时产生 EQ_CAP_HIT_* 警告", () => {
    const extreme = referenceCurve.targetDb.map((value, index) => value + (index - 8) * 3);
    const shaped = precompensated(extreme);
    const result = closedLoopEq(shaped, SAMPLE_RATE, settings({ iterations: 1 }));
    expect(result.warnings.some((warning) => warning.startsWith("EQ_CAP_HIT_"))).toBe(true);
  });

  it("onlyCut 禁止提升", () => {
    const lowered = referenceCurve.targetDb.map((value) => value - 6);
    const matched = matchCurve(lowered);
    const result = closedLoopEq([matched], SAMPLE_RATE, settings({ iterations: 0, onlyCut: true }));
    const measured = bandDeviationDb(result.samples, SAMPLE_RATE, TARGET, 4096);
    for (let i = 0; i < 17; i += 1) {
      expect((measured[i] ?? 0) <= (TARGET[i] ?? 0) + 1.5).toBe(true);
    }
  });

  it("buildGainCurve：0 dB 全为 1，支持不同 FFT 长度", () => {
    const zeros = Array.from({ length: 17 }, () => 0);
    const curve = buildGainCurve(zeros, 4096, SAMPLE_RATE, 0);
    expect(curve.length).toBe(2049);
    for (const value of curve) {
      expect(Math.abs(value - 1)).toBeLessThan(1e-9);
    }
    const smooth = buildGainCurve(zeros, 2048, SAMPLE_RATE, 9);
    expect(smooth.length).toBe(1025);
  });

  it("applyBandGainDb 保持长度、无 NaN，0 dB 近似直通", () => {
    const source = noise(0.5, 1234);
    const output = applyBandGainDb(
      [source],
      SAMPLE_RATE,
      4096,
      Array.from({ length: 17 }, () => 0),
      0,
    );
    expect(output[0]?.length).toBe(source.length);
    let maxError = 0;
    for (let i = 0; i < source.length; i += 1) {
      const value = output[0]?.[i] ?? 0;
      expect(Number.isFinite(value)).toBe(true);
      maxError = Math.max(maxError, Math.abs(value - (source[i] ?? 0)));
    }
    expect(maxError).toBeLessThan(1e-5);
  });

  it("输入不被修改，中止信号抛出 PROCESS_ABORTED", () => {
    const source = noise(0.2);
    const copy = source.slice();
    closedLoopEq([source], SAMPLE_RATE, settings({ iterations: 0 }));
    for (let i = 0; i < source.length; i += 1) {
      expect(source[i]).toBe(copy[i]);
    }
    const controller = new AbortController();
    controller.abort();
    expect(() => closedLoopEq([source], SAMPLE_RATE, settings({ iterations: 0 }), controller.signal)).toThrow();
  });
});
