import { describe, expect, it } from "vitest";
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
