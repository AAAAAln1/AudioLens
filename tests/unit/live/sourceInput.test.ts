import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebGraph } from "../../../src/app/live/graph";
import { LiveSession } from "../../../src/app/live/session";
import { errorName, Input } from "../../../src/app/live/sources";

const { sample, extract } = vi.hoisted(() => ({ sample: vi.fn(), extract: vi.fn() }));
vi.mock("../../../src/app/sample-loader", () => ({ loadSampleAsset: sample }));
vi.mock("../../../src/app/video-jobs", () => ({ runVideoJob: extract }));

// 只模拟宿主边界。stop 不触发 ended，外部撤销才派发事件。
function track(kind: "audio" | "video", settings = {}, label = "") {
  return {
    kind,
    label,
    readyState: "live",
    getSettings: () => settings,
    onended: null as null | (() => void),
    stop: vi.fn(),
  };
}

class Stream {
  constructor(readonly tracks: ReturnType<typeof track>[]) {}
  getTracks() {
    return [...this.tracks];
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === "audio");
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === "video");
  }
  expectReleased() {
    for (const t of this.tracks) {
      expect(t.onended).toBeNull();
      expect(t.stop).toHaveBeenCalled();
    }
  }
}

class Media extends EventTarget {
  loop = false;
  preload = "";
  src = "";
  paused = true;
  onloadeddata?: () => void;
  onerror?: () => void;
  play = vi.fn(async () => {
    this.paused = false;
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
  removeAttribute = vi.fn();
  load = vi.fn();
}

const music = new File(["pcm"], "本地.wav", { type: "audio/wav" });
const movie = new File(["video"], "宣传片.mp4", { type: "video/mp4" });
const raw = { autoGainControl: false, echoCancellation: false, noiseSuppression: false };

function host() {
  const devices = { getUserMedia: vi.fn(), getDisplayMedia: vi.fn(), enumerateDevices: vi.fn() };
  const media = new Media();
  const audio = vi.fn(function () {
    return media;
  });
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:first").mockReturnValue("blob:wav");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  vi.stubGlobal("navigator", { mediaDevices: devices });
  vi.stubGlobal("MediaStream", Stream);
  vi.stubGlobal("Audio", audio);
  vi.stubGlobal("window", globalThis);
  const gain = { value: 1, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() };
  const bus = { gain, disconnect: vi.fn() };
  const node = { connect: vi.fn(), disconnect: vi.fn() };
  const context = {
    currentTime: 3,
    resume: vi.fn(),
    createGain: () => bus,
    createMediaStreamSource: vi.fn<(stream: Stream) => typeof node>(() => node),
    createMediaElementSource: vi.fn(() => node),
  };
  const graph = {
    context,
    rate: 48000,
    connect: vi.fn(),
    control: vi.fn().mockResolvedValue(undefined),
    observation: vi.fn(),
    request: vi.fn().mockResolvedValue("0"),
    close: vi.fn(),
  };
  const session = new LiveSession();
  session.graph = graph as unknown as WebGraph;
  session.state = "ready";
  function expectUnloaded(url = "blob:first") {
    expect(media.pause).toHaveBeenCalled();
    expect(media.removeAttribute).toHaveBeenCalledWith("src");
    expect(media.load).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith(url);
    expect(bus.disconnect).toHaveBeenCalled();
  }
  return { devices, media, audio, create, revoke, gain, bus, node, context, graph, session, expectUnloaded };
}

let h: ReturnType<typeof host>;
const flush = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => {
  vi.useFakeTimers();
  sample.mockReset().mockResolvedValue(movie);
  extract.mockReset();
  h = host();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("F06 F07 T13 麦克风授权", () => {
  it.each([true, false])("麦克风返回已结束或缺失的音轨时关闭采集并提示设备掉线 %s", async (ended) => {
    const audio = track("audio");
    audio.readyState = "ended";
    const stream = new Stream(ended ? [audio] : []);
    h.devices.getUserMedia.mockResolvedValue(stream);
    await expect(h.session.load("mic")).rejects.toThrow("DEVICE_LOST");
    stream.expectReleased();
    expect(h.devices.getDisplayMedia).not.toHaveBeenCalled();
    expect(h.context.createMediaStreamSource).not.toHaveBeenCalled();
    expect(h.session.mask).toBe(0);
  });

  it("初始化、枚举和本地演示均不采集，演示使用 Melodic Dubstep 音频", async () => {
    h.devices.enumerateDevices.mockResolvedValue([]);
    await h.session.listDevices();
    const opened = h.session.load("demo");
    await flush();
    expect(sample).toHaveBeenCalledWith("samples/melodic-dubstep.mp3", "Melodic Dubstep.mp3");
    expect(h.create).toHaveBeenCalledWith(movie);
    h.media.onloadeddata!();
    await opened;
    expect(h.session.current?.name).toBe(movie.name);
    expect(h.devices.getUserMedia).not.toHaveBeenCalled();
    expect(h.devices.getDisplayMedia).not.toHaveBeenCalled();
    await h.session.close();
    h.expectUnloaded();
  });

  it.each([undefined, "usb-1"])("请求原始音频并回读实际处理状态，设备 %s", async (device) => {
    const settings = { sampleRate: 44100, channelCount: 2, autoGainControl: true, noiseSuppression: false };
    const mic = track("audio", settings, "USB 麦克风");
    const stream = new Stream([mic]);
    h.devices.getUserMedia.mockResolvedValue(stream);
    await h.session.load("mic", undefined, device);
    expect(h.devices.getUserMedia.mock.calls).toStrictEqual([
      [{ audio: device ? { ...raw, deviceId: { exact: device } } : raw, video: false }],
    ]);
    expect(h.session.current).toMatchObject({
      name: mic.label,
      settings,
      details: "44100 Hz · 2 声道 · 自动增益 开启 · 降噪 关闭 · 回声消除 不可观测",
    });
    expect(h.node.connect).toHaveBeenCalledWith(h.bus);
    expect(h.graph.connect).toHaveBeenCalledWith(h.bus, 0);
    expect(h.gain.value).toBe(0);
    expect(h.gain.cancelScheduledValues).toHaveBeenCalledWith(3);
    expect(h.gain.setValueAtTime).toHaveBeenCalledWith(0, 3);
    expect(h.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 3.02);
    await h.session.monitor(0);
    mic.onended!();
    await flush();
    stream.expectReleased();
    expect(h.session).toMatchObject({ state: "degraded", error: "DEVICE_LOST", listening: -1, mask: 0 });
    expect(h.graph.control).toHaveBeenCalledWith("mask", 0);
    expect(h.devices.getUserMedia).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["NotAllowedError", "PERMISSION_DENIED"],
    ["NotFoundError", "DEVICE_LOST"],
    ["NotReadableError", "DEVICE_BUSY"],
    ["OverconstrainedError", "UNSUPPORTED"],
    ["QuotaExceededError", "STORAGE_FULL"],
    ["AbortError", "UNSUPPORTED"],
  ] as const)("%s 映射为 %s，允许改用演示", async (name, code) => {
    const failure = new DOMException("capture", name);
    h.devices.getUserMedia.mockRejectedValue(failure);
    await expect(h.session.load("mic")).rejects.toBe(failure);
    expect(errorName(failure)).toBe(code);
    expect(h.context.createMediaStreamSource).not.toHaveBeenCalled();
    expect(h.bus.disconnect).toHaveBeenCalled();
    const retry = h.session.load("demo");
    await flush();
    h.media.onloadeddata!();
    await retry;
    expect(h.session.current?.kind).toBe("demo");
    expect(h.devices.getUserMedia).toHaveBeenCalledTimes(1);
    await h.session.close();
  });

  it("无采集 API、空共享和非标准错误安全降级", async () => {
    const input = new Input(h.session.graph!, "tab", vi.fn());
    await expect(input.open(undefined, undefined, null)).rejects.toThrow("UNSUPPORTED");
    vi.stubGlobal("navigator", {});
    await expect(h.session.load("mic")).rejects.toThrow("UNSUPPORTED");
    await expect(h.session.load("tab")).rejects.toThrow("UNSUPPORTED");
    const display = new Stream([track("video")]);
    await expect(input.open(undefined, undefined, display as unknown as MediaStream)).rejects.toThrow("UNSUPPORTED");
    display.expectReleased();
    vi.stubGlobal("navigator", { mediaDevices: {} });
    await expect(h.session.load("mic")).rejects.toThrow("UNSUPPORTED");
    expect(errorName(Error("DEVICE_BUSY"))).toBe("DEVICE_BUSY");
    expect(errorName(null)).toBe("UNSUPPORTED");
    expect(h.node.connect).not.toHaveBeenCalled();
  });

  it("授权等待中拒绝重入，关闭后迟到的音轨立即释放", async () => {
    let grant!: (stream: Stream) => void;
    h.devices.getUserMedia.mockReturnValue(new Promise<Stream>((resolve) => (grant = resolve)));
    const opening = h.session.load("mic");
    await flush();
    await expect(h.session.load("tab")).rejects.toThrow("DEVICE_BUSY");
    expect(h.devices.getDisplayMedia).not.toHaveBeenCalled();
    await h.session.close();
    const late = new Stream([track("audio")]);
    grant(late);
    await expect(opening).rejects.toThrow();
    late.expectReleased();
    expect(h.context.createMediaStreamSource).not.toHaveBeenCalled();
    expect(h.session.state).toBe("idle");
  });
});

describe("F09 T13 标签页授权与撤销", () => {
  const browser = () => track("video", { displaySurface: "browser" });
  it.each(["arming", "active", "paused", "finalizing", "recoverable"] as const)("录制 %s 时拒绝切源", async (state) => {
    h.session.recording = state;
    await expect(h.session.load("mic")).rejects.toThrow("DEVICE_BUSY");
    await expect(h.session.load("tab")).rejects.toThrow("DEVICE_BUSY");
    expect(h.devices.getDisplayMedia).not.toHaveBeenCalled();
    expect(h.devices.getUserMedia).not.toHaveBeenCalled();
  });

  it("关闭会话后不接入迟到的共享流", async () => {
    let grant!: (stream: Stream) => void;
    h.devices.getDisplayMedia.mockReturnValue(new Promise<Stream>((resolve) => (grant = resolve)));
    const failure = expect(h.session.load("tab")).rejects.toThrow("DEVICE_LOST");
    await h.session.close();
    const stream = new Stream([browser(), track("audio")]);
    grant(stream);
    await failure;
    stream.expectReleased();
    expect(h.context.createMediaStreamSource).not.toHaveBeenCalled();
    expect(h.session.state).toBe("idle");
  });

  it("接线过程中音轨撤权，提交前回滚通道掩码并释放流", async () => {
    const audio = track("audio");
    const stream = new Stream([browser(), audio]);
    h.devices.getDisplayMedia.mockResolvedValue(stream);
    h.graph.connect.mockImplementationOnce(() => {
      audio.readyState = "ended";
      audio.onended!();
    });
    await expect(h.session.load("tab")).rejects.toThrow("DEVICE_LOST");
    stream.expectReleased();
    expect(h.graph.control).toHaveBeenLastCalledWith("mask", 0);
    expect(h.node.disconnect).toHaveBeenCalled();
    expect(h.session.current).toBeNull();
  });

  it("打开音频图失败后释放迟到的授权，等待期间禁止重入", async () => {
    let grant!: (stream: Stream) => void;
    h.devices.getDisplayMedia.mockReturnValue(new Promise<Stream>((resolve) => (grant = resolve)));
    h.context.resume.mockRejectedValueOnce(Error("DEVICE_LOST"));
    const failure = expect(h.session.load("tab")).rejects.toThrow("DEVICE_LOST");
    expect(h.devices.getDisplayMedia).toHaveBeenCalledOnce();
    await expect(h.session.load("mic")).rejects.toThrow("DEVICE_BUSY");
    await failure;
    const late = new Stream([browser(), track("audio")]);
    grant(late);
    await flush();
    late.expectReleased();
    expect(h.devices.getUserMedia).not.toHaveBeenCalled();
    expect(h.context.createMediaStreamSource).not.toHaveBeenCalled();
  });

  it("已撤销音轨不能进入音频图", async () => {
    const audio = track("audio");
    audio.readyState = "ended";
    const stream = new Stream([browser(), audio]);
    h.devices.getDisplayMedia.mockResolvedValue(stream);
    await expect(h.session.load("tab")).rejects.toThrow("请选择浏览器标签页并勾选共享音频");
    stream.expectReleased();
    expect(h.context.createMediaStreamSource).not.toHaveBeenCalled();
  });

  it.each(["audio", "video"])("%s 结束时释放所有轨道，仅首音轨接入", async (kind) => {
    const mic = track("audio", { suppressLocalAudioPlayback: kind === "audio" });
    const video = browser();
    const stream = new Stream([video, mic, track("audio")]);
    h.devices.getDisplayMedia.mockResolvedValue(stream);
    await h.session.load("tab");
    expect(h.devices.getDisplayMedia.mock.calls).toStrictEqual([
      [{ video: { displaySurface: "browser" }, audio: { suppressLocalAudioPlayback: true } }],
    ]);
    expect(h.devices.getUserMedia).not.toHaveBeenCalled();
    expect(h.session.current?.name).toBe("浏览器授权设备");
    expect(h.session.current?.details).toContain("未知 Hz · 未知 声道");
    expect(h.session.current?.details).toContain(
      kind === "audio" ? "原声抑制已确认" : "原声抑制未确认，开启监听可能出现重音",
    );
    expect(h.session.listening).toBe(-1);
    const routed = h.context.createMediaStreamSource.mock.calls[0]![0];
    expect(routed.getTracks()).toHaveLength(1);
    expect(routed.tracks[0]).toBe(mic);
    expect(h.audio).not.toHaveBeenCalled();
    (kind === "audio" ? mic : video).onended!();
    await flush();
    stream.expectReleased();
    expect(h.node.disconnect).toHaveBeenCalled();
    expect(h.bus.disconnect).toHaveBeenCalled();
    expect(h.session.current).toBeNull();
    expect(h.session.error).toBe("DEVICE_LOST");
  });

  it.each(["无音轨", "无视频", "window", "monitor", "未知表面"])("拒绝%s并停止所有返回轨道", async (reason) => {
    const tracks = reason === "无音轨" ? [browser()] : [track("audio")];
    if (reason !== "无视频" && reason !== "无音轨")
      tracks.push(track("video", reason === "未知表面" ? {} : { displaySurface: reason }));
    const stream = new Stream(tracks);
    h.devices.getDisplayMedia.mockResolvedValue(stream);
    await expect(h.session.load("tab")).rejects.toThrow("请选择浏览器标签页并勾选共享音频");
    stream.expectReleased();
    expect(h.context.createMediaStreamSource).not.toHaveBeenCalled();
    expect(h.session.mask).toBe(0);
  });

  it("取消共享保留旧源，切换成功后旧轨迟到事件不能撤销新源", async () => {
    const old = track("audio");
    h.devices.getUserMedia.mockResolvedValue(new Stream([old]));
    await h.session.load("mic");
    const ended = old.onended!;
    const denied = new DOMException("取消", "NotAllowedError");
    const next = new Stream([browser(), track("audio")]);
    h.devices.getDisplayMedia.mockRejectedValueOnce(denied).mockResolvedValue(next);
    await expect(h.session.load("tab")).rejects.toBe(denied);
    expect(h.session.current?.kind).toBe("mic");
    expect(old.stop).not.toHaveBeenCalled();
    await h.session.load("tab");
    ended();
    await vi.advanceTimersByTimeAsync(25);
    expect(old.stop).toHaveBeenCalledOnce();
    expect(old.onended).toBeNull();
    expect(h.session.current?.stream).toBe(next);
    await h.session.close();
    next.expectReleased();
  });

  it("建流失败后解绑并释放，允许再次申请", async () => {
    const stream = new Stream([browser(), track("audio")]);
    h.devices.getDisplayMedia.mockResolvedValue(stream);
    h.context.createMediaStreamSource.mockImplementationOnce(() => {
      throw Error("DEVICE_LOST");
    });
    await expect(h.session.load("tab")).rejects.toThrow("DEVICE_LOST");
    stream.expectReleased();
    h.devices.getUserMedia.mockResolvedValue(new Stream([track("audio")]));
    await h.session.load("mic");
    expect(h.session.current?.kind).toBe("mic");
    await h.session.close();
  });
});

describe("F06 T13 本地媒体", () => {
  it("未选文件、样片失败或等待样片期间关闭均不创建媒体", async () => {
    await expect(h.session.load("file")).rejects.toThrow("INVALID_PARAM");
    sample.mockRejectedValueOnce(Error("DECODE_FAILED"));
    await expect(h.session.load("demo")).rejects.toThrow("DECODE_FAILED");
    const input = new Input(h.session.graph!, "demo", vi.fn());
    const opening = input.open();
    input.close();
    await expect(opening).rejects.toThrow("INVALID_PARAM");
    expect(h.audio).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it("等待载入后接线，循环预载且主动关闭释放资源", async () => {
    const input = new Input(h.session.graph!, "file", vi.fn());
    const opening = input.open(music);
    expect(h.media).toMatchObject({ loop: true, preload: "auto", src: "blob:first" });
    expect(h.context.createMediaElementSource).not.toHaveBeenCalled();
    h.media.onloadeddata!();
    await opening;
    expect(input.name).toBe(music.name);
    expect(input.details).toContain("浏览器解码后的首个 PCM");
    expect(h.context.createMediaElementSource).toHaveBeenCalledWith(h.media);
    expect(h.node.connect).toHaveBeenCalledWith(h.bus);
    expect(h.media.play).not.toHaveBeenCalled();
    expect(h.devices.getUserMedia).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    input.close();
    expect(h.node.disconnect).toHaveBeenCalled();
    h.expectUnloaded();
  });

  it.each(["解码失败", "超时", "播放被拒"])("%s 后清理媒体和定时器", async (reason) => {
    const result = expect(h.session.load("file", music)).rejects.toThrow(
      reason === "播放被拒" ? "denied" : "UNSUPPORTED",
    );
    await flush();
    if (reason === "超时") {
      await vi.advanceTimersByTimeAsync(14999);
      expect(h.revoke).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } else if (reason === "播放被拒") {
      h.media.play.mockRejectedValueOnce(Error("denied"));
      h.media.onloadeddata!();
    } else h.media.onerror!();
    await result;
    expect(extract).not.toHaveBeenCalled();
    expect(h.session.mask).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    h.expectUnloaded();
  });

  it.each(["成功", "提取失败", "二次解码失败", "提取时关闭"] as const)("视频回退提取 WAV 后%s", async (mode) => {
    let finish!: (data: { wav: ArrayBuffer }) => void;
    extract.mockImplementation((_job, _signal, progress) => {
      progress("extract");
      if (mode === "提取失败") throw Error("DECODE_FAILED");
      return new Promise((resolve) => (finish = resolve));
    });
    const opening = h.session.load("file", movie);
    const errors = { 提取失败: "DECODE_FAILED", 二次解码失败: "UNSUPPORTED", 提取时关闭: "DEVICE_LOST" };
    const result = mode === "成功" ? opening : expect(opening).rejects.toThrow(errors[mode]);
    await flush();
    h.media.onerror!();
    await flush();
    expect(extract).toHaveBeenCalledOnce();
    const [job, signal] = extract.mock.calls[0]!;
    expect(job).toEqual({ type: "extract", bytes: movie, id: expect.any(Number) });
    if (mode === "提取时关闭") await h.session.close();
    if (mode !== "提取失败") finish({ wav: new Uint8Array([1, 2, 3]).buffer });
    await flush();
    const replaced = mode === "成功" || mode === "二次解码失败";
    if (replaced) {
      expect(h.revoke).toHaveBeenCalledWith("blob:first");
      expect(h.media.src).toBe("blob:wav");
      const wav = h.create.mock.calls[1]![0] as Blob;
      expect(wav.type).toBe("audio/wav");
      expect(new Uint8Array(await wav.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
      if (mode === "成功") h.media.onloadeddata!();
      else h.media.onerror!();
    } else expect(h.create).toHaveBeenCalledOnce();
    await result;
    expect(h.context.createMediaElementSource).toHaveBeenCalledTimes(mode === "成功" ? 1 : 0);
    await h.session.close();
    expect(signal.aborted).toBe(true);
    h.expectUnloaded(replaced ? "blob:wav" : "blob:first");
  });

  it("媒体地址设置抛错也清理回调、定时器和 URL", async () => {
    Object.defineProperty(h.media, "src", {
      set() {
        throw Error("invalid URL");
      },
    });
    await expect(h.session.load("file", music)).rejects.toThrow("UNSUPPORTED");
    expect(h.media.onerror).toBeNull();
    expect(h.media.onloadeddata).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    h.expectUnloaded();
  });

  it("取消加载后迟到的错误不得触发视频提取", async () => {
    const result = expect(h.session.load("file", movie)).rejects.toThrow("DEVICE_LOST");
    await flush();
    const lateError = h.media.onerror!;
    await h.session.close();
    await result;
    expect(h.media.onerror).toBeNull();
    expect(h.media.onloadeddata).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    lateError();
    expect(h.revoke).toHaveBeenCalledOnce();
    expect(extract).not.toHaveBeenCalled();
    h.expectUnloaded();
  });
});
