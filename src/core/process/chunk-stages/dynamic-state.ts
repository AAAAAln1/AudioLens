/**
 * 动态阶段共享状态：数值矩阵、滤波状态矩阵、原地级联滤波与声道数组工具。
 */
import type { BiquadCoefficients } from "../../dsp/biquad";

/**
 * 读取每声道数值状态。
 *
 * @param raw 原始值
 * @param channels 声道数
 * @param fields 字段数
 * @returns 矩阵
 */
export function readStateMatrix(raw: unknown, channels: number, fields: number): Float64Array[] {
  if (Array.isArray(raw) && raw.length === channels) {
    return raw.map((entry) => {
      const values = Array.isArray(entry) ? (entry as number[]) : [];
      const result = new Float64Array(fields);
      for (let i = 0; i < fields; i += 1) {
        result[i] = values[i] ?? 0;
      }
      return result;
    });
  }
  return Array.from({ length: channels }, () => new Float64Array(fields));
}

/**
 * 序列化矩阵。
 *
 * @param matrix 矩阵
 * @returns 可序列化
 */
export function writeStateMatrix(matrix: Float64Array[]): number[][] {
  return matrix.map((row) => Array.from(row));
}

/** 滤波状态（每频段、每声道、每级）。 */
export type FilterState = Array<Array<Array<{ z1: number; z2: number }>>>;

/**
 * 读取滤波状态。
 *
 * @param raw 原始值
 * @param channels 声道数
 * @param sectionsByBand 每频段系数
 * @returns 状态
 */
export function readFilterStates(
  raw: unknown,
  channels: number,
  sectionsByBand: readonly (readonly BiquadCoefficients[])[],
): FilterState {
  const result: FilterState = [];
  const source = Array.isArray(raw) ? raw : [];
  for (let band = 0; band < sectionsByBand.length; band += 1) {
    const bandSource = Array.isArray(source[band]) ? (source[band] as unknown[]) : [];
    const bandState: Array<Array<{ z1: number; z2: number }>> = [];
    for (let c = 0; c < channels; c += 1) {
      const channelSource = Array.isArray(bandSource[c]) ? (bandSource[c] as unknown[]) : [];
      const channelState: Array<{ z1: number; z2: number }> = [];
      for (let s = 0; s < (sectionsByBand[band]?.length ?? 0); s += 1) {
        const entry = channelSource[s] as { z1?: number; z2?: number } | undefined;
        channelState.push({ z1: entry?.z1 ?? 0, z2: entry?.z2 ?? 0 });
      }
      bandState.push(channelState);
    }
    result.push(bandState);
  }
  return result;
}

/**
 * 写出滤波状态。
 *
 * @param states 状态
 * @returns 可序列化
 */
export function writeFilterStates(states: FilterState): unknown {
  return states.map((band) => band.map((channel) => channel.map((section) => ({ z1: section.z1, z2: section.z2 }))));
}

/**
 * 原地级联滤波。
 *
 * @param buffer 缓冲
 * @param sections 系数
 * @param states 状态
 */
export function runSections(
  buffer: Float32Array,
  sections: readonly BiquadCoefficients[],
  states: Array<{ z1: number; z2: number }>,
): void {
  for (let s = 0; s < sections.length; s += 1) {
    const coefficients = sections[s] as BiquadCoefficients;
    const state = states[s];
    if (!state) {
      states[s] = { z1: 0, z2: 0 };
    }
    const current = states[s] ?? { z1: 0, z2: 0 };
    let { z1, z2 } = current;
    for (let i = 0; i < buffer.length; i += 1) {
      const x = buffer[i] ?? 0;
      const y = coefficients.b0 * x + z1;
      z1 = coefficients.b1 * x - coefficients.a1 * y + z2;
      z2 = coefficients.b2 * x - coefficients.a2 * y;
      buffer[i] = y;
    }
    current.z1 = z1;
    current.z2 = z2;
  }
}

/**
 * 拼接两个数组。
 *
 * @param left 左
 * @param right 右
 * @returns 新数组
 */
export function concat(left: Float32Array, right: Float32Array): Float32Array {
  const merged = new Float32Array(left.length + right.length);
  merged.set(left, 0);
  merged.set(right, left.length);
  return merged;
}

/**
 * 读取声道数组。
 *
 * @param raw 原始值
 * @returns 声道数组
 */
export function readChannels(raw: unknown[]): Float32Array[] {
  return raw.map((entry) => (entry instanceof Float32Array ? entry : Float32Array.from((entry as number[]) ?? [])));
}
