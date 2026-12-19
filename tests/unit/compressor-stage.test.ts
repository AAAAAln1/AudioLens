import { describe, expect, it, vi } from "vitest";
import { CompressorStage } from "../../src/core/process/chunk-stages/compressor-stage";
import type { DynamicsSettings } from "../../src/core/process/dynamics";

const ctx = { sampleRate: 48000, channelCount: 2, totalSamples: 6, inputStartSample: 0 };

function stage(overrides: Partial<DynamicsSettings> = {}) {
  const settings: DynamicsSettings = {
    enabled: true,
    thresholdDb: -12,
    maxBoostDb: 9,
    ratio: 3,
    attackSamples: 3,
    releaseSamples: 7,
    bandCount: 1,
    crossoverHz: [200, 2000, 8000],
    lookaheadSamples: 3,
    stereoLink: true,
    ...overrides,
  };
  return new CompressorStage(settings, ctx.sampleRate, 2, 0.73, "comp");
}

function bits(output: Float32Array[]) {
  return output.map((x) => Array.from(new Uint32Array(x.buffer, x.byteOffset, x.length)));
}

describe("CompressorStage", () => {
  // 固定 before 的输出位模式，运行时不依赖临时目录。
  it.each([1, 4] as const)("%i 频段跨短块、空块、恢复和冲刷逐位一致", (bandCount) => {
    const input = [Float32Array.of(0.02, -0.4), Float32Array.of(0.3, -0.01)];
    const first = stage({ bandCount }).push(input, ctx, null);
    expect(bits(first.output)).toEqual([[], []]);
    expect(bits(input)).toEqual(bits(first.state.data.held as Float32Array[]));
    input.forEach((x) => x.fill(0));
    const next = { ...ctx, inputStartSample: 2 };
    const empty = stage({ bandCount }).push([new Float32Array(0), new Float32Array(0)], next, first.state);
    expect(bits(empty.output)).toEqual([[], []]);
    if (bandCount === 4) {
      expect(empty.state.data.filterStates).not.toEqual(first.state.data.filterStates);
    }
    const block = stage({ bandCount }).push(
      [Float32Array.of(0.01, -0, 0.8, -0.1), Float32Array.of(0.02, 0.1, -0.2, 0.01)],
      next,
      empty.state,
    );
    const tail = stage({ bandCount }).flush(block.state);
    const actual = [...bits(block.output), ...bits(tail.output)];
    expect(actual).toEqual(
      bandCount === 1
        ? [
            [1017145865, 3199808638, 1007657236],
            [1050043241, 3155438078, 1016045844],
            [0, 1060769623, 3183706291],
            [1035244208, 3191476055, 1008494325],
          ]
        : [
            [1039743557, 3196996331, 1048927267],
            [1043035653, 3193381542, 1029627937],
            [1057730771, 1049234708, 3207664710],
            [3166927292, 3170284849, 1050623112],
          ],
    );
    expect(tail.state.data.held).toEqual([]);
    expect(tail.warnings).toEqual(["DYNAMICS_SUM_OVER"]);
    expect(stage({ bandCount }).flush(tail.state).warnings).toEqual([]);
  });

  it.each([true, false])("零前瞻联动 %s 时保留各声道平滑历史", (stereoLink) => {
    const compressor = stage({ stereoLink, lookaheadSamples: 0 });
    const state = { moduleId: "comp", data: { smoothed: [[1, 5]] } };
    const log = vi.spyOn(Math, "log10");
    try {
      const result = compressor.push([Float32Array.of(0), Float32Array.of(1)], ctx, state);
      expect(log).toHaveBeenCalledTimes(stereoLink ? 1 : 2);
      const attack = Math.exp(-1 / 3);
      const peak = 1 - attack;
      expect(result.state.data.envelopes).toEqual([[stereoLink ? peak : 0, peak]]);
      expect(result.state.data.smoothed).toEqual([[stereoLink ? attack : attack + peak * 9, attack * 5]]);
      expect(bits(compressor.flush(result.state).output)).toEqual([[], []]);
    } finally {
      log.mockRestore();
    }
  });
});
