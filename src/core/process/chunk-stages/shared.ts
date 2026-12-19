/**
 * 分块阶段共享工具：IIR 状态矩阵读写与单次级联滤波。
 */
import type { BiquadCoefficients } from "../../dsp/biquad";

/**
 * 读取矩阵状态。
 *
 * @param raw 原始值
 * @param rows 行数
 * @param columns 列数
 * @returns 矩阵
 */
export function readMatrix(raw: unknown, rows: number, columns: number): Float64Array[] {
  if (Array.isArray(raw) && raw.length === rows) {
    return raw.map((entry) => (entry instanceof Float64Array ? entry : Float64Array.from((entry as number[]) ?? [])));
  }
  return Array.from({ length: rows }, () => new Float64Array(columns));
}

/**
 * 单次级联滤波（Float32 中间舍入，与 cascade 一致）。
 *
 * @param input 输入
 * @param sections 系数
 * @param z1 状态 1
 * @param z2 状态 2
 * @returns 输出
 */
export function runSections(
  input: Float32Array,
  sections: readonly BiquadCoefficients[],
  z1: Float64Array,
  z2: Float64Array,
): Float32Array {
  const output = new Float32Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    let value = input[i] ?? 0;
    for (let s = 0; s < sections.length; s += 1) {
      const coefficients = sections[s] as BiquadCoefficients;
      const y = coefficients.b0 * value + (z1[s] ?? 0);
      z1[s] = coefficients.b1 * value - coefficients.a1 * y + (z2[s] ?? 0);
      z2[s] = coefficients.b2 * value - coefficients.a2 * y;
      value = Math.fround(y);
    }
    output[i] = value;
  }
  return output;
}
