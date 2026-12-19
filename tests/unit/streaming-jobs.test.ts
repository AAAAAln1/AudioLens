// @vitest-environment node
/**
 * 流式处理任务：来源 → 分块处理 → WAV Blob + 峰值金字塔。
 */
import { describe, expect, it } from "vitest";
import { MemoryAudioSource } from "../../src/core/audio/AudioSource";
import { createDefaultState } from "../../src/core/params/defaults";
import { setValue } from "../../src/core/params/store";
import type { ParamState } from "../../src/core/params/types";
import { processSourceToWav } from "../../src/app/streaming-jobs";

const SR = 48000;

/**
 * 生成测试来源。
 *
 * @param frames 帧数
 * @returns 来源
 */
function source(frames = 4800): MemoryAudioSource {
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    const value = 0.2 * Math.sin((2 * Math.PI * 440 * i) / SR);
    left[i] = value;
    right[i] = -value;
  }
  return new MemoryAudioSource([left, right], SR, "stream.wav");
}

/**
 * 设置输出位深与抖动。
 *
 * @param value 位深文本
 * @returns 参数
 */
function paramsWithBitDepth(value: string): ParamState {
  let params = createDefaultState();
  params = setValue(params, "output.dither", value === "16" ? "tpdf" : "none", "user", null);
  params = setValue(params, "output.bitDepth", value, "user", null);
  return params;
}

/**
 * 绕过 Schema 构造非法位深（用于测试写出层防御）。
 *
 * @param value 位深文本
 * @returns 参数
 */
function paramsWithRawBitDepth(value: string): ParamState {
  const params = createDefaultState();
  return { ...params, "output.bitDepth": { ...params["output.bitDepth"], value } };
}

describe("processSourceToWav", () => {
  it("默认 24-bit：生成 Blob、峰值与处理结果", async () => {
    const input = source();
    const rendered = await processSourceToWav(input, SR, createDefaultState(), {
      chunkSamples: 2400,
      fileName: "voice.wav",
    });
    expect(rendered.bitDepth).toBe(24);
    expect(rendered.blob.type).toBe("audio/wav");
    expect(rendered.blob.size).toBe(44 + 4800 * 2 * 3);
    expect(rendered.result.samples).toHaveLength(0);
    expect(rendered.result.metricsAfter.samplesPerChannel).toBe(4800);
    expect(rendered.peaks.length).toBe(4800);
    expect(rendered.peaks.channelCount).toBe(2);
    expect(rendered.fileName).toContain(".wav");
    input.dispose();
  });

  it("16-bit 与 32-bit 位深生效", async () => {
    const sixteen = await processSourceToWav(source(1200), SR, paramsWithBitDepth("16"), { chunkSamples: 600 });
    expect(sixteen.bitDepth).toBe(16);
    expect(sixteen.blob.size).toBe(44 + 1200 * 2 * 2);
    const thirtyTwo = await processSourceToWav(source(1200), SR, paramsWithBitDepth("32"), { chunkSamples: 600 });
    expect(thirtyTwo.bitDepth).toBe(32);
    expect(thirtyTwo.blob.size).toBe(44 + 1200 * 2 * 4);
  });

  it("非法位深抛 EXPORT_FAILED", async () => {
    await expect(
      processSourceToWav(source(64), SR, paramsWithRawBitDepth("8"), { chunkSamples: 32 }),
    ).rejects.toMatchObject({ code: "EXPORT_FAILED" });
  });

  it("中止信号会取消处理", async () => {
    const controller = new AbortController();
    const promise = processSourceToWav(source(48000), SR, createDefaultState(), {
      chunkSamples: 4800,
      signal: controller.signal,
    });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
  });
});
