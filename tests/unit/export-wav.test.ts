import { describe, expect, it } from "vitest";
import { AudioLensError } from "../../src/core/errors";
import { buildWavExport } from "../../src/core/export/wav";
import { decodeWav, readWavHeader } from "../../src/core/audio/wav";
import { measure } from "../../src/core/measure/index";
import { createDefaultState } from "../../src/core/params/defaults";
import { setValue } from "../../src/core/params/store";
import type { ParamState } from "../../src/core/params/types";
import type { ProcessResult } from "../../src/core/process/types";

/**
 * 生成 2048 采样正弦。
 *
 * @param value 幅度
 * @returns 声道
 */
function sine(value = 0.4): Float32Array {
  const channel = new Float32Array(2048);
  for (let index = 0; index < channel.length; index += 1) {
    channel[index] = value * Math.sin((2 * Math.PI * 440 * index) / 48000);
  }
  return channel;
}

/**
 * 构造处理结果。
 *
 * @param samples 声道
 * @param sampleRate 采样率
 * @returns 处理结果
 */
function resultOf(samples: Float32Array[], sampleRate = 48000): ProcessResult {
  const metrics = measure(samples, sampleRate);
  return {
    samples,
    sampleRate,
    stages: [],
    metricsBefore: metrics,
    metricsAfter: metrics,
    warnings: [],
    deterministicFingerprint: "0000000000000000",
  };
}

/**
 * 构造参数。
 *
 * @param updates 更新项
 * @returns 参数状态
 */
function paramsWith(updates: Record<string, unknown> = {}): ParamState {
  let state = createDefaultState();
  for (const [key, value] of Object.entries(updates)) {
    state = setValue(state, key, value, "user", null);
  }
  return state;
}

describe("buildWavExport", () => {
  it("默认导出双声道 24-bit / 48kHz", () => {
    const exported = buildWavExport(resultOf([sine(), sine(0.2)]), createDefaultState(), "课堂录音.wav");
    expect(exported.fileName).toBe("课堂录音-audiolens.wav");
    expect(exported.channels).toBe(2);
    expect(exported.sampleRate).toBe(48000);
    expect(exported.bitDepth).toBe(24);
    const header = readWavHeader(exported.bytes);
    expect(header.audioFormat).toBe(1);
    expect(header.channels).toBe(2);
    expect(header.sampleRate).toBe(48000);
    expect(header.bitsPerSample).toBe(24);
    expect(header.dataLength).toBe(2048 * 2 * 3);
    const decoded = decodeWav(exported.bytes);
    expect(decoded.samples[0]).toHaveLength(2048);
  });

  it("单声道复制为双声道", () => {
    const exported = buildWavExport(resultOf([sine()]), createDefaultState(), "口播.wav");
    const decoded = decodeWav(exported.bytes);
    expect(decoded.channels).toBe(2);
    expect(decoded.samples[1]?.[100]).toBeCloseTo(decoded.samples[0]?.[100] ?? 0, 5);
  });

  it("16-bit 使用 PCM 头与 2 字节数据", () => {
    const exported = buildWavExport(resultOf([sine(), sine()]), paramsWith({ "output.bitDepth": "16" }), "a.wav");
    const header = readWavHeader(exported.bytes);
    expect(header.audioFormat).toBe(1);
    expect(header.bitsPerSample).toBe(16);
    expect(header.dataLength).toBe(2048 * 2 * 2);
  });

  it("32-bit float 头与数据长度", () => {
    let params = paramsWith({ "output.dither": "none" });
    params = setValue(params, "output.bitDepth", "32", "user", null);
    const exported = buildWavExport(resultOf([sine(), sine()]), params, "a.wav");
    const header = readWavHeader(exported.bytes);
    expect(header.audioFormat).toBe(3);
    expect(header.bitsPerSample).toBe(32);
    expect(header.dataLength).toBe(2048 * 2 * 4);
  });

  it("采样率不一致时重采样", () => {
    const exported = buildWavExport(resultOf([sine(), sine()]), paramsWith({ "output.sampleRate": "44100" }), "a.wav");
    const header = readWavHeader(exported.bytes);
    const expectedFrames = Math.round((2048 * 44100) / 48000);
    expect(header.sampleRate).toBe(44100);
    expect(header.dataLength).toBe(expectedFrames * 2 * 3);
    expect(exported.sampleRate).toBe(44100);
  });

  it("输出非法时拒绝导出", () => {
    const invalid = sine();
    invalid[10] = 1.2;
    expect(() => buildWavExport(resultOf([invalid, sine()]), createDefaultState(), "a.wav")).toThrowError(
      AudioLensError,
    );
    const nan = sine();
    nan[10] = Number.NaN;
    expect(() => buildWavExport(resultOf([nan, sine()]), createDefaultState(), "a.wav")).toThrowError(AudioLensError);
  });

  it("空结果、非法位深与非法采样率", () => {
    const base = resultOf([sine(), sine()]);
    expect(() =>
      buildWavExport({ ...base, samples: [new Float32Array(0)] }, createDefaultState(), "a.wav"),
    ).toThrowError(AudioLensError);
    const badDepth = createDefaultState();
    badDepth["output.bitDepth"] = { value: "20", source: "user", reason: null };
    expect(() => buildWavExport(base, badDepth, "a.wav")).toThrowError(AudioLensError);
    const badRate = createDefaultState();
    badRate["output.sampleRate"] = { value: Number.NaN, source: "user", reason: null };
    expect(() => buildWavExport(base, badRate, "a.wav")).toThrowError(AudioLensError);
  });
});
