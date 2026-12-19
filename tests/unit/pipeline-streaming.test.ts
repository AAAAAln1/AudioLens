// @vitest-environment node
/**
 * 流式渲染编排：Worker 优先与主线程回退。
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/app/streaming-worker", () => ({ processStreamingInWorker: vi.fn() }));

import { renderStreaming } from "../../src/app/pipeline-streaming";
import { processStreamingInWorker } from "../../src/app/streaming-worker";
import { MemoryAudioSource } from "../../src/core/audio/AudioSource";
import { createWavStreamingSource } from "../../src/core/audio/streaming-source";
import { probeWavHeader } from "../../src/core/audio/wav";
import { encodeWav } from "../../src/core/audio/wav-encode";
import { createDefaultState } from "../../src/core/params/defaults";
import type { StreamProcessResult } from "../../src/app/streaming-jobs";

const SR = 48000;
const mockedWorker = vi.mocked(processStreamingInWorker);

/**
 * 构造内存来源。
 *
 * @param frames 帧数
 * @returns 来源
 */
function memorySource(frames: number): MemoryAudioSource {
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let index = 0; index < frames; index += 1) {
    const value = 0.2 * Math.sin((2 * Math.PI * 440 * index) / SR);
    left[index] = value;
    right[index] = -value;
  }
  return new MemoryAudioSource([left, right], SR, "clip.wav");
}

/**
 * 构造 WAV 流式来源。
 *
 * @param frames 帧数
 * @returns 来源
 */
function streamingSource(frames: number): ReturnType<typeof createWavStreamingSource> {
  const memory = memorySource(frames);
  const bytes = encodeWav([memory.samples[0] ?? new Float32Array(0), memory.samples[1] ?? new Float32Array(0)], {
    sampleRate: SR,
    bitDepth: 16,
  });
  const probe = probeWavHeader(bytes, { complete: true });
  if (!probe.header) {
    throw new Error("WAV 头解析失败");
  }
  return createWavStreamingSource(new Blob([bytes as unknown as BlobPart]), probe.header, "clip.wav", {
    blockSamples: 600,
  });
}

/**
 * 构造假的 Worker 产物。
 *
 * @returns 产物
 */
function fakeStream(): StreamProcessResult {
  return {
    result: { samples: [] } as unknown as StreamProcessResult["result"],
    blob: new Blob(["wav"]),
    peaks: { sampleRate: SR, length: 1200, channelCount: 2, maxAbs: 0.2, levels: [] },
    bitDepth: 16,
    fileName: "worker.wav",
  };
}

describe("renderStreaming", () => {
  it("内存来源直接走主线程分块导出", async () => {
    const rendered = await renderStreaming(memorySource(1200), SR, createDefaultState(), {
      chunkSamples: 600,
      fileName: "out.wav",
    });
    expect(rendered.blob.size).toBe(44 + 1200 * 2 * 3);
    expect(rendered.peaks.length).toBe(1200);
    expect(mockedWorker).not.toHaveBeenCalled();
  });

  it("WAV 来源 Worker 返回产物时直接采用", async () => {
    const stream = fakeStream();
    mockedWorker.mockResolvedValueOnce(stream);
    const rendered = await renderStreaming(streamingSource(1200), SR, createDefaultState(), {
      chunkSamples: 600,
      limitSamples: 1200,
      fileName: "out.wav",
    });
    expect(rendered).toBe(stream);
    expect(mockedWorker).toHaveBeenCalledTimes(1);
  });

  it("Worker 不可用时回退主线程并裁剪预览长度", async () => {
    mockedWorker.mockResolvedValueOnce(null);
    const rendered = await renderStreaming(streamingSource(2400), SR, createDefaultState(), {
      chunkSamples: 600,
      limitSamples: 1200,
    });
    expect(rendered.result.metricsAfter.samplesPerChannel).toBe(1200);
    expect(rendered.peaks.length).toBe(1200);
  });
});
