/**
 * 分块引擎基础：状态序列化、缓冲合并/截取与统计更新。
 */
import { describe, expect, it } from "vitest";
import {
  appendChannels,
  createStageStat,
  createStageState,
  deserializeStageState,
  dropChannels,
  readStageData,
  serializeStageState,
  takeChannels,
  updateStageStat,
} from "../../src/core/process/chunked";

describe("阶段状态", () => {
  it("创建与读取；null 状态返回空数据", () => {
    const state = createStageState("filters", { a: 1 });
    expect(state.moduleId).toBe("filters");
    expect(readStageData(state, "filters")).toEqual({ a: 1 });
    expect(readStageData(null, "filters")).toEqual({});
  });

  it("模块不匹配时抛 CHUNK_STATE_INVALID 并带细节", () => {
    expect(() => readStageData(createStageState("a", {}), "b")).toThrowError();
    try {
      readStageData(createStageState("a", {}), "b");
    } catch (error) {
      expect((error as { code: string }).code).toBe("CHUNK_STATE_INVALID");
      expect((error as { details?: { moduleId?: string } }).details?.moduleId).toBe("b");
    }
  });

  it("序列化递归处理 TypedArray、数组与嵌套对象", () => {
    const state = createStageState("m", {
      f32: new Float32Array([1, 2]),
      f64: Float64Array.from([3]),
      nested: { rows: [Float32Array.from([4, 5])], flag: true },
      label: "x",
    });
    const raw = serializeStageState(state);
    expect(raw.moduleId).toBe("m");
    expect(raw.data).toEqual({
      f32: [1, 2],
      f64: [3],
      nested: { rows: [[4, 5]], flag: true },
      label: "x",
    });
    expect(JSON.parse(JSON.stringify(raw))).toEqual(raw);
  });

  it("反序列化按 typedKeys 还原 Float64Array 并拒绝非法结构", () => {
    const restored = deserializeStageState({ moduleId: "m", data: { z1: [1, 2], keep: [3] } }, ["z1"]);
    expect(restored.data.z1).toBeInstanceOf(Float64Array);
    expect(Array.from(restored.data.z1 as Float64Array)).toEqual([1, 2]);
    expect(restored.data.keep).toEqual([3]);
    expect(() => deserializeStageState(null)).toThrowError();
    expect(() => deserializeStageState({ moduleId: 1, data: {} })).toThrowError();
    expect(() => deserializeStageState({ moduleId: "m" })).toThrowError();
    expect(() => deserializeStageState("x")).toThrowError();
  });
});

describe("声道缓冲", () => {
  it("appendChannels 合并新旧数据", () => {
    const pending = [new Float32Array([1, 2])];
    const merged = appendChannels(pending, [new Float32Array([3]), new Float32Array([9])]);
    expect(Array.from(merged[0] ?? [])).toEqual([1, 2, 3]);
    expect(Array.from(merged[1] ?? [])).toEqual([9]);
    const fresh = appendChannels([], [new Float32Array([7])]);
    expect(Array.from(fresh[0] ?? [])).toEqual([7]);
    fresh[0]![0] = 0;
    expect(Array.from(appendChannels([], [new Float32Array([7])])[0] ?? [])).toEqual([7]);
  });

  it("takeChannels / dropChannels 裁剪与越界处理", () => {
    const channels = [new Float32Array([1, 2, 3]), new Float32Array([4])];
    expect(takeChannels(channels, 2).map((channel) => Array.from(channel))).toEqual([[1, 2], [4]]);
    expect(takeChannels(channels, -1).map((channel) => channel.length)).toEqual([0, 0]);
    expect(dropChannels(channels, 1).map((channel) => Array.from(channel))).toEqual([[2, 3], []]);
    expect(dropChannels(channels, 99).map((channel) => channel.length)).toEqual([0, 0]);
  });
});

describe("阶段统计", () => {
  it("更新峰值并累计采样数", () => {
    const stat = createStageStat();
    expect(stat.peakDb).toBe(-120);
    updateStageStat(stat, [new Float32Array([0.5, -0.25])]);
    expect(stat.peakDb).toBeCloseTo(20 * Math.log10(0.5), 6);
    updateStageStat(stat, [new Float32Array([0.1])]);
    expect(stat.peakDb).toBeCloseTo(20 * Math.log10(0.5), 6);
    updateStageStat(stat, [new Float32Array(0)]);
    expect(stat.peakDb).toBeCloseTo(20 * Math.log10(0.5), 6);
    updateStageStat(stat, [new Float32Array([0])]);
    expect(stat.peakDb).toBeCloseTo(20 * Math.log10(0.5), 6);
  });
});
