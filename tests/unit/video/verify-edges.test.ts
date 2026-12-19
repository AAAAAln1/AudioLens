import { describe, expect, it } from "vitest";
import { buildProbe } from "../../../src/core/video/probe";
import { assertMuxVerified, verifyMux, type MuxVerifyInput } from "../../../src/core/video/verify";

const video = {
  index: 0,
  codec: "h264",
  width: 640,
  height: 480,
  frameRate: 30,
  frameCount: 30,
  keyframeOrder: [0, 15],
  start: 0,
  duration: 1,
};
const audio = { index: 1, codec: "aac", channels: 2, sampleRate: 48000 };
const before = buildProbe({ container: "mp4", durationSamples: 48000, videoStreams: [video], audioStreams: [audio] });
const input: MuxVerifyInput = {
  before,
  after: before,
  outputBytes: 1,
  originalSamples: 48000,
  processedSamples: 48000,
  targetLufs: 0,
  lufs: 0,
  truePeakDbtp: -1,
};

describe("成片验证容差", () => {
  it("非零基准上恰好 2 ms 和 0.3 LU 的差值也能通过", () => {
    const after = buildProbe({ ...before, videoStreams: [{ ...video, duration: 1.002 }] });
    expect(verifyMux({ ...input, after, lufs: -15.7, targetLufs: -16 }).pass).toBe(true);
  });

  it.each([-1, 1])("允许两个方向的临界值，方向 %i", (sign) => {
    const after = buildProbe({ ...before, videoStreams: [{ ...video, start: sign * 0.002 }] });
    const report = verifyMux({ ...input, after, processedSamples: 48000 + sign * 2048, lufs: sign * 0.3 });
    expect(report).toEqual({ pass: true, failures: [] });
    expect(() => assertMuxVerified(report)).not.toThrow();
  });

  it.each([
    [{ start: -0.002001 }, "VIDEO_TIMING_CHANGED"],
    [{ duration: 1.002001 }, "VIDEO_TIMING_CHANGED"],
    [{ codec: "hevc" }, "VIDEO_CODEC_CHANGED"],
    [{ width: 641 }, "VIDEO_RESOLUTION_CHANGED"],
    [{ height: 481 }, "VIDEO_RESOLUTION_CHANGED"],
    [{ frameRate: 29.97 }, "VIDEO_FRAMERATE_CHANGED"],
    [{ frameCount: 29 }, "VIDEO_FRAMECOUNT_CHANGED"],
    [{ keyframeOrder: [0, 16] }, "VIDEO_KEYFRAME_ORDER_CHANGED"],
    [{ keyframeOrder: [0] }, "VIDEO_KEYFRAME_ORDER_CHANGED"],
  ] as const)("画面变化 %j 只报告 %s", (change, failure) => {
    const after = buildProbe({ ...before, videoStreams: [{ ...video, ...change }] });
    expect(verifyMux({ ...input, after })).toEqual({ pass: false, failures: [failure] });
  });

  it.each([
    [{ outputBytes: 0 }, "OUTPUT_EMPTY"],
    [{ outputBytes: Infinity }, "OUTPUT_EMPTY"],
    [{ processedSamples: Infinity, originalSamples: Infinity }, "AUDIO_SAMPLE_COUNT_MISMATCH"],
    [{ processedSamples: 45951 }, "AUDIO_SAMPLE_COUNT_MISMATCH"],
    [{ processedSamples: 50049 }, "AUDIO_SAMPLE_COUNT_MISMATCH"],
    [{ processedSamples: 0, originalSamples: 1 }, "AUDIO_SAMPLE_COUNT_MISMATCH"],
    [{ processedSamples: 1, originalSamples: 0 }, "AUDIO_SAMPLE_COUNT_MISMATCH"],
    [{ lufs: -0.300001 }, "AUDIO_LUFS_MISS"],
    [{ lufs: NaN }, "AUDIO_LUFS_MISS"],
    [{ targetLufs: Infinity }, "AUDIO_LUFS_MISS"],
    [{ truePeakDbtp: -0.999999 }, "AUDIO_TRUE_PEAK_OVER"],
    [{ truePeakDbtp: -Infinity }, "AUDIO_TRUE_PEAK_OVER"],
  ] as const)("输入 %j 只报告 %s", (change, failure) => {
    expect(verifyMux({ ...input, ...change })).toEqual({ pass: false, failures: [failure] });
  });

  it.each([
    { videoStreams: [video, { ...video, index: 2 }] },
    { audioStreams: [audio, { ...audio, index: 2 }] },
    { audioStreams: [{ ...audio, codec: "opus" }] },
  ])("拒绝额外轨道或非 AAC 编码 %j", (change) => {
    const after = buildProbe({ ...before, ...change });
    expect(verifyMux({ ...input, after }).failures).toEqual(["OUTPUT_TRACKS_INVALID"]);
  });

  it("缺失两种流时聚合全部失败项并在异常中保留原因", () => {
    const after = buildProbe({ ...before, videoStreams: [], audioStreams: [] });
    const report = verifyMux({ ...input, after });
    expect(report.failures).toEqual([
      "VIDEO_STREAM_MISSING",
      "AUDIO_STREAM_MISSING",
      "OUTPUT_TRACKS_INVALID",
      "AUDIO_SAMPLE_RATE_INVALID",
      "AUDIO_CHANNELS_INVALID",
    ]);
    expect(() => assertMuxVerified(report)).toThrowError(report.failures.join(", "));
  });
});
