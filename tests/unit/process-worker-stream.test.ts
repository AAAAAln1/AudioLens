// @vitest-environment node
/**
 * 流式 Worker 会话：Worker 内重建来源、分块处理并返回 WAV 产物。
 */
import { describe, expect, it } from "vitest";
import { probeWavHeader } from "../../src/core/audio/wav";
import { encodeWav } from "../../src/core/audio/wav-encode";
import { createDefaultState } from "../../src/core/params/defaults";
import { ProcessWorkerSession, type ProcessWorkerResponse } from "../../src/workers/process.worker";

const SR = 48000;
const FRAMES = 2400;

/**
 * 构造真实 WAV。
 *
 * @returns 字节与头
 */
function wavBytes(): { bytes: Uint8Array; header: NonNullable<ReturnType<typeof probeWavHeader>["header"]> } {
  const left = new Float32Array(FRAMES);
  const right = new Float32Array(FRAMES);
  for (let index = 0; index < FRAMES; index += 1) {
    const value = 0.2 * Math.sin((2 * Math.PI * 440 * index) / SR);
    left[index] = value;
    right[index] = -value;
  }
  const bytes = encodeWav([left, right], { sampleRate: SR, bitDepth: 16 });
  const probe = probeWavHeader(bytes, { complete: true });
  if (!probe.header) {
    throw new Error("WAV 头解析失败");
  }
  return { bytes, header: probe.header };
}

describe("ProcessWorkerSession 流式请求", () => {
  it("在 Worker 内完成分块处理并返回 WAV、峰值与进度", async () => {
    const { bytes, header } = wavBytes();
    const messages: ProcessWorkerResponse[] = [];
    const session = new ProcessWorkerSession((message) => messages.push(message));
    await session.handle({
      type: "stream",
      requestId: "stream-1",
      file: new Blob([bytes as unknown as BlobPart], { type: "audio/wav" }),
      header,
      name: "clip.wav",
      params: createDefaultState(),
      sampleRate: SR,
      chunkSamples: 600,
      fileName: "out.wav",
    });
    const result = messages.find((message) => message.type === "stream-result");
    expect(result).toBeTruthy();
    if (!result || result.type !== "stream-result") {
      throw new Error("缺少 stream-result");
    }
    expect(result.stream.result.samples).toHaveLength(0);
    expect(result.stream.result.metricsAfter.samplesPerChannel).toBe(FRAMES);
    expect(result.stream.blob.size).toBe(44 + FRAMES * 2 * 3);
    expect(result.stream.peaks.length).toBe(FRAMES);
    expect(result.stream.bitDepth).toBe(24);
    expect(result.stream.fileName).toContain(".wav");
    expect(messages.some((message) => message.type === "progress")).toBe(true);
    expect(messages.some((message) => message.type === "error")).toBe(false);
  });

  it("limitSamples 只处理前 N 个采样（预览）", async () => {
    const { bytes, header } = wavBytes();
    const messages: ProcessWorkerResponse[] = [];
    const session = new ProcessWorkerSession((message) => messages.push(message));
    await session.handle({
      type: "stream",
      requestId: "stream-2",
      file: new Blob([bytes as unknown as BlobPart], { type: "audio/wav" }),
      header,
      name: "clip.wav",
      params: createDefaultState(),
      sampleRate: SR,
      chunkSamples: 600,
      limitSamples: 1200,
    });
    const result = messages.find((message) => message.type === "stream-result");
    if (!result || result.type !== "stream-result") {
      throw new Error("缺少 stream-result");
    }
    expect(result.stream.result.metricsAfter.samplesPerChannel).toBe(1200);
    expect(result.stream.peaks.length).toBe(1200);
  });
});
