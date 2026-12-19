import { describe, expect, it, vi } from "vitest";
import {
  assertProbeUsable,
  buildProbe,
  type FFmpegBridge,
  type VideoProbe,
  UnavailableFfmpegBridge,
} from "../../../src/core/video/probe";
import { buildExtractArgs, extractAudio, extractOutputName } from "../../../src/core/video/extract";
import { buildMuxArgs, createMuxApprovalToken, muxOutputName, muxTracks } from "../../../src/core/video/mux";
import { assertMuxVerified, verifyMux } from "../../../src/core/video/verify";
import { FfmpegWorkerSession } from "../../../src/workers/ffmpeg.worker";

const VIDEO_STREAM = {
  index: 0,
  codec: "h264",
  width: 1920,
  height: 1080,
  frameRate: 30,
  frameCount: 900,
  keyframeOrder: [0, 30, 60, 90],
};

const AUDIO_STREAM = { index: 1, codec: "aac", sampleRate: 48000, channels: 2 };

const PROBE: VideoProbe = buildProbe({
  container: "mp4",
  videoStreams: [VIDEO_STREAM],
  audioStreams: [AUDIO_STREAM],
  durationSamples: 480000,
});

const BRIDGE: FFmpegBridge = {
  load: async () => undefined,
  probe: async () => PROBE,
  extract: async () => new Uint8Array([1, 2, 3]),
  mux: async () => new Uint8Array([4, 5, 6]),
};

describe("视频探测与提取", () => {
  it("构建探测并校验流", () => {
    expect(PROBE.hasVideo).toBe(true);
    expect(PROBE.hasAudio).toBe(true);
    expect(PROBE.videoCodec).toBe("h264");
    expect(PROBE.audioCodec).toBe("aac");
    assertProbeUsable(PROBE);
    const noVideo = buildProbe({
      container: "mp4",
      videoStreams: [],
      audioStreams: [AUDIO_STREAM],
      durationSamples: 1,
    });
    expect(() => assertProbeUsable(noVideo)).toThrow();
    const noAudio = buildProbe({
      container: "mp4",
      videoStreams: [VIDEO_STREAM],
      audioStreams: [],
      durationSamples: 1,
    });
    expect(() => assertProbeUsable(noAudio)).toThrow();
  });

  it("提取参数与输出名固定", () => {
    expect(buildExtractArgs("a.mp4", "a.wav")).toEqual([
      "-protocol_whitelist",
      "file",
      "-i",
      "a.mp4",
      "-map",
      "0:a:0",
      "-vn",
      "-af",
      "aresample=48000:async=1:first_pts=0",
      "-ac",
      "2",
      "-ar",
      "48000",
      "-c:a",
      "pcm_f32le",
      "a.wav",
    ]);
    expect(extractOutputName("demo.mov")).toBe("demo-audiolens.wav");
  });

  it("提取返回 WAV，异常转为 EXTRACT_FAILED", async () => {
    const result = await extractAudio(new Uint8Array([1]), BRIDGE);
    expect(Array.from(result.wav)).toEqual([1, 2, 3]);
    const failing: FFmpegBridge = { ...BRIDGE, extract: async () => Promise.reject(new Error("boom")) };
    await expect(extractAudio(new Uint8Array([1]), failing)).rejects.toMatchObject({ code: "EXTRACT_FAILED" });
  });
});

describe("音轨替换与验证", () => {
  it("封装参数与输出名固定", () => {
    const args = buildMuxArgs("in.mp4", "in.wav", "out.mp4");
    expect(args).toContain("-c:v");
    expect(args[args.indexOf("-c:v") + 1]).toBe("copy");
    expect(args[args.indexOf("-c:a") + 1]).toBe("aac");
    expect(args[args.indexOf("-b:a") + 1]).toBe("320k");
    expect(args).toContain("-movflags");
    expect(args).not.toContain("-shortest");
    expect(args).toContain("0:V:0");
    expect(args).toContain("1:a:0");
    expect(muxOutputName("clip.mp4")).toBe("clip-audiolens.mp4");
    expect(muxOutputName("clip.mov")).not.toBe("clip.mov");
    expect(createMuxApprovalToken("v", "a", "h")).toMatch(/^mux-/);
    expect(createMuxApprovalToken("v", "a", "h")).not.toBe(createMuxApprovalToken("v", "a", "h2"));
  });

  it("封装成功且不覆盖原文件", async () => {
    const result = await muxTracks(new Uint8Array([1]), new Uint8Array([2]), "clip.mp4", BRIDGE);
    expect(result.outputName).toBe("clip-audiolens.mp4");
    expect(Array.from(result.output)).toEqual([4, 5, 6]);
  });

  it("12 项验证通过，失败项被识别", () => {
    const good = verifyMux({
      outputBytes: 100,
      before: PROBE,
      after: PROBE,
      lufs: -16,
      targetLufs: -16,
      truePeakDbtp: -1.2,
      originalSamples: 480000,
      processedSamples: 480000,
    });
    expect(good.pass).toBe(true);
    expect(good.failures).toEqual([]);
    const bad = verifyMux({
      outputBytes: 0,
      before: PROBE,
      after: {
        ...PROBE,
        videoStreams: [{ ...VIDEO_STREAM, codec: "vp9", keyframeOrder: [0, 1] }],
        sampleRate: 44100,
        channels: 1,
      },
      lufs: -20,
      targetLufs: -16,
      truePeakDbtp: -0.5,
      originalSamples: 480000,
      processedSamples: 490000,
    });
    expect(bad.pass).toBe(false);
    expect(bad.failures).toContain("VIDEO_CODEC_CHANGED");
    expect(bad.failures).toContain("VIDEO_KEYFRAME_ORDER_CHANGED");
    expect(bad.failures).toContain("AUDIO_SAMPLE_RATE_INVALID");
    expect(bad.failures).toContain("AUDIO_CHANNELS_INVALID");
    expect(bad.failures).toContain("AUDIO_SAMPLE_COUNT_MISMATCH");
    expect(bad.failures).toContain("AUDIO_LUFS_MISS");
    expect(bad.failures).toContain("AUDIO_TRUE_PEAK_OVER");
    expect(() => assertMuxVerified(bad)).toThrow();
  });
});

describe("ffmpeg Worker 协议", () => {
  it("无资产时返回 FFMPEG_MISSING", async () => {
    const session = new FfmpegWorkerSession(new UnavailableFfmpegBridge());
    const response = await session.handle({ id: 1, type: "probe", bytes: new Uint8Array([1]) });
    expect(response.type).toBe("error");
    if (response.type === "error") {
      expect(response.code).toBe("FFMPEG_MISSING");
    }
  });

  it("探测与提取成功，abort 返回 aborted", async () => {
    const session = new FfmpegWorkerSession(BRIDGE);
    const probe = await session.handle({ id: 2, type: "probe", bytes: new Uint8Array([1]) });
    expect(probe.type).toBe("probe");
    const extract = await session.handle({ id: 3, type: "extract", bytes: new Uint8Array([1]) });
    expect(extract.type).toBe("extract");
    const abort = await session.handle({ id: 4, type: "abort" });
    expect(abort.type).toBe("aborted");
  });

  it("超过 maxVideoBytes 被拒绝", async () => {
    const session = new FfmpegWorkerSession(BRIDGE);
    const huge = { byteLength: 2_000_000_000 } as unknown as Uint8Array;
    const response = await session.handle({ id: 5, type: "probe", bytes: huge });
    expect(response.type).toBe("error");
    if (response.type === "error") {
      expect(response.code).toBe("VIDEO_TOO_LARGE");
    }
  });

  it("warm 加载内核一次，后续任务复用不再重复加载", async () => {
    const load = vi.fn(async () => undefined);
    const session = new FfmpegWorkerSession({ ...BRIDGE, load });
    const ready = await session.handle({ id: 1, type: "warm" });
    expect(ready).toEqual({ id: 1, type: "ready" });
    const probe = await session.handle({ id: 2, type: "probe", bytes: new Uint8Array([1]) });
    expect(probe.type).toBe("probe");
    const extract = await session.handle({ id: 3, type: "extract", bytes: new Uint8Array([1]) });
    expect(extract.type).toBe("extract");
    expect(load).toHaveBeenCalledTimes(1);
  });
});
