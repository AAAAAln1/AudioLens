import { describe, expect, it } from "vitest";
import { lowPass } from "../../../src/core/dsp/biquad";
import { dynamicsSettings } from "../../../src/core/process/chain-stages";
import { CompressorStage } from "../../../src/core/process/chunk-stages/compressor-stage";
import { applyDynamics, bandFilters } from "../../../src/core/process/dynamics";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { ParamState } from "../../../src/core/params/types";
import { processProduct, PRODUCT_STAGE_NAMES } from "../../../src/core/process/product-chain";
import type { SectionMeasurement } from "../../../src/core/measure/sections";

/**
 * 生成测试信号。
 *
 * @param sampleRate 采样率
 * @param seconds 时长
 * @returns 双声道
 */
function signal(sampleRate: number, seconds: number): Float32Array[] {
  const length = Math.round(sampleRate * seconds);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const value = 0.25 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    left[i] = value + 0.05 * Math.sin((2 * Math.PI * 3000 * i) / sampleRate);
    right[i] = value - 0.05 * Math.sin((2 * Math.PI * 3000 * i) / sampleRate);
  }
  return [left, right];
}

/**
 * 设置参数。
 *
 * @param state 参数状态
 * @param key 键
 * @param value 值
 */
function setParam(state: ParamState, key: string, value: unknown): void {
  state[key] = { value, source: "user", reason: null };
}

describe("四分频动态处理", () => {
  it.each([
    { sampleRate: 8000, crossoverHz: [200, 2000, 8000], expected: [200, 2000, 3000] },
    { sampleRate: 8000, crossoverHz: [1000, 9000, 20000], expected: [1000, 2000, 3000] },
    { sampleRate: 16000, crossoverHz: [9000, 15000, 20000], expected: [2000, 4000, 6000] },
    { sampleRate: 44100, crossoverHz: [9000, 15000, 20000], expected: [9000, 15000, 20000] },
    { sampleRate: 48000, crossoverHz: [200, 2000, 8000], expected: [200, 2000, 8000] },
  ])("$sampleRate Hz 下 $crossoverHz 的分频系数与跨块输出", ({ sampleRate, crossoverHz, expected }) => {
    const settings = { ...dynamicsSettings(createDefaultState()), crossoverHz };
    expected.forEach((frequency, band) => {
      const sections = bandFilters(sampleRate, settings, band);
      expect(sections[sections.length - 1]).toEqual(lowPass(sampleRate, frequency, 0.7071));
    });
    for (const channelCount of [1, 2]) {
      const input = signal(sampleRate, 0.05).slice(0, channelCount);
      const whole = applyDynamics(input, sampleRate, settings);
      const stage = new CompressorStage(settings, sampleRate, channelCount, 1, "dynamics");
      const ctx = { sampleRate, channelCount, totalSamples: input[0]?.length ?? 0, inputStartSample: 0 };
      const first = stage.push(
        input.map((channel) => channel.slice(0, 173)),
        ctx,
        null,
      );
      const second = stage.push(
        input.map((channel) => channel.slice(173)),
        { ...ctx, inputStartSample: 173 },
        first.state,
      );
      whole.samples.forEach((channel, index) => {
        const output = [...(first.output[index] ?? []), ...(second.output[index] ?? [])];
        expect(output).toHaveLength(channel.length);
        expect(output.every((value, i) => Math.abs(value - (channel[i] ?? 0)) < 1e-6)).toBe(true);
      });
    }
  });

  it.each([
    [0, 2000, 8000],
    [200, 9000, 9000],
    [200, 9000, Infinity],
  ])("拒绝非法分频 %i/%i/%i", (...crossoverHz) => {
    const settings = { ...dynamicsSettings(createDefaultState()), crossoverHz };
    expect(() => applyDynamics(signal(8000, 0.05), 8000, settings)).toThrow(/分频点/);
    expect(() => new CompressorStage(settings, 8000, 2, 1, "dynamics")).toThrow(/分频点/);
  });

  it.each([8000, 11025, 16000, 44100, 48000])("默认产品链在 %i Hz 保持声道和长度", async (sampleRate) => {
    for (const channelCount of [1, 2]) {
      const input = signal(sampleRate, 0.1).slice(0, channelCount);
      const result = await processProduct(input, sampleRate, createDefaultState());
      expect(result.samples).toHaveLength(channelCount);
      for (const channel of result.samples) {
        expect(channel).toHaveLength(input[0]?.length ?? 0);
        expect(channel.every(Number.isFinite)).toBe(true);
        expect(channel.some((value) => value !== 0)).toBe(true);
      }
    }
  });
});

describe("产品处理链", () => {
  it("19 个阶段名称与顺序固定", async () => {
    const [left, right] = signal(48000, 0.3);
    if (!left || !right) {
      throw new Error("信号生成失败");
    }
    const result = await processProduct([left, right], 48000, createDefaultState());
    expect(result.stages.map((stage) => stage.name)).toEqual([...PRODUCT_STAGE_NAMES]);
    expect(result.samples).toHaveLength(2);
    expect(result.samples[0]).toHaveLength(left.length);
    expect(result.deterministicFingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it("同输入同参数指纹一致", async () => {
    const [left, right] = signal(16000, 0.2);
    if (!left || !right) {
      throw new Error("信号生成失败");
    }
    const first = await processProduct([left, right], 48000, createDefaultState());
    const second = await processProduct([left, right], 48000, createDefaultState());
    expect(first.deterministicFingerprint).toBe(second.deterministicFingerprint);
  });

  it("参考匹配与分段自动化可进入链路", async () => {
    const [left, right] = signal(16000, 0.25);
    if (!left || !right) {
      throw new Error("信号生成失败");
    }
    const state = createDefaultState();
    setParam(state, "reference.enabled", true);
    const sections: SectionMeasurement[] = [
      { index: 0, startSample: 0, endSample: 6000, label: "verse", confidence: 0.9, rmsDb: -20, centroidHz: 1000 },
      { index: 1, startSample: 6000, endSample: 12000, label: "chorus", confidence: 0.9, rmsDb: -14, centroidHz: 1500 },
    ];
    const result = await processProduct([left, right], 48000, state, {
      sections,
      automation: {
        enabled: true,
        sections: [
          { sectionId: 0, gainDb: 0, eqTiltDb: 0 },
          { sectionId: 1, gainDb: 0, eqTiltDb: 1 },
        ],
      },
      reference: { bandsDb: new Array(17).fill(0), lufs: -16, lra: 10, widthDb: -6 },
    });
    expect(result.warnings.some((warning) => warning.startsWith("REFERENCE_FINGERPRINT_"))).toBe(true);
    expect(result.stages).toHaveLength(19);
  });

  it("非法参数被拒绝", async () => {
    const [left] = signal(8000, 0.05);
    if (!left) {
      throw new Error("信号生成失败");
    }
    const state = createDefaultState();
    state["loudness.targetLufs"] = { value: 100, source: "user", reason: null };
    await expect(processProduct([left], 48000, state)).rejects.toThrow();
  });

  it("全部高级模块启用时输出有限且阶段完整", async () => {
    const [left, right] = signal(48000, 0.12);
    if (!left || !right) {
      throw new Error("信号生成失败");
    }
    const state = createDefaultState();
    for (const key of [
      "denoise.enabled",
      "dereverb.enabled",
      "dynamicEq.enabled",
      "deEsser.enabled",
      "transient.enabled",
      "saturation.enabled",
      "stereo.enabled",
    ]) {
      setParam(state, key, true);
    }
    setParam(state, "dynamicEq.bandCount", 2);
    setParam(state, "transient.attackDb", 2);
    setParam(state, "saturation.mix", 0.4);
    setParam(state, "stereo.width", 120);
    const result = await processProduct([left, right], 48000, state);
    expect(result.stages).toHaveLength(19);
    for (const sample of result.samples[0] ?? []) {
      expect(Number.isFinite(sample)).toBe(true);
    }
  });

  it("关闭动态与响度时仍保持阶段完整", async () => {
    const [left] = signal(16000, 0.05);
    if (!left) {
      throw new Error("信号生成失败");
    }
    const state = createDefaultState();
    setParam(state, "dynamics.enabled", false);
    setParam(state, "loudness.enabled", false);
    const result = await processProduct([left], 48000, state);
    expect(result.stages).toHaveLength(19);
    expect(result.samples[0]).toHaveLength(left.length);
  });

  it("爆音、哼声、低通与低频单声道化路径可执行", async () => {
    const length = 24000;
    const left = new Float32Array(length);
    const right = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      const hum = 0.4 * Math.sin((2 * Math.PI * 50 * i) / 48000);
      const tone = 0.1 * Math.sin((2 * Math.PI * 1000 * i) / 48000);
      left[i] = hum + tone;
      right[i] = hum + tone * 0.9;
    }
    left[5000] = 0.95;
    const state = createDefaultState();
    setParam(state, "filter.lowPassEnabled", true);
    setParam(state, "filter.monoBelowEnabled", true);
    const result = await processProduct([left, right], 48000, state);
    expect(result.stages).toHaveLength(19);
    expect(result.warnings).toContain("DE_HUM_50");
    for (const sample of result.samples[0] ?? []) {
      expect(Number.isFinite(sample)).toBe(true);
    }
  });
});
