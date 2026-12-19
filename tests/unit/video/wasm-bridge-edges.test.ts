import createCore, { type FFmpegCore } from "@ffmpeg/core";
import { describe, expect, it, vi } from "vitest";
import limits from "../../../config/limits.json";
import { buildProbe, type StreamInfo } from "../../../src/core/video/probe";
import { WasmBridge } from "../../../src/core/video/wasm-bridge";

vi.mock("@ffmpeg/core", () => ({ default: vi.fn() }));
vi.mock("@ffmpeg/core/wasm?url", () => ({ default: "./core-hash.wasm" }));

async function fixture(withProgress = true) {
  const FS = {
    filesystems: { WORKERFS: {} },
    mkdir: vi.fn(),
    rmdir: vi.fn(),
    mount: vi.fn(),
    unmount: vi.fn(),
    writeFile: vi.fn(),
    readFile: vi.fn<FFmpegCore["FS"]["readFile"]>().mockReturnValue(new Uint8Array([7])),
    unlink: vi.fn(),
    stat: vi.fn(() => ({ size: 1 })),
  };
  const core = {
    FS,
    reset: vi.fn(),
    exec: vi.fn<FFmpegCore["exec"]>().mockReturnValue(0),
    ffprobe: vi.fn<FFmpegCore["ffprobe"]>().mockReturnValue(-1),
    setLogger: vi.fn<FFmpegCore["setLogger"]>(),
    setProgress: vi.fn<FFmpegCore["setProgress"]>(),
  };
  vi.mocked(createCore).mockResolvedValueOnce(core);
  const bridge = new WasmBridge();
  const report = vi.fn();
  await bridge.load(withProgress ? report : undefined);
  return { bridge, core, FS, report };
}

function posterProbe(stream: Partial<StreamInfo>) {
  return buildProbe({
    container: "mp4",
    durationSamples: 12 * 48000,
    videoStreams: [{ index: 0, codec: "h264", ...stream }],
    audioStreams: [],
  });
}

// 背景恰好处于灰度阈值，仅前 bright 个像素超过阈值。
function grayFrame(bright: number) {
  return new Uint8Array(32 * 18).fill(24).fill(25, 0, bright);
}

describe("WasmBridge.poster", () => {
  it.each([
    [{ start: 2, duration: 100 }, "14.000"],
    [{ start: 2 }, "4.100"],
    [{ start: -1, duration: 5 }, "1.050"],
    [{ duration: 296.3, frameRate: 30, keyframeOrder: [0, 150, 300, 450] }, "15.000"],
    [{ duration: 0, frameRate: 25, keyframeOrder: [0, 25, 75] }, "3.000"],
  ] as const)("按流起点和可用时长定位 %o，首帧合格即停止", async (stream, time) => {
    const { bridge, core, FS } = await fixture();
    FS.readFile.mockReturnValueOnce(grayFrame(46));
    const poster = bridge.poster(new Blob(), posterProbe(stream));
    expect(poster).toMatchObject({ type: "image/jpeg", size: 1 });
    expect(core.exec).toHaveBeenCalledOnce();
    const [args] = core.exec.mock.calls;
    const seek = args.indexOf("-ss");
    expect(args.slice(seek, seek + 4)).toEqual(["-ss", time, "-i", "/src-media/media"]);
    expect(args).toEqual(expect.arrayContaining(["0:V:0", "poster.jpg", "scale=32:18", "gray", "poster.gray"]));
    expect(FS.unmount).toHaveBeenCalledWith("/src-media");
  });

  it("仅有角标的黑场跳过 JPEG，改取中段画面", async () => {
    const { bridge, core, FS } = await fixture();
    FS.readFile.mockReturnValueOnce(grayFrame(45)).mockReturnValueOnce(grayFrame(46));
    expect(bridge.poster(new Uint8Array(), posterProbe({ start: 2 }))).toBeInstanceOf(Blob);
    expect(core.exec.mock.calls.map((args) => args[args.indexOf("-ss") + 1])).toEqual(["4.100", "7.800"]);
    expect(FS.readFile.mock.calls).toEqual([["poster.gray"], ["poster.gray"], ["poster.jpg"]]);
  });

  it.each([{ duration: 0.1 }, { frameCount: 1 }, { duration: NaN }])(
    "短片、单帧或时长无效时仅取首帧 %o",
    async (stream) => {
      const { bridge, core, FS } = await fixture();
      FS.readFile.mockReturnValue(grayFrame(0));
      expect(bridge.poster(new Uint8Array(), posterProbe(stream))).toBeNull();
      expect(core.exec).toHaveBeenCalledOnce();
      expect(core.exec.mock.calls[0]).not.toContain("-ss");
      expect(FS.readFile.mock.calls).toEqual([["poster.gray"]]);
    },
  );

  it("定位失败且中段灰度帧截断时，最后一次不寻址仍可取图", async () => {
    const { bridge, core, FS } = await fixture();
    core.exec.mockReturnValueOnce(1);
    FS.readFile.mockReturnValueOnce(grayFrame(576).slice(1)).mockReturnValueOnce(grayFrame(46));
    expect(bridge.poster(new Uint8Array(), posterProbe({}))).toBeInstanceOf(Blob);
    expect(core.exec.mock.calls.map((args) => args.includes("-ss"))).toEqual([true, true, false]);
    expect(core.reset).toHaveBeenCalledTimes(3);
    expect(FS.unlink.mock.calls.flat()).toEqual([...Array(3).fill(["poster.jpg", "poster.gray"]).flat(), "media"]);
  });

  it("执行异常、读图异常及空 JPEG 均可降级，临时文件缺失不妨碍清理", async () => {
    const { bridge, core, FS } = await fixture();
    core.exec.mockImplementationOnce(() => {
      throw new Error("decode");
    });
    FS.unlink.mockImplementationOnce(() => {
      throw new Error("missing");
    });
    FS.readFile
      .mockReturnValueOnce(grayFrame(46))
      .mockImplementationOnce(() => {
        throw new Error("read");
      })
      .mockReturnValueOnce(grayFrame(46))
      .mockReturnValueOnce(new Uint8Array());
    expect(bridge.poster(new Blob(), posterProbe({}))).toBeNull();
    expect(FS.readFile).toHaveBeenCalledTimes(4);
    expect(FS.unlink.mock.calls.flat()).toEqual(Array(3).fill(["poster.jpg", "poster.gray"]).flat());
    expect(core.reset).toHaveBeenCalledTimes(3);
    expect(FS.unmount).toHaveBeenCalledWith("/src-media");
    expect(FS.rmdir).toHaveBeenCalledWith("/src-media");
  });

  it("输入写入失败时直接返回空封面", async () => {
    const { bridge, core, FS } = await fixture();
    FS.writeFile.mockImplementationOnce(() => {
      throw new Error("write");
    });
    expect(bridge.poster(new Uint8Array(), posterProbe({}))).toBeNull();
    expect(core.exec).not.toHaveBeenCalled();
  });
});

describe("WASM 桥接边界", () => {
  it("未提供进度回调时仍能读回恰好达到上限的文件", async () => {
    const { bridge, FS } = await fixture(false);
    FS.stat.mockReturnValue({ size: limits.maxVideoBytes });
    await expect(bridge.extract(new Uint8Array([1]))).resolves.toEqual(new Uint8Array([7]));
    expect(FS.readFile).toHaveBeenCalledWith("track.wav");
  });

  it("核心初始化失败时返回组件错误", async () => {
    vi.mocked(createCore).mockRejectedValueOnce(new Error("load"));
    await expect(new WasmBridge().load()).rejects.toMatchObject({ code: "FFMPEG_MISSING" });
  });

  it("ffprobe 返回 -1 但报告有效时读取两次，忽略 Aborted() 和标准输出", async () => {
    const { bridge, core, FS } = await fixture();
    const json = JSON.stringify({
      format: { format_name: "mp4" },
      streams: [{ index: 0, codec_type: "video", width: 320, height: 240 }],
    });
    const encoder = new TextEncoder();
    FS.readFile.mockReturnValueOnce(encoder.encode(json)).mockReturnValueOnce(encoder.encode("K_\n__"));
    core.ffprobe.mockImplementation(() => {
      const log = core.setLogger.mock.lastCall?.[0];
      log?.({ type: "stderr", message: "Aborted()" });
      log?.({ type: "stdout", message: "info" });
      return -1;
    });
    const bytes = new Uint8Array([1]);
    const probe = await bridge.probe(bytes);
    expect(probe.videoStreams[0]).toMatchObject({ frameCount: 2, keyframeOrder: [0] });
    expect(FS.writeFile).toHaveBeenCalledWith("media", bytes);
    expect(core.ffprobe.mock.calls[1]).toContain("V:0");
    expect(core.reset).toHaveBeenCalledTimes(2);
    expect(FS.unlink.mock.calls).toEqual([["report.txt"], ["report.txt"], ["media"]]);
  });

  it("错误日志优先于返回码，停止读取并卸载 Blob", async () => {
    const { bridge, core, FS } = await fixture();
    core.ffprobe.mockImplementation(() => {
      core.setLogger.mock.lastCall?.[0]({ type: "stderr", message: "invalid stream" });
      return 0;
    });
    await expect(bridge.probe(new Blob())).rejects.toMatchObject({ code: "DECODE_FAILED" });
    expect(FS.readFile).not.toHaveBeenCalled();
    expect(core.reset).toHaveBeenCalledOnce();
    expect(FS.unmount).toHaveBeenCalledWith("/src-media");
    expect(FS.rmdir).toHaveBeenCalledWith("/src-media");
  });

  it("进度只报递增整数且不提前报完成，切换阶段后重新计数", async () => {
    const { bridge, core, FS, report } = await fixture();
    core.exec.mockImplementation(() => {
      for (const progress of [0.125, 0.129, 0.1, 0.999, 1, 1.1]) {
        core.setProgress.mock.lastCall?.[0]({ progress, time: 0 });
      }
      return 0;
    });
    const bytes = new Uint8Array([1]);
    await bridge.extract(bytes);
    const audio = new Blob(["audio"]);
    await expect(bridge.mux(bytes, audio)).resolves.toEqual(new Uint8Array([7]));
    expect(report.mock.calls.flat()).toEqual([
      "读取音轨",
      "读取音轨 12%",
      "读取音轨 99%",
      "写入新音轨",
      "写入新音轨 12%",
      "写入新音轨 99%",
    ]);
    expect(FS.mount).toHaveBeenCalledWith(
      FS.filesystems.WORKERFS,
      { blobs: [{ name: "audio.wav", data: audio }] },
      "/src-audio.wav",
    );
    expect(core.exec.mock.calls[1]).toContain("/src-audio.wav/audio.wav");
    expect(FS.unlink.mock.calls).toEqual([["track.wav"], ["media"], ["new.mp4"], ["media"]]);
    expect(core.reset).toHaveBeenCalledTimes(2);
  });

  it.each([
    [0, "EXTRACT_FAILED"],
    [limits.maxVideoBytes + 1, "VIDEO_TOO_LARGE"],
  ] as const)("输出大小 %i 在读回前被拒绝", async (size, code) => {
    const { bridge, core, FS } = await fixture();
    FS.stat.mockReturnValue({ size });
    await expect(bridge.extract(new Uint8Array([1]))).rejects.toMatchObject({ code });
    expect(FS.readFile).not.toHaveBeenCalled();
    expect(FS.unlink).toHaveBeenCalledWith("media");
    expect(core.reset).toHaveBeenCalledOnce();
  });

  it("提取与封装退出码分别映射，失败后按挂载逆序释放", async () => {
    const { bridge, core, FS } = await fixture();
    core.exec.mockReturnValue(1);
    await expect(bridge.extract(new Uint8Array())).rejects.toMatchObject({ code: "EXTRACT_FAILED" });
    await expect(bridge.mux(new Blob(), new Blob())).rejects.toMatchObject({ code: "MUX_VERIFY_FAILED" });
    expect(FS.unmount.mock.calls).toEqual([["/src-audio.wav"], ["/src-media"]]);
    expect(FS.rmdir.mock.calls).toEqual(FS.unmount.mock.calls);
    expect(FS.stat).not.toHaveBeenCalled();
    expect(core.reset).toHaveBeenCalledTimes(2);
  });
});
