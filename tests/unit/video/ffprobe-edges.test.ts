import { describe, expect, it, vi } from "vitest";
import { parseProbe, videoPackets } from "../../../src/core/video/ffprobe";

const format = { format_name: "mov,mp4", start_time: "2", duration: "1.000012" };
const video = { codec_type: "video", codec_name: "h264", width: 640, height: 360 };
const cover = { ...video, index: 0, disposition: { attached_pic: 1 } };

describe("ffprobe 包标志与流映射", () => {
  it("按有效包计数，忽略空行和无效前缀，兼容 CRLF 和丢弃标记", () => {
    expect(videoPackets("K_\r\n\r\nnoise\r\n_D\n__\nKD")).toEqual({ frameCount: 4, keyframeOrder: [0, 3] });
  });

  it("没有有效包时拒绝使用容器声明的帧数", () => {
    const json = JSON.stringify({ format, streams: [{ ...video, index: 0, nb_frames: "99" }] });
    expect(() => parseProbe(json, () => "K\ninvalid")).toThrowError(
      expect.objectContaining({ code: "EXTRACT_FAILED" }),
    );
  });

  it.each([{ format }, { streams: [], format: {} }, { streams: {}, format }])("拒绝残缺报告 %j", (report) => {
    const packets = vi.fn();
    expect(() => parseProbe(JSON.stringify(report), packets)).toThrowError(
      expect.objectContaining({ code: "DECODE_FAILED" }),
    );
    expect(packets).not.toHaveBeenCalled();
  });

  it("只有封面、无尺寸视频和字幕时不读取包", () => {
    const packets = vi.fn();
    const streams = [cover, { ...video, index: 1, height: 0 }, { index: 2, codec_type: "subtitle" }];
    expect(parseProbe(JSON.stringify({ format, streams }), packets)).toMatchObject({
      hasVideo: false,
      hasAudio: false,
    });
    expect(packets).not.toHaveBeenCalled();
  });

  it("仅探测首条有效画面，按容器起点换算偏移并保留后续流", () => {
    const streams = [
      cover,
      { index: 1, codec_type: "audio", codec_name: "aac", start_time: "1.75", sample_rate: "48000", channels: 2 },
      { ...video, index: 2, start_time: "2.5", duration: "1", r_frame_rate: "30000/1001", nb_frames: "99" },
      { ...video, index: 3, r_frame_rate: "0/0", nb_frames: "42" },
      { index: 4, codec_type: "audio", sample_rate: "N/A" },
      { ...video, index: 5, nb_frames: "N/A" },
    ];
    const packets = vi.fn(() => "K_\n__");
    const probe = parseProbe(JSON.stringify({ format, streams }), packets);
    expect(packets).toHaveBeenCalledTimes(1);
    expect(probe).toMatchObject({
      container: "mov,mp4",
      durationSamples: 48001,
      videoStreams: [
        { index: 2, start: 0.5, duration: 1, frameRate: 30000 / 1001, frameCount: 2, keyframeOrder: [0] },
        { index: 3, frameRate: 0, frameCount: 42 },
        { index: 5, frameRate: 0, frameCount: 0 },
      ],
      audioStreams: [
        { index: 1, start: -0.25, sampleRate: 48000, channels: 2 },
        { index: 4, codec: "", sampleRate: 0, channels: 0 },
      ],
    });
  });
});
