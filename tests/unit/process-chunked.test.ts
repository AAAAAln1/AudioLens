/**
 * 分块一致性（C1–C5）与取消（E7）：分块处理与整段处理必须同结果。
 */
import { describe, expect, it } from "vitest";
import { createDefaultState } from "../../src/core/params/defaults";
import { setValue } from "../../src/core/params/store";
import type { ParamState } from "../../src/core/params/types";
import { processProduct } from "../../src/core/process/product-chain";
import { serializeStageState, deserializeStageState } from "../../src/core/process/chunked";
import { analyzeSpectrum, binForHz } from "../../src/core/visual/spectrogram";
import type { ProcessResult } from "../../src/core/process/types";

const SAMPLE_RATE = 48000;

/** 密集参数（覆盖全部有状态模块）。 */
export const DENSE_PARAMS: Readonly<Record<string, unknown>> = {
  "denoise.enabled": true,
  "dereverb.enabled": true,
  "deEsser.enabled": true,
  "transient.enabled": true,
  "transient.attackDb": 2,
  "saturation.enabled": true,
  "stereo.enabled": true,
  "dynamicEq.enabled": true,
  "filter.lowPassEnabled": true,
  "automation.enabled": false,
};

/**
 * 生成测试信号。
 *
 * @param seconds 时长
 * @param amplitude 幅度
 * @returns 声道
 */
function signal(seconds: number, amplitude = 1): Float32Array[] {
  const length = Math.round(SAMPLE_RATE * seconds);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const t = i / SAMPLE_RATE;
    left[i] = amplitude * (0.25 * Math.sin(2 * Math.PI * 220 * t) + 0.08 * Math.sin(2 * Math.PI * 1000 * t));
    right[i] = amplitude * (0.22 * Math.sin(2 * Math.PI * 220 * t + 0.3) + 0.05 * Math.sin(2 * Math.PI * 3000 * t));
  }
  return [left, right];
}

/**
 * 应用参数补丁。
 *
 * @param patch 补丁
 * @returns 参数
 */
function paramsWith(patch: Readonly<Record<string, unknown>>): ParamState {
  let params = createDefaultState();
  for (const [key, value] of Object.entries(patch)) {
    params = setValue(params, key, value as never, "user", null);
  }
  return params;
}

/**
 * 最大逐样本绝对误差。
 *
 * @param a 结果 A
 * @param b 结果 B
 * @returns 误差
 */
function maxSampleError(a: ProcessResult, b: ProcessResult): number {
  let maximum = 0;
  for (let c = 0; c < Math.min(a.samples.length, b.samples.length); c += 1) {
    const left = a.samples[c];
    const right = b.samples[c];
    if (!left || !right) {
      continue;
    }
    for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
      const difference = Math.abs((left[i] ?? 0) - (right[i] ?? 0));
      if (difference > maximum) {
        maximum = difference;
      }
    }
  }
  return maximum;
}

describe("C1 分块 vs 整段（逐样本）", () => {
  it("默认链：最大绝对误差 ≤1e-4", async () => {
    const channels = signal(1);
    const params = createDefaultState();
    const whole = await processProduct(channels, SAMPLE_RATE, params, { chunkSamples: channels[0]?.length });
    const chunked = await processProduct(channels, SAMPLE_RATE, params, { chunkSamples: 3333 });
    expect(maxSampleError(whole, chunked)).toBeLessThanOrEqual(1e-4);
  }, 120000);

  it("密集链（降噪/去混响/去齿音/瞬态/饱和/立体声/动态 EQ）：最大绝对误差 ≤1e-4", async () => {
    const channels = signal(0.8);
    const params = paramsWith(DENSE_PARAMS);
    const whole = await processProduct(channels, SAMPLE_RATE, params, { chunkSamples: channels[0]?.length });
    const chunked = await processProduct(channels, SAMPLE_RATE, params, { chunkSamples: 4096 });
    expect(maxSampleError(whole, chunked)).toBeLessThanOrEqual(1e-4);
  }, 180000);
});

describe("C2 分块 vs 整段（测量）", () => {
  it("LUFS ≤0.1 LU、真峰值 ≤0.1 dB、峰值 ≤0.01 dB", async () => {
    const channels = signal(1.2);
    const params = paramsWith({ "denoise.enabled": true, "dereverb.enabled": true });
    const whole = await processProduct(channels, SAMPLE_RATE, params, { chunkSamples: channels[0]?.length });
    const chunked = await processProduct(channels, SAMPLE_RATE, params, { chunkSamples: 5000 });
    expect(Math.abs(whole.metricsAfter.lufs - chunked.metricsAfter.lufs)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(whole.metricsAfter.truePeakDbtp - chunked.metricsAfter.truePeakDbtp)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(whole.metricsAfter.peakDb - chunked.metricsAfter.peakDb)).toBeLessThanOrEqual(0.01);
  }, 180000);
});

describe("C3 接缝检测", () => {
  it("块边界 ±2048 采样无 |Δ|>0.01 的阶跃（60Hz 素材）", async () => {
    const length = SAMPLE_RATE;
    const tone = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      tone[i] = 0.25 * Math.sin((2 * Math.PI * 60 * i) / SAMPLE_RATE);
    }
    const params = paramsWith({
      "eq.enabled": false,
      "dynamics.enabled": false,
      "loudness.enabled": false,
      "peak.declip": false,
      "peak.clipMix": 0,
    });
    const chunk = 12000;
    const result = await processProduct([tone, tone.slice()], SAMPLE_RATE, params, { chunkSamples: chunk });
    const output = result.samples[0] ?? new Float32Array(0);
    for (let boundary = chunk; boundary < output.length; boundary += chunk) {
      const from = Math.max(1, boundary - 2048);
      const to = Math.min(output.length, boundary + 2048);
      for (let i = from; i < to; i += 1) {
        const step = Math.abs((output[i] ?? 0) - (output[i - 1] ?? 0));
        expect(step).toBeLessThanOrEqual(0.01);
      }
    }
  }, 120000);

  it("接缝处最大阶跃不超过全局最大阶跃", async () => {
    const channels = signal(1);
    const result = await processProduct(channels, SAMPLE_RATE, createDefaultState(), { chunkSamples: 12000 });
    const output = result.samples[0] ?? new Float32Array(0);
    let globalStep = 0;
    for (let i = 1; i < output.length; i += 1) {
      globalStep = Math.max(globalStep, Math.abs((output[i] ?? 0) - (output[i - 1] ?? 0)));
    }
    for (let boundary = 12000; boundary < output.length; boundary += 12000) {
      const from = Math.max(1, boundary - 2048);
      const to = Math.min(output.length, boundary + 2048);
      let seamStep = 0;
      for (let i = from; i < to; i += 1) {
        seamStep = Math.max(seamStep, Math.abs((output[i] ?? 0) - (output[i - 1] ?? 0)));
      }
      expect(seamStep).toBeLessThanOrEqual(globalStep + 1e-9);
    }
  }, 120000);
});

describe("C4 频谱一致性", () => {
  it("1kHz 测试音目标 bin 能量误差 ≤0.5 dB", async () => {
    const length = SAMPLE_RATE;
    const tone = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      tone[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / SAMPLE_RATE);
    }
    const params = paramsWith({ "eq.enabled": true });
    const whole = await processProduct([tone, tone.slice()], SAMPLE_RATE, params, { chunkSamples: length });
    const chunked = await processProduct([tone, tone.slice()], SAMPLE_RATE, params, { chunkSamples: 8192 });
    const wholeSpectrum = analyzeSpectrum(whole.samples[0] ?? tone, length / 2, 4096);
    const chunkedSpectrum = analyzeSpectrum(chunked.samples[0] ?? tone, length / 2, 4096);
    const bin = binForHz(1000, 4096, SAMPLE_RATE);
    const error = Math.abs((wholeSpectrum[bin] ?? -120) - (chunkedSpectrum[bin] ?? -120));
    expect(error).toBeLessThanOrEqual(0.5);
  }, 120000);
});

describe("C5 确定性", () => {
  it("同输入同参数两次结果逐样本一致且指纹相同", async () => {
    const channels = signal(0.5);
    const params = createDefaultState();
    const first = await processProduct(channels, SAMPLE_RATE, params, { chunkSamples: 4096 });
    const second = await processProduct(channels, SAMPLE_RATE, params, { chunkSamples: 4096 });
    expect(first.deterministicFingerprint).toBe(second.deterministicFingerprint);
    expect(maxSampleError(first, second)).toBe(0);
  }, 120000);

  it("分块与整段指纹一致", async () => {
    const channels = signal(0.5);
    const params = createDefaultState();
    const whole = await processProduct(channels, SAMPLE_RATE, params, { chunkSamples: channels[0]?.length });
    const chunked = await processProduct(channels, SAMPLE_RATE, params, { chunkSamples: 2048 });
    expect(chunked.deterministicFingerprint).toBe(whole.deterministicFingerprint);
  }, 120000);
});

describe("输出完整性", () => {
  it("多 EQ 块时整段与流式输出总长度均等于输入", async () => {
    // 10 秒 = 480,000 采样，默认 EQ fftSize=4096 时 stride=131,072，跨 4 个块。
    const channels = signal(10, 0.2);
    const expected = channels[0]?.length ?? 0;
    const whole = await processProduct(channels, SAMPLE_RATE, createDefaultState(), { chunkSamples: 96000 });
    expect(whole.samples[0]?.length).toBe(expected);
    let streamed = 0;
    const streamedResult = await processProduct(channels, SAMPLE_RATE, createDefaultState(), {
      chunkSamples: 96000,
      onOutput: (chunk) => {
        streamed += chunk[0]?.length ?? 0;
      },
    });
    expect(streamed).toBe(expected);
    expect(streamedResult.samples).toHaveLength(0);
  }, 120000);
});

describe("E7 处理中取消", () => {
  it("中止后抛 PROCESS_ABORTED 且不返回部分结果", async () => {
    const channels = signal(2);
    const controller = new AbortController();
    const promise = processProduct(channels, SAMPLE_RATE, createDefaultState(), {
      chunkSamples: 2048,
      signal: controller.signal,
    });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
  }, 120000);
});

describe("阶段状态序列化", () => {
  it("TypedArray 状态可序列化并恢复", () => {
    const state = { moduleId: "filters", data: { z1: Float64Array.from([1, 2, 3]), label: "x" } };
    const raw = serializeStageState(state);
    expect(raw.moduleId).toBe("filters");
    const restored = deserializeStageState(raw, ["z1"]);
    expect(restored.moduleId).toBe("filters");
    expect(restored.data.z1).toBeInstanceOf(Float64Array);
    expect(Array.from(restored.data.z1 as Float64Array)).toEqual([1, 2, 3]);
    expect(restored.data.label).toBe("x");
  });

  it("模块 ID 不匹配时抛 CHUNK_STATE_INVALID", async () => {
    const { readStageData } = await import("../../src/core/process/chunked");
    expect(() => readStageData({ moduleId: "a", data: {} }, "b")).toThrowError();
  });
});
