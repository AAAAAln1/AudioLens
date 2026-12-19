/**
 * 三段立体声测量（Phase 13）：低/中/高频段的相关系数、宽度、单声道折叠损失与相位风险。
 */
import { highPass, lowPass, type BiquadCoefficients } from "../dsp/biquad";
import type { StereoBandEntry, StereoBandMeasurement } from "./types";

/** 两级相同滤波器串联。反馈使用双精度，级间按 cascade 的顺序舍入到 Float32。 */
function filterTwice(input: Float32Array | Float64Array, output: Float32Array, coefficients: BiquadCoefficients): void {
  const { b0, b1, b2, a1, a2 } = coefficients;
  let first1 = 0;
  let first2 = 0;
  let second1 = 0;
  let second2 = 0;
  for (let i = 0; i < output.length; i += 1) {
    const x = input[i]!;
    const y = b0 * x + first1;
    first1 = b1 * x - a1 * y + first2;
    first2 = b2 * x - a2 * y;
    const next = Math.fround(y);
    const z = b0 * next + second1;
    second1 = b1 * next - a1 * z + second2;
    second2 = b2 * next - a2 * z;
    output[i] = z;
  }
}

/**
 * 计算单段立体声指标。
 *
 * @param left 左声道
 * @param right 右声道
 * @returns 单段结果
 */
function bandEntry(left: Float32Array, right: Float32Array): StereoBandEntry {
  const length = Math.min(left.length, right.length);
  let meanLeft = 0;
  let meanRight = 0;
  for (let i = 0; i < length; i += 1) {
    meanLeft += left[i] ?? 0;
    meanRight += right[i] ?? 0;
  }
  meanLeft /= Math.max(1, length);
  meanRight /= Math.max(1, length);
  let covariance = 0;
  let varianceLeft = 0;
  let varianceRight = 0;
  let sideEnergy = 0;
  let midEnergy = 0;
  let stereoEnergy = 0;
  for (let i = 0; i < length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    const l = a - meanLeft;
    const r = b - meanRight;
    covariance += l * r;
    varianceLeft += l * l;
    varianceRight += r * r;
    const side = (a - b) / 2;
    const mid = (a + b) / 2;
    sideEnergy += side * side;
    midEnergy += mid * mid;
    stereoEnergy += (a * a + b * b) / 2;
  }
  let correlation = 1;
  if (varianceLeft > 0 && varianceRight > 0) {
    correlation = covariance / Math.sqrt(varianceLeft * varianceRight);
  }
  correlation = Math.max(-1, Math.min(1, correlation));
  const sideRms = Math.sqrt(sideEnergy / Math.max(1, length));
  const midRms = Math.sqrt(midEnergy / Math.max(1, length));
  const widthDb = midRms > 0 && sideRms > 0 ? 20 * Math.log10(sideRms / midRms) : -120;
  const stereoRms = Math.sqrt(stereoEnergy / Math.max(1, length));
  const monoLossDb = stereoRms > 0 && midRms > 0 ? Math.max(0, 20 * Math.log10(stereoRms / midRms)) : 0;
  return {
    correlation,
    widthDb,
    monoLossDb: Number.isFinite(monoLossDb) ? monoLossDb : 0,
    phaseRisk: correlation < 0.3,
  };
}

/**
 * 计算三段立体声测量。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @returns 三段结果
 */
export function measureStereoBand(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
): StereoBandMeasurement {
  const neutral: StereoBandEntry = { correlation: 1, widthDb: -120, monoLossDb: 0, phaseRisk: false };
  if (channels.length < 2) {
    return { low: neutral, mid: neutral, high: neutral, monoLossDb: 0 };
  }
  const left = channels[0];
  const right = channels[1];
  if (!left || !right) {
    return { low: neutral, mid: neutral, high: neutral, monoLossDb: 0 };
  }
  const splitLow = Math.min(200, sampleRate / 2 - 200);
  const splitHigh = Math.min(4000, sampleRate / 2 - 500);
  // 指标计算完即可覆盖这个频段，两条暂存声道在本次测量内复用。
  const length = Math.min(left.length, right.length);
  const a = new Float32Array(length);
  const b = new Float32Array(length);
  const band = (first: BiquadCoefficients, second?: BiquadCoefficients): StereoBandEntry => {
    filterTwice(left, a, first);
    filterTwice(right, b, first);
    if (second) {
      filterTwice(a, a, second);
      filterTwice(b, b, second);
    }
    return bandEntry(a, b);
  };
  const low = band(lowPass(sampleRate, splitLow, 0.7071));
  const mid = band(highPass(sampleRate, splitLow, 0.7071), lowPass(sampleRate, splitHigh, 0.7071));
  const high = band(highPass(sampleRate, splitHigh, 0.7071));
  if (left instanceof Float64Array) a.set(left.subarray(0, length));
  if (right instanceof Float64Array) b.set(right.subarray(0, length));
  const overall = bandEntry(left instanceof Float32Array ? left : a, right instanceof Float32Array ? right : b);
  return { low, mid, high, monoLossDb: overall.monoLossDb };
}
