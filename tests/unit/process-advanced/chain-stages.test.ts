/**
 * 处理链阶段读取与实现：低通级联、低频单声道化、去齿音旁路/中止与枚举回退。
 */
import { describe, expect, it } from "vitest";
import { averagePowerSpectrum } from "../../../src/core/dsp/bands";
import { AudioLensError } from "../../../src/core/errors";
import { createDefaultState } from "../../../src/core/params/defaults";
import { setValue } from "../../../src/core/params/store";
import type { ParamState } from "../../../src/core/params/types";
import {
  applyDeEsser,
  applyFilters,
  applyMonoBelow,
  array,
  bool,
  dynamicsSettings,
  eqSettings,
  filterSections,
  loudnessSettings,
  num,
  softClipSettings,
  text,
} from "../../../src/core/process/chain-stages";

const SAMPLE_RATE = 48000;

/**
 * 构造带指定参数的状态。
 *
 * @param entries 键值
 * @returns 参数状态
 */
function withValues(entries: readonly [string, unknown][]): ParamState {
  let state = createDefaultState();
  for (const [key, value] of entries) {
    state = setValue(state, key, value);
  }
  return state;
}

/**
 * 直接写入参数值（绕过校验，用于测试读取回退）。
 *
 * @param entries 键值
 * @returns 参数状态
 */
function rawValues(entries: readonly [string, unknown][]): ParamState {
  const state = createDefaultState();
  for (const [key, value] of entries) {
    state[key] = { value, source: "user", reason: null };
  }
  return state;
}

/**
 * 生成单频信号。
 *
 * @param hz 频率
 * @param seconds 时长
 * @param amplitude 幅度
 * @returns 信号
 */
function tone(hz: number, seconds = 1, amplitude = 0.2): Float32Array {
  const length = Math.round(SAMPLE_RATE * seconds);
  const output = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    output[index] = amplitude * Math.sin((2 * Math.PI * hz * index) / SAMPLE_RATE);
  }
  return output;
}

/**
 * 计算频段能量。
 *
 * @param signal 信号
 * @param low 下限
 * @param high 上限
 * @returns 能量
 */
function bandEnergy(signal: Float32Array, low: number, high: number): number {
  const power = averagePowerSpectrum([signal], 4096);
  const binHz = SAMPLE_RATE / 4096;
  let total = 0;
  for (let bin = 1; bin < power.length; bin += 1) {
    const frequency = bin * binHz;
    if (frequency >= low && frequency <= high) {
      total += power[bin] ?? 0;
    }
  }
  return total;
}

describe("参数读取回退", () => {
  it("缺失或类型不符时回退", () => {
    const empty: ParamState = {};
    expect(num(empty, "missing", 7)).toBe(7);
    expect(bool(empty, "missing", true)).toBe(true);
    expect(text(empty, "missing", "fallback")).toBe("fallback");
    expect(array(empty, "missing")).toEqual([]);
    const wrong = withValues([
      ["eq.enabled", true],
      ["loudness.targetLufs", -16],
    ]);
    expect(num(wrong, "eq.enabled", 3)).toBe(3);
    expect(bool(wrong, "loudness.targetLufs", false)).toBe(false);
    expect(text(wrong, "loudness.targetLufs", "x")).toBe("x");
    expect(array(wrong, "loudness.targetLufs")).toEqual([]);
  });
});

describe("滤波级联", () => {
  it("低通启用时按阶数追加低通节", () => {
    const fourOrder = withValues([
      ["filter.highPassOrder", "4"],
      ["filter.lowPassEnabled", true],
      ["filter.lowPassHz", 20000],
    ]);
    expect(filterSections(fourOrder, SAMPLE_RATE)).toHaveLength(4);
    const twoOrder = withValues([
      ["filter.highPassOrder", "2"],
      ["filter.lowPassEnabled", true],
    ]);
    expect(filterSections(twoOrder, SAMPLE_RATE)).toHaveLength(2);
    const noLowPass = withValues([["filter.lowPassEnabled", false]]);
    expect(filterSections(noLowPass, SAMPLE_RATE)).toHaveLength(1);
  });

  it("applyFilters 返回新数组且不修改输入", () => {
    const input = tone(1000, 0.1);
    const snapshot = Array.from(input);
    const output = applyFilters([input], SAMPLE_RATE, createDefaultState());
    expect(output[0]).not.toBe(input);
    expect(Array.from(input)).toEqual(snapshot);
    expect(output[0]).toHaveLength(input.length);
  });
});

describe("低频单声道化", () => {
  it("立体声低频合并到两声道、高频保留在原声道", () => {
    const left = tone(80);
    const right = tone(5000);
    const output = applyMonoBelow([left, right], SAMPLE_RATE, 120);
    expect(output).toHaveLength(2);
    const leftLow = bandEnergy(output[0] ?? new Float32Array(), 50, 150);
    const rightLow = bandEnergy(output[1] ?? new Float32Array(), 50, 150);
    const leftHigh = bandEnergy(output[0] ?? new Float32Array(), 4000, 6000);
    const rightHigh = bandEnergy(output[1] ?? new Float32Array(), 4000, 6000);
    expect(leftLow).toBeGreaterThan(0);
    expect(rightLow).toBeGreaterThan(0);
    expect(rightHigh).toBeGreaterThan(leftHigh * 100);
    for (const channel of output) {
      for (const sample of channel) {
        expect(Number.isFinite(sample)).toBe(true);
      }
    }
  });

  it("单声道输入返回内容相同的副本", () => {
    const input = tone(100, 0.05);
    const output = applyMonoBelow([input], SAMPLE_RATE, 120);
    expect(output).toHaveLength(1);
    expect(output[0]).not.toBe(input);
    expect(Array.from(output[0] ?? new Float32Array())).toEqual(Array.from(input));
  });
});

describe("参数版去齿音", () => {
  it("量为 0 时逐位直通且返回副本", () => {
    const input = tone(7000, 0.2);
    const params = withValues([["filter.deEssAmountDb", 0]]);
    const output = applyDeEsser([input], SAMPLE_RATE, params);
    expect(output[0]).not.toBe(input);
    expect(Array.from(output[0] ?? new Float32Array())).toEqual(Array.from(input));
  });

  it("中止信号在处理中抛出 PROCESS_ABORTED", () => {
    const controller = new AbortController();
    controller.abort();
    const params = withValues([
      ["filter.deEssAmountDb", 6],
      ["filter.deEssHz", 6000],
    ]);
    let caught: unknown = null;
    try {
      applyDeEsser([tone(7000, 0.2)], SAMPLE_RATE, params, controller.signal);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AudioLensError);
    expect((caught as AudioLensError).code).toBe("PROCESS_ABORTED");
  });

  it("有效量衰减高频能量", () => {
    const input = tone(7000, 0.5);
    const params = withValues([
      ["filter.deEssAmountDb", 6],
      ["filter.deEssHz", 6000],
      ["filter.deEssQ", 1],
    ]);
    const output = applyDeEsser([input], SAMPLE_RATE, params);
    const before = bandEnergy(input, 6000, 8000);
    const after = bandEnergy(output[0] ?? new Float32Array(), 6000, 8000);
    expect(after).toBeLessThan(before);
  });
});

describe("枚举与设置构建", () => {
  it("软削波类型保留合法值并回退非法值", () => {
    expect(softClipSettings(withValues([["peak.clipType", "atan"]])).type).toBe("atan");
    expect(softClipSettings(withValues([["peak.clipType", "cubic"]])).type).toBe("cubic");
    expect(softClipSettings(rawValues([["peak.clipType", "unknown"]])).type).toBe("tanh");
  });

  it("EQ FFT 长度仅接受 2048/8192，其余回退 4096", () => {
    expect(eqSettings(withValues([["eq.fftSize", "2048"]])).fftSize).toBe(2048);
    expect(eqSettings(withValues([["eq.fftSize", "8192"]])).fftSize).toBe(8192);
    expect(eqSettings(rawValues([["eq.fftSize", "1024"]])).fftSize).toBe(4096);
  });

  it("动态段数 1 与 4 生效", () => {
    expect(dynamicsSettings(withValues([["dynamics.bandCount", "1"]])).bandCount).toBe(1);
    expect(dynamicsSettings(withValues([["dynamics.bandCount", "4"]])).bandCount).toBe(4);
  });

  it("响度设置复用目标真峰值", () => {
    const settings = loudnessSettings(withValues([["loudness.targetTruePeakDbtp", -1.5]]));
    expect(settings.targetTruePeakDbtp).toBe(-1.5);
    expect(settings.peak.targetTruePeakDbtp).toBe(-1.5);
    expect(settings.targetLufs).toBe(-16);
  });
});
