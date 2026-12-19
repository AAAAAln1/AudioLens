// @vitest-environment node
/**
 * 分块阶段单测（A）：OLA 缓冲、电平台阶、动态状态、线性滤波与立体声宽度。
 */
import { describe, expect, it } from "vitest";
import type { StereoWidthSettings } from "../../src/core/process/stereo-width";
import type { DynamicsSettings } from "../../src/core/process/dynamics";
import {
  OlaBuffer,
  emptyChannels,
  mergeChannels,
  mergeOutput,
  mixMono,
  readChannels,
} from "../../src/core/process/chunk-stages/ola";
import { LoudnessStage, PeakStage, applyStaticOps, compileOps } from "../../src/core/process/chunk-stages/level";
import {
  concat,
  readChannels as readDynamicChannels,
  readFilterStates,
  readStateMatrix,
  runSections,
  writeFilterStates,
  writeStateMatrix,
} from "../../src/core/process/chunk-stages/dynamic-state";
import { FilterStage, InputGainDcStage, MonoBelowStage, DeHumStage } from "../../src/core/process/chunk-stages/linear";
import { StereoWidthStage } from "../../src/core/process/chunk-stages/stereo-stage";
import { CompressorStage } from "../../src/core/process/chunk-stages/compressor-stage";
import type { StageContext } from "../../src/core/process/chunked";

const SR = 48000;
function ctx(totalSamples: number, channels = 1, start = 0): StageContext {
  return { sampleRate: SR, channelCount: channels, totalSamples, inputStartSample: start };
}

/**
 * 正弦信号。
 *
 * @param length 长度
 * @param frequency 频率
 * @param amplitude 幅度
 * @returns 信号
 */
function sine(length: number, frequency = 440, amplitude = 0.5): Float32Array {
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    samples[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / SR);
  }
  return samples;
}

describe("OLA 与声道工具", () => {
  it("叠加、输出与滚动", () => {
    const ola = new OlaBuffer(1, 10);
    const window = Float32Array.from([1, 1, 0.5, 0.5]);
    ola.add(0, Float32Array.from([1, 2, 3, 4]), window);
    const first = ola.emit(4);
    expect(Array.from(first[0] ?? []).map((value) => Number(value.toFixed(5)))).toEqual([1, 2, 6, 8]);
    expect(ola.position).toBe(4);
    ola.add(4, Float32Array.from([5]), window);
    const unnormalized = ola.emit(5, false);
    expect(unnormalized[0]?.[0]).toBeCloseTo(5, 5);
    ola.compact(5);
    ola.add(5, Float32Array.from([7]), window);
    const tail = ola.emit(6);
    expect(tail[0]?.[0]).toBeCloseTo(7, 5);
  });

  it("跨缓冲丢弃与越界帧", () => {
    const ola = new OlaBuffer(1, 4);
    ola.add(-10, Float32Array.from([1]), Float32Array.from([1]));
    ola.add(100, Float32Array.from([1]), Float32Array.from([1]));
    expect(ola.emit(4)[0]?.every((value) => value === 0)).toBe(true);
    ola.compact(1000);
    ola.add(4, Float32Array.from([2]), Float32Array.from([1]));
    expect(ola.emit(4)[0]?.length).toBe(0);
  });

  it("mergeChannels / mergeOutput / emptyChannels / readChannels", () => {
    const merged = mergeChannels([new Float32Array([1])], [new Float32Array([2]), new Float32Array([3])]);
    expect(Array.from(merged[0] ?? [])).toEqual([1, 2]);
    expect(Array.from(merged[1] ?? [])).toEqual([3]);
    const copied = mergeChannels([], [new Float32Array([5])]);
    expect(copied[0] !== undefined).toBe(true);
    expect(mergeOutput([], 2).map((channel) => channel.length)).toEqual([0, 0]);
    expect(mergeOutput([[new Float32Array([1])]], 1)[0]?.[0]).toBe(1);
    const multi = mergeOutput(
      [
        [new Float32Array([1]), new Float32Array([2])],
        [new Float32Array([3]), new Float32Array([4])],
      ],
      2,
    );
    expect(Array.from(multi[0] ?? [])).toEqual([1, 3]);
    expect(Array.from(multi[1] ?? [])).toEqual([2, 4]);
    expect(emptyChannels(2).map((channel) => channel.length)).toEqual([0, 0]);
    const read = readChannels([Float32Array.from([1]), [2, 3], null]);
    expect(Array.from(read[0] ?? [])).toEqual([1]);
    expect(Array.from(read[1] ?? [])).toEqual([2, 3]);
    expect(read[2]?.length).toBe(0);
  });

  it("mixMono 处理单声道与空输入", () => {
    const mono = Float32Array.from([1, 2]);
    expect(mixMono([mono])).toBe(mono);
    const mixed = mixMono([Float32Array.from([1, 3]), Float32Array.from([3, 1])]);
    expect(Array.from(mixed)).toEqual([2, 2]);
    expect(mixMono([]).length).toBe(0);
  });
});

describe("电平台阶", () => {
  it("applyStaticOps 与 compileOps", () => {
    const softClip = { ceiling: 0.5, knee: 0.49, type: "tanh" as const, mix: 1 };
    const ops = [{ kind: "gain" as const, gainDb: 6 }, { kind: "softclip" as const }];
    expect(applyStaticOps(0.1, [], softClip)).toBe(0.1);
    expect(applyStaticOps(0.5, ops, softClip)).toBeLessThanOrEqual(0.5);
    const compiled = compileOps(ops, softClip);
    expect(compiled(0.1)).toBeCloseTo(applyStaticOps(0.1, ops, softClip), 8);
    expect(compileOps([], softClip)(0.3)).toBe(0.3);
  });

  it("LoudnessStage 与 PeakStage 保留长度与状态", () => {
    const input = [sine(100)];
    const softClip = { ceiling: 0.9, knee: 0.8, type: "tanh" as const, mix: 1 };
    const loudness = new LoudnessStage([{ kind: "gain", gainDb: -6 }], softClip);
    const first = loudness.push(input, ctx(100), null);
    expect(first.output[0]?.length).toBe(100);
    expect(first.output[0]?.[0]).toBeCloseTo(0, 5);
    const state = { moduleId: "loudness", data: { marker: 1 } };
    const second = loudness.push(input, ctx(100), state);
    expect(second.state.data.marker).toBe(1);

    const peak = new PeakStage(softClip, [{ kind: "gain", gainDb: -12 }]);
    const out = peak.push(input, ctx(100), null);
    expect(out.output[0]?.length).toBe(100);
    expect(Math.max(...Array.from(out.output[0] ?? [0]))).toBeLessThanOrEqual(1);
    expect(out.output[0]?.every((value) => Number.isFinite(value))).toBe(true);
  });

  it("动态状态矩阵与滤波状态读写", () => {
    const matrix = readStateMatrix([[1, 2]], 1, 3);
    expect(Array.from(matrix[0] ?? [])).toEqual([1, 2, 0]);
    expect(readStateMatrix(undefined, 2, 2).map((row) => row.length)).toEqual([2, 2]);
    expect(writeStateMatrix(matrix)).toEqual([[1, 2, 0]]);

    const sections = [[{ b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 }]];
    const states = readFilterStates([[[{ z1: 1, z2: 2 }]]], 1, sections);
    expect(states[0]?.[0]?.[0]?.z1).toBe(1);
    expect(readFilterStates(null, 1, sections)[0]?.[0]?.[0]?.z2).toBe(0);
    const written = writeFilterStates(states) as Array<Array<Array<{ z1: number; z2: number }>>>;
    expect(written[0]?.[0]?.[0]?.z2).toBe(2);

    const buffer = Float32Array.from([1, 1]);
    runSections(buffer, [], []);
    expect(Array.from(buffer)).toEqual([1, 1]);
    const stateList: Array<{ z1: number; z2: number }> = [];
    runSections(buffer, sections, stateList);
    expect(stateList).toHaveLength(1);
    expect(buffer.length).toBe(2);

    expect(Array.from(concat(Float32Array.from([1]), Float32Array.from([2])))).toEqual([1, 2]);
    expect(readDynamicChannels([[1]]).length).toBe(1);
  });
});

describe("线性阶段", () => {
  it("InputGainDcStage 应用预增益与 DC 去除；自动化产生警告", () => {
    const stage = new InputGainDcStage(0.5, [0.1, 0.2], null, 100);
    const output = stage.push([new Float32Array([1, 1]), new Float32Array([1, 1])], ctx(100, 2), null).output;
    expect(output[0]?.[0]).toBeCloseTo(0.45, 5);
    expect(output[1]?.[0]).toBeCloseTo(0.4, 5);
    expect(
      stage.push([sine(10)], ctx(100), { moduleId: "input-gain-dc", data: { lows: new Float64Array(1) } }).state
        .moduleId,
    ).toBe("input-gain-dc");

    const automation = {
      enabled: true,
      sections: [
        {
          index: 0,
          startSample: 0,
          endSample: 50,
          label: "verse" as const,
          confidence: 1,
          rmsDb: -20,
          centroidHz: 500,
        },
        {
          index: 1,
          startSample: 50,
          endSample: 100,
          label: "chorus" as const,
          confidence: 1,
          rmsDb: -18,
          centroidHz: 800,
        },
      ],
      state: { enabled: true, sections: [{ sectionId: 0, gainDb: 6, eqTiltDb: 3 }] },
      defaultGainDb: 0,
      defaultTiltDb: 0,
      smoothingSamples: 10,
    };
    const automated = new InputGainDcStage(1, [0, 0], automation, 100);
    const emitted = automated.push([sine(100, 440, 0.2)], ctx(100), null);
    expect(emitted.warnings).toContain("AUTOMATION_STEP_EXCEEDED");
    expect(emitted.output[0]?.length).toBe(100);
  });

  it("FilterStage / MonoBelowStage / DeHumStage 保持长度", () => {
    const highPass = { b0: 1, b1: -2, b2: 1, a1: -1.99, a2: 0.99 };
    const filter = new FilterStage(1, [highPass]);
    const filtered = filter.push([sine(50)], ctx(50), null);
    expect(filtered.output[0]?.length).toBe(50);
    const restored = filter.push([sine(10)], ctx(50), filtered.state);
    expect(restored.state.moduleId).toBe("filters");

    const mono = new MonoBelowStage(2, SR, 150);
    const stereo = mono.push([sine(64), sine(64, 220)], ctx(64, 2), null);
    expect(stereo.output[0]?.length).toBe(64);
    expect(stereo.output[1]?.length).toBe(64);
    const partial = mono.push([sine(8)], ctx(64, 2), null);
    expect(partial.output[1]?.length).toBe(0);

    const hum = new DeHumStage(1, SR, true, true);
    const hummed = hum.push([sine(32)], ctx(32), null);
    expect(hummed.warnings).toEqual(["DE_HUM_50", "DE_HUM_60"]);
    const continued = hum.push([sine(8)], ctx(32), hummed.state);
    expect(continued.warnings).toEqual([]);
    expect(continued.output[0]?.length).toBe(8);
  });
});

describe("立体声宽度与压缩", () => {
  const widthSettings: StereoWidthSettings = {
    enabled: true,
    widthPercent: 150,
    monoBelowHz: 120,
    lowWidthPercent: 0,
    midWidthPercent: 100,
    highWidthPercent: 120,
    correlationGuard: true,
  };

  it("宽度阶段输出双声道，触发相关度守卫", () => {
    const stage = new StereoWidthStage(widthSettings, SR, 2, 0.1);
    const input = [sine(256), Float32Array.from(sine(256)).reverse()];
    const emitted = stage.push(input, ctx(256, 2), null);
    expect(emitted.output).toHaveLength(2);
    expect(emitted.warnings).toContain("STEREO_CORRELATION_GUARD");
    const flushed = stage.flush(emitted.state, ctx(256, 2));
    expect(flushed.output.map((channel) => channel.length)).toEqual([0, 0]);
  });

  it("关闭或单声道时直通并给出提示", () => {
    const disabled = new StereoWidthStage({ ...widthSettings, enabled: false }, SR, 2, 1);
    expect(disabled.push([sine(8), sine(8)], ctx(8, 2), null).warnings).toEqual([]);
    const mono = new StereoWidthStage(widthSettings, SR, 1, 1);
    expect(mono.push([sine(8)], ctx(8), null).warnings).toContain("STEREO_MONO_BYPASS");
    const missingRight = new StereoWidthStage(widthSettings, SR, 2, 1);
    expect(missingRight.push([sine(8)], ctx(8, 2), null).warnings).toContain("STEREO_MONO_BYPASS");
  });

  const dynamics = (lookahead: number, bands: 1 | 4): DynamicsSettings => ({
    enabled: true,
    thresholdDb: -30,
    maxBoostDb: 4,
    ratio: 2,
    attackSamples: 48,
    releaseSamples: 480,
    bandCount: bands,
    crossoverHz: [200, 2000, 8000],
    lookaheadSamples: lookahead,
    stereoLink: true,
  });

  it("单段与四段压缩：前瞻冲刷后总长一致", () => {
    for (const bands of [1, 4] as const) {
      const stage = new CompressorStage(
        dynamics(32, bands),
        SR,
        2,
        0.5,
        bands === 1 ? "upward-compression" : "multiband-compression",
      );
      const input = [sine(400, 220, 0.4), sine(400, 330, 0.3)];
      const emitted = stage.push(input, ctx(400, 2), null);
      let total = emitted.output[0]?.length ?? 0;
      expect(emitted.warnings).toContain("DYNAMICS_SUM_OVER");
      const flushed = stage.flush(emitted.state, ctx(400, 2));
      total += flushed.output[0]?.length ?? 0;
      expect(total).toBe(400);
      if (bands === 4) {
        const noLookahead = new CompressorStage(dynamics(0, 4), SR, 2, 1, "multiband-compression");
        const out = noLookahead.push(input, ctx(400, 2), null);
        expect(out.output[0]?.length).toBe(400);
      }
    }
  });

  it("无前瞻时 flush 返回空输出", () => {
    const stage = new CompressorStage(dynamics(0, 1), SR, 1, 1, "upward-compression");
    const emitted = stage.push([sine(32)], ctx(32), null);
    const flushed = stage.flush(emitted.state, ctx(32));
    expect(flushed.output[0]?.length).toBe(0);
    const emptyFlush = stage.flush(null, ctx(32));
    expect(emptyFlush.output[0]?.length).toBe(0);
  });
});
