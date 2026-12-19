import { assert, describe, expect, it, vi } from "vitest";
import limits from "../../../config/limits.json";
import { decodeWav } from "../../../src/core/audio/wav";
import { encodeWav } from "../../../src/core/audio/wav-encode";
import { buildProbe, type FFmpegBridge } from "../../../src/core/video/probe";
import { checkVideoSize, renderSize, renderVideo, type VideoRender } from "../../../src/core/video/render";

const before = buildProbe({
  container: "mp4",
  durationSamples: 48000,
  videoStreams: [{ index: 0, codec: "h264" }],
  audioStreams: [{ index: 1, codec: "aac", sampleRate: 48000, channels: 2 }],
});

function fixture() {
  const samples = [new Float32Array(48000), new Float32Array(48000)];
  const job: VideoRender = {
    before,
    video: new Uint8Array([1, 2]),
    videoName: "demo.mov",
    audio: { samples, sampleRate: 48000 },
    originalSamples: 48000,
    targetLufs: -120,
  };
  const output = new Uint8Array([3, 4]);
  const bridge = {
    load: vi.fn<FFmpegBridge["load"]>(),
    mux: vi.fn<FFmpegBridge["mux"]>().mockResolvedValue(output),
    probe: vi.fn<FFmpegBridge["probe"]>().mockResolvedValue(before),
    extract: vi
      .fn<FFmpegBridge["extract"]>()
      .mockResolvedValue(encodeWav(samples, { sampleRate: 48000, bitDepth: 32 })),
  };
  return { job, bridge, output, report: vi.fn() };
}

describe("视频渲染边界", () => {
  it("按视图实际长度、双声道和 WAV 头计费，Blob 按原始字节计费", () => {
    const { job } = fixture();
    expect(renderSize({ ...job, video: new Uint8Array(100).subarray(5, 8) })).toBe(3 + 44 + 48000 * 2 * 4);
    expect(renderSize({ ...job, video: new Blob(["abc"]), audio: new Blob(["de"]) })).toBe(5);
    expect(() => checkVideoSize(limits.maxVideoBytes)).not.toThrow();
  });

  it.each([limits.maxVideoBytes + 1, NaN, Infinity, -Infinity])("拒绝越界大小 %s", (bytes) => {
    expect(() => checkVideoSize(bytes)).toThrowError(expect.objectContaining({ code: "VIDEO_TOO_LARGE" }));
  });

  it("原片刚好达到上限时，合计超限应在封装前停止", async () => {
    const { job, bridge, report } = fixture();
    const video = new Blob();
    vi.spyOn(video, "size", "get").mockReturnValue(limits.maxVideoBytes);
    await expect(renderVideo({ ...job, video }, bridge, report)).rejects.toMatchObject({ code: "VIDEO_TOO_LARGE" });
    expect(bridge.mux).not.toHaveBeenCalled();
  });

  it("静音映射为 -120，PCM 编为浮点 WAV，复核使用成片字节", async () => {
    const { job, bridge, report, output } = fixture();
    await expect(renderVideo(job, bridge, report)).resolves.toEqual({ output, outputName: "demo-audiolens.mp4" });
    const wav = bridge.mux.mock.calls[0]?.[1];
    assert(wav instanceof Uint8Array);
    expect(new DataView(wav.buffer, wav.byteOffset).getUint16(34, true)).toBe(32);
    expect(decodeWav(wav).samples[0]).toHaveLength(48000);
    expect(bridge.probe).toHaveBeenCalledWith(output);
    expect(bridge.extract).toHaveBeenCalledWith(output);
    expect(report).toHaveBeenCalledWith("核对画面、时长和音量");
  });

  it("Blob 直接交给封装器，成片缺音轨则停止提取", async () => {
    const { job, bridge, report } = fixture();
    const audio = new Blob(["wav"]);
    bridge.probe.mockResolvedValue(buildProbe({ ...before, audioStreams: [] }));
    await expect(renderVideo({ ...job, audio }, bridge, report)).rejects.toMatchObject({ code: "NO_AUDIO_STREAM" });
    expect(bridge.mux.mock.calls[0]?.[1]).toBe(audio);
    expect(bridge.extract).not.toHaveBeenCalled();
  });

  it("以成片采样数判定偏差", async () => {
    const { job, bridge, report } = fixture();
    await expect(renderVideo({ ...job, originalSamples: 50049 }, bridge, report)).rejects.toThrow(
      "AUDIO_SAMPLE_COUNT_MISMATCH",
    );
  });

  it("成片比输入更响且峰值超限时优先提示降低真峰值", async () => {
    const { job, bridge, report } = fixture();
    const tone = Float32Array.from({ length: 48000 }, (_, i) => Math.sin((2 * Math.PI * i) / 48));
    bridge.extract.mockResolvedValue(encodeWav([tone, tone], { sampleRate: 48000, bitDepth: 32 }));
    await expect(renderVideo(job, bridge, report)).rejects.toMatchObject({
      code: "MUX_VERIFY_FAILED",
      message: expect.stringContaining("调低 1 dB"),
    });
  });
});
