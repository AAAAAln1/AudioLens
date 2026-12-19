/**
 * 峰值金字塔：流式构建、层级聚合、视口列读取与无 source 引用。
 */
import { describe, expect, it } from "vitest";
import {
  BASE_BLOCK_SIZE,
  StreamingPeakBuilder,
  computePeakPyramid,
  peakDbInRange,
  readPeakColumns,
  selectPeakLevel,
} from "../../src/core/visual/peaks";

/**
 * 构造 600 采样双声道。
 *
 * @returns 声道
 */
function channels(): Float32Array[] {
  const left = new Float32Array(600);
  const right = new Float32Array(600);
  for (let i = 0; i < 600; i += 1) {
    left[i] = Math.sin((2 * Math.PI * i) / 100);
    right[i] = i < 300 ? 0.25 : -0.5;
  }
  return [left, right];
}

describe("StreamingPeakBuilder", () => {
  it("分块推入与整段构建等价，且不保留原始数组引用", () => {
    const source = channels();
    const whole = computePeakPyramid(source, 48000, 64);
    const builder = new StreamingPeakBuilder(2, 600, 64);
    builder.push([source[0]!.subarray(0, 100), source[1]!.subarray(0, 100)]);
    builder.push([source[0]!.subarray(100, 250), source[1]!.subarray(100, 250)]);
    builder.push([source[0]!.subarray(250), source[1]!.subarray(250)]);
    expect(builder.processed).toBe(600);
    const streamed = builder.finish(48000);
    expect(streamed.length).toBe(600);
    expect(streamed.channelCount).toBe(2);
    expect(streamed.maxAbs).toBeCloseTo(whole.maxAbs, 6);
    expect(streamed.levels[0]?.blockSize).toBe(64);
    expect(streamed.levels[0]?.max[0]?.length).toBe(Math.ceil(600 / 64));
    expect(streamed.levels.length).toBeGreaterThan(1);
    expect(Object.keys(streamed)).not.toContain("source");
    const first = streamed.levels[0]!.max[1]![0] ?? 0;
    expect(first).toBeCloseTo(0.25, 5);
    const later = streamed.levels[0]!.max[1]![5] ?? 0;
    expect(later).toBeCloseTo(-0.5, 5);
  });

  it("尾部不足一块按实际样本数补齐；重复 finish 不再变化", () => {
    const builder = new StreamingPeakBuilder(1, 5, 4);
    builder.push([Float32Array.from([1, -1, 0.5, 0.25, 0.125])]);
    const pyramid = builder.finish(48000);
    expect(pyramid.levels[0]?.min[0]?.length).toBe(2);
    expect(pyramid.levels[0]?.min[0]?.[1]).toBeCloseTo(0.125, 6);
    expect(pyramid.levels[0]?.max[0]?.[1]).toBeCloseTo(0.125, 6);
    builder.push([new Float32Array([9])]);
    expect(builder.finish(48000).length).toBe(5);
  });

  it("空输入返回空金字塔", () => {
    expect(new StreamingPeakBuilder(0, 0).finish(48000).levels).toEqual([]);
    const zero = new StreamingPeakBuilder(2, 0);
    zero.push([new Float32Array([1]), new Float32Array([2])]);
    expect(zero.finish(48000).levels).toEqual([]);
  });
});

describe("selectPeakLevel / readPeakColumns", () => {
  it("按每像素采样数选择层级", () => {
    const pyramid = computePeakPyramid(channels(), 48000, 64);
    expect(selectPeakLevel(pyramid, 0)).toBe(0);
    expect(selectPeakLevel(pyramid, 64)).toBe(0);
    expect(selectPeakLevel(pyramid, 128)).toBe(1);
    const empty = { sampleRate: 48000, length: 0, channelCount: 0, maxAbs: 0, levels: [] };
    expect(selectPeakLevel(empty, 100)).toBe(0);
  });

  it("视口读取返回列数与峰值范围", () => {
    const source = channels();
    const pyramid = computePeakPyramid(source, 48000, 64);
    const columns = readPeakColumns(pyramid, 1, 0, 600, 6);
    expect(columns.min).toHaveLength(6);
    expect(columns.max[0]).toBeCloseTo(0.25, 5);
    expect(columns.max[5]).toBeCloseTo(-0.5, 5);
    expect(columns.rms.every((value) => Number.isFinite(value))).toBe(true);
  });

  it("高倍缩放时可用原始声道精确读取", () => {
    const source = channels();
    const pyramid = computePeakPyramid(source, 48000, 64);
    const exact = readPeakColumns(pyramid, 0, 0, 10, 5, source);
    expect(exact.max.some((value) => value > 0)).toBe(true);
    const noSource = readPeakColumns(pyramid, 0, 0, 10, 5);
    expect(noSource.min).toHaveLength(5);
    const empty = readPeakColumns(
      { sampleRate: 48000, length: 0, channelCount: 0, maxAbs: 0, levels: [] },
      0,
      0,
      10,
      5,
    );
    expect(empty.max).toHaveLength(5);
    const zeroSpan = readPeakColumns(pyramid, 0, 10, 10, 5);
    expect(zeroSpan.max.every((value) => value === 0)).toBe(true);
  });

  it("钳制声道与区间", () => {
    const pyramid = computePeakPyramid(channels(), 48000, 64);
    const clamped = readPeakColumns(pyramid, 99, -100, 9999, 3);
    expect(clamped.max).toHaveLength(3);
    expect(readPeakColumns(pyramid, 0, 0, 600, 0).max).toHaveLength(1);
  });
});

describe("peakDbInRange", () => {
  it("返回区间峰值 dBFS，静音为 -120", () => {
    const source = channels();
    expect(peakDbInRange(source, 0, 100)).toBeCloseTo(20 * Math.log10(1), 3);
    const quiet = [new Float32Array([0, 0, 0])];
    expect(peakDbInRange(quiet, 0, 3)).toBe(-120);
    expect(BASE_BLOCK_SIZE).toBe(256);
  });
});
