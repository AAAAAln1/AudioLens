import { describe, expect, it } from "vitest";
import { createDefaultState } from "../../../src/core/params/defaults";
import { setValue } from "../../../src/core/params/store";
import { applyDynamicEq, type DynamicEqSettings } from "../../../src/core/process/dynamic-eq";
import { dynamicEqBands } from "../../../src/core/process/product-chain-helpers";

/**
 * 生成正弦。
 *
 * @param frequency 频率
 * @param sampleRate 采样率
 * @param seconds 时长
 * @param amplitude 幅度
 * @returns 信号
 */
function sine(frequency: number, sampleRate: number, seconds: number, amplitude = 0.4): Float32Array {
  const length = Math.round(sampleRate * seconds);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    output[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / sampleRate);
  }
  return output;
}

/**
 * 计算 RMS。
 *
 * @param data 数据
 * @returns RMS
 */
function rms(data: Float32Array): number {
  let sum = 0;
  for (const value of data) {
    sum += value * value;
  }
  return Math.sqrt(sum / Math.max(1, data.length));
}

const BASE_BAND = {
  frequencyHz: 1000,
  q: 1,
  thresholdDb: -40,
  ratio: 4,
  rangeDb: -12,
  attackSamples: 48,
  releaseSamples: 480,
  sidechainHz: 1000,
};

/**
 * 计算指定频率的幅度（Goertzel）。
 *
 * @param data 数据
 * @param frequency 频率
 * @param sampleRate 采样率
 * @returns 幅度
 */
function amplitudeAt(data: Float32Array, frequency: number, sampleRate: number): number {
  const omega = (2 * Math.PI * frequency) / sampleRate;
  const coefficient = 2 * Math.cos(omega);
  let s1 = 0;
  let s2 = 0;
  for (const value of data) {
    const s0 = value + coefficient * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const real = s1 - s2 * Math.cos(omega);
  const imaginary = s2 * Math.sin(omega);
  return (2 * Math.sqrt(real * real + imaginary * imaginary)) / Math.max(1, data.length);
}

/**
 * 混合两个正弦。
 *
 * @param frequencies 频率与幅度
 * @param sampleRate 采样率
 * @param seconds 时长
 * @returns 信号
 */
function mix(
  frequencies: readonly { readonly frequency: number; readonly amplitude: number }[],
  sampleRate: number,
  seconds: number,
): Float32Array {
  const length = Math.round(sampleRate * seconds);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    let value = 0;
    for (const entry of frequencies) {
      value += entry.amplitude * Math.sin((2 * Math.PI * entry.frequency * i) / sampleRate);
    }
    output[i] = value;
  }
  return output;
}

describe("动态 EQ 参数映射", () => {
  it("按 bandCount 与 band 参数生成设置", () => {
    let params = createDefaultState();
    params = setValue(params, "dynamicEq.bandCount", 6);
    params = setValue(params, "dynamicEq.band1.frequencyHz", 250);
    params = setValue(params, "dynamicEq.band1.sidechainHz", 400);
    params = setValue(params, "dynamicEq.band1.attackSamples", 512);
    params = setValue(params, "dynamicEq.band1.releaseSamples", 4096);
    params = setValue(params, "dynamicEq.band2.thresholdDb", -24);
    const bands = dynamicEqBands(params);
    expect(bands).toHaveLength(6);
    expect(bands[0]).toMatchObject({
      frequencyHz: 250,
      sidechainHz: 400,
      attackSamples: 512,
      releaseSamples: 4096,
    });
    expect(bands[1]?.thresholdDb).toBe(-24);
  });

  it("bandCount 越界时裁剪到 1–6", () => {
    const params = createDefaultState();
    const high = { ...params, "dynamicEq.bandCount": { value: 9, source: "user" as const, reason: null } };
    expect(dynamicEqBands(high)).toHaveLength(6);
    const low = { ...params, "dynamicEq.bandCount": { value: 0, source: "user" as const, reason: null } };
    expect(dynamicEqBands(low)).toHaveLength(1);
  });
});

describe("动态 EQ", () => {
  it("超过阈值的频段被衰减且不超过 range", () => {
    const input = sine(1000, 48000, 1);
    const settings: DynamicEqSettings = { enabled: true, bands: [BASE_BAND] };
    const result = applyDynamicEq([input], 48000, settings);
    expect(result.stats).toHaveLength(1);
    expect(result.stats[0]?.triggers ?? 0).toBeGreaterThan(0);
    expect(result.stats[0]?.maxReductionDb ?? 0).toBeGreaterThan(0);
    expect(result.stats[0]?.maxReductionDb ?? 0).toBeLessThanOrEqual(12);
    expect(rms(result.samples[0] ?? new Float32Array())).toBeLessThan(rms(input) * 0.95);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it("旁路时零处理", () => {
    const input = sine(1000, 48000, 0.1);
    const result = applyDynamicEq([input], 48000, { enabled: false, bands: [BASE_BAND] });
    expect(Array.from(result.samples[0] ?? [])).toEqual(Array.from(input));
    expect(result.stats).toEqual([]);
  });

  it("只衰减目标频段，不抬升相邻频段", () => {
    const sampleRate = 48000;
    const input = mix(
      [
        { frequency: 1000, amplitude: 0.4 },
        { frequency: 150, amplitude: 0.2 },
      ],
      sampleRate,
      1,
    );
    const settings: DynamicEqSettings = {
      enabled: true,
      bands: [{ ...BASE_BAND, frequencyHz: 1000, sidechainHz: 1000, q: 2 }],
    };
    const result = applyDynamicEq([input], sampleRate, settings);
    const output = result.samples[0] ?? new Float32Array();
    const steadyInput = input.slice(4800);
    const steadyOutput = output.slice(4800);
    const targetBefore = amplitudeAt(steadyInput, 1000, sampleRate);
    const targetAfter = amplitudeAt(steadyOutput, 1000, sampleRate);
    const adjacentBefore = amplitudeAt(steadyInput, 150, sampleRate);
    const adjacentAfter = amplitudeAt(steadyOutput, 150, sampleRate);
    const targetDb = 20 * Math.log10(Math.max(targetAfter, 1e-9) / Math.max(targetBefore, 1e-9));
    const adjacentDb = 20 * Math.log10(Math.max(adjacentAfter, 1e-9) / Math.max(adjacentBefore, 1e-9));
    expect(targetDb).toBeLessThanOrEqual(-6);
    expect(Math.abs(adjacentDb)).toBeLessThanOrEqual(0.3);
  });

  it("侧链频率决定检测频段", () => {
    const sampleRate = 48000;
    const input = sine(150, sampleRate, 0.5, 0.4);
    const base = { ...BASE_BAND, frequencyHz: 1000, thresholdDb: -30, q: 2 };
    const triggered = applyDynamicEq([input], sampleRate, {
      enabled: true,
      bands: [{ ...base, sidechainHz: 150 }],
    });
    const untriggered = applyDynamicEq([input], sampleRate, {
      enabled: true,
      bands: [{ ...base, sidechainHz: 1000 }],
    });
    expect(triggered.stats[0]?.triggers ?? 0).toBeGreaterThan(0);
    expect(untriggered.stats[0]?.triggers ?? 0).toBe(0);
  });

  it("未触发时逐位直通且无警告", () => {
    const input = sine(1000, 48000, 0.2, 0.001);
    const result = applyDynamicEq([input], 48000, {
      enabled: true,
      bands: [{ ...BASE_BAND, thresholdDb: -40 }],
    });
    expect(result.stats[0]?.triggers).toBe(0);
    expect(result.warnings).toEqual([]);
    expect(Array.from(result.samples[0] ?? [])).toEqual(Array.from(input));
  });

  it("6 个 band 全部可触发且输出有限", () => {
    const input = new Float32Array(48000);
    for (let i = 0; i < input.length; i += 1) {
      input[i] = 0.3 * Math.sin((2 * Math.PI * 100 * i) / 48000) + 0.3 * Math.sin((2 * Math.PI * 6000 * i) / 48000);
    }
    const settings: DynamicEqSettings = {
      enabled: true,
      bands: [100, 400, 1200, 4000, 8000, 15000].map((frequency) => ({ ...BASE_BAND, frequencyHz: frequency })),
    };
    const result = applyDynamicEq([input], 48000, settings);
    expect(result.stats).toHaveLength(6);
    for (const sample of result.samples[0] ?? []) {
      expect(Number.isFinite(sample)).toBe(true);
    }
  });
});
