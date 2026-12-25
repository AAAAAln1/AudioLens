import { resolveObjectURL } from "node:buffer";
import { effectScope } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DownloadFn } from "../../../src/app/download";
import { createPipelineState, type PipelineState } from "../../../src/app/pipeline-state";
import { createResultIdentity } from "../../../src/app/result-identity";
import { createVideoSession } from "../../../src/app/video-session";
import { AudioLensError } from "../../../src/core/errors";
import { buildProbe } from "../../../src/core/video/probe";

const { decode, job } = vi.hoisted(() => ({ decode: vi.fn(), job: vi.fn() }));
vi.mock("../../../src/app/audio-decode", () => ({ decodeAudioFile: decode }));
vi.mock("../../../src/app/video-jobs", () => ({ runVideoJob: job, prewarmVideo: vi.fn() }));

const file = new File(["video"], "旅行.mov");
const probe = buildProbe({
  container: "mov",
  durationSamples: 48000,
  videoStreams: [{ index: 0, codec: "h264" }],
  audioStreams: [{ index: 1, codec: "aac", channels: 1, sampleRate: 48000 }],
});
const extracted = { wav: new Uint8Array([1, 2]), probe };
const muxed = { output: new Uint8Array([3, 4, 5]), outputName: "旅行-audiolens.mp4" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(streaming = false, poster?: Blob) {
  const samples = streaming ? [] : [new Float32Array(4)];
  const blob = new Blob(["processed"], { type: "audio/wav" });
  const state = {
    ...createPipelineState({}),
    stage: "done",
    processResult: { samples, sampleRate: 48000, metricsAfter: { lufs: -17 } },
    processedAudio: streaming ? { blob } : null,
    verifyReport: {},
  } as PipelineState;
  const identity = createResultIdentity(() => state);
  identity.publish(false);
  const download = vi.fn<DownloadFn>();
  const scope = effectScope();
  const session = scope.run(() => createVideoSession(identity, download))!;
  const dispose = vi.fn();
  const decoded = { mode: streaming ? "streaming" : "memory", samplesPerChannel: 48000, source: { dispose } };
  decode.mockResolvedValue(decoded);
  job.mockResolvedValueOnce({ ...extracted, poster }).mockResolvedValue(muxed);
  function approve() {
    session.request();
    return session.approve(session.approval.value);
  }
  return { session, identity, download, scope, dispose, decoded, samples, blob, approve };
}

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe("视频会话", () => {
  it("普通音频直接解码，不申请回封令牌", async () => {
    const { session, decoded } = fixture();
    const audio = new File(["audio"], "music.wav");
    await expect(session.decode(audio)).resolves.toBe(decoded);
    expect(decode).toHaveBeenCalledWith(audio);
    expect(job).not.toHaveBeenCalled();
    session.request();
    expect(session.approval.value).toBe("");
  });

  it("确认令牌只能使用一次，拒绝空值、错误令牌和重复确认", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1234);
    const { session, download, decoded, samples } = fixture();
    await expect(session.decode(file)).resolves.toBe(decoded);
    expect(session.outputName.value).toBe(muxed.outputName);
    session.request();
    const token = session.approval.value;
    expect(token).toMatch(/^mux-/);
    session.request();
    await session.approve("");
    await session.approve(`${token}x`);
    expect(session.approval.value).toBe(token);
    expect(job).toHaveBeenCalledTimes(1);
    const pending = session.approve(token);
    expect(session.approval.value).toBe("");
    expect(session.available.value).toBe(false);
    await session.approve(token);
    await pending;
    expect(job.mock.calls[1]![0]).toMatchObject({
      type: "mux",
      video: file,
      videoName: file.name,
      before: probe,
      originalSamples: 48000,
      targetLufs: -17,
      audio: { samples, sampleRate: 48000 },
    });
    expect(session.complete.value).toBe(true);
    expect(download).toHaveBeenCalledTimes(1);
    const [output, name] = download.mock.calls[0]!;
    expect(name).toBe(session.outputName.value);
    expect(output.type).toBe("video/mp4");
    expect(new Uint8Array(await output.arrayBuffer())).toEqual(muxed.output);
    session.request();
    expect(session.approval.value).not.toBe(token);
    await session.approve(token);
    expect(job).toHaveBeenCalledTimes(2);
  });

  it("流式原声使用提取的 WAV，回封使用已发布的处理音轨 Blob", async () => {
    const { session, blob, approve, download } = fixture(true);
    const { playbackFile } = await session.decode(file);
    expect(job.mock.calls[0]![0]).toMatchObject({ type: "extract", bytes: file });
    expect(playbackFile).toBe(decode.mock.calls[0]![0]);
    expect(playbackFile).toMatchObject({ name: "track.wav", type: "audio/wav" });
    expect(new Uint8Array(await playbackFile!.arrayBuffer())).toEqual(extracted.wav);
    await approve();
    expect(job.mock.calls[1]![0].audio).toBe(blob);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it.each(["切换会话", "销毁作用域"])("取消回封保留缩略图，%s 时只释放一次", async (action) => {
    const poster = new Blob(["poster"], { type: "image/jpeg" });
    const { session, identity, scope } = fixture(false, poster);
    const create = vi.spyOn(URL, "createObjectURL");
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    await session.decode(file);
    const url = session.source.value!.poster!;
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toBe(poster);
    expect(url).toBe(create.mock.results[0]!.value);
    session.request();
    session.cancel();
    expect(session.source.value?.poster).toBe(url);
    expect(revoke).not.toHaveBeenCalled();
    expect(await resolveObjectURL(url)?.text()).toBe("poster");

    if (action === "切换会话") identity.begin();
    else scope.stop();
    expect(session.source.value).toBeNull();
    expect(revoke).toHaveBeenCalledWith(url);
    expect(resolveObjectURL(url)).toBeUndefined();
    scope.stop();
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it("已提取缩略图后取消导入，迟到的解码结果不会创建 URL 或泄漏音源", async () => {
    const { session, decoded, dispose, scope } = fixture(false, new Blob(["poster"], { type: "image/jpeg" }));
    const create = vi.spyOn(URL, "createObjectURL");
    const late = deferred<typeof decoded>();
    decode.mockReturnValueOnce(late.promise);
    const pending = session.decode(file);
    await Promise.resolve();
    expect(decode).toHaveBeenCalledTimes(1);
    session.cancel();
    expect(job.mock.calls[0]![1].aborted).toBe(true);
    late.resolve(decoded);
    await expect(pending).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    expect(session.source.value).toBeNull();
    scope.stop();
    expect(create).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("解码中切换会话会释放迟到的音源并清除进度", async () => {
    const { session, identity, decoded, dispose } = fixture();
    const late = deferred<typeof decoded>();
    decode.mockReturnValueOnce(late.promise);
    const pending = session.decode(file);
    job.mock.calls[0]![2]("提取音轨");
    expect(session.progress.value).toBe("提取音轨");
    await Promise.resolve();
    expect(decode).toHaveBeenCalledTimes(1);
    identity.begin();
    expect(job.mock.calls[0]![1].aborted).toBe(true);
    late.resolve(decoded);
    await expect(pending).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(session.source.value).toBeNull();
    expect(session.progress.value).toBe("");
  });

  it.each(["取消", "调参", "重新生成", "草稿", "切换会话", "销毁"])("%s 后旧令牌失效", async (action) => {
    const { session, identity, scope, download } = fixture();
    await session.decode(file);
    session.request();
    const token = session.approval.value;
    expect(token).toBeTruthy();
    if (action === "取消") session.cancel();
    if (action === "调参") identity.commit({ changed: true, render: false, format: true });
    if (action === "重新生成") identity.publish(false);
    if (action === "草稿") identity.draft.value = true;
    if (action === "切换会话") identity.begin();
    if (action === "销毁") scope.stop();
    expect(session.approval.value).toBe("");
    expect(session.source.value === null).toBe(action === "切换会话" || action === "销毁");
    await session.approve(token);
    expect(job).toHaveBeenCalledTimes(1);
    expect(download).not.toHaveBeenCalled();
  });

  it("取消后重试，旧任务返回不能下载或清除新任务进度", async () => {
    const { session, approve, download } = fixture();
    await session.decode(file);
    const old = deferred<typeof muxed>();
    const next = deferred<typeof muxed>();
    job.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const first = approve();
    session.cancel();
    expect(job.mock.calls[1]![1].aborted).toBe(true);
    expect(session.available.value).toBe(true);
    const second = approve();
    job.mock.calls[2]![2]("核对成片");
    old.resolve(muxed);
    await first;
    expect(download).not.toHaveBeenCalled();
    expect(session.exporting.value).toBe(true);
    expect(session.progress.value).toBe("核对成片");
    next.resolve(muxed);
    await second;
    expect(download).toHaveBeenCalledTimes(1);
    expect(session.progress.value).toBe("");
    expect(session.exporting.value).toBe(false);
  });

  it.each(["会话", "原片", "快照"])("回封期间%s 变化时丢弃旧成片", async (change) => {
    const { session, identity, approve, download } = fixture();
    await session.decode(file);
    const late = deferred<typeof muxed>();
    job.mockReturnValueOnce(late.promise);
    const pending = approve();
    if (change === "会话") identity.begin();
    if (change === "原片") session.source.value = { ...session.source.value!, file: new File([], "other.mp4") };
    if (change === "快照") vi.spyOn(identity, "snapshot").mockReturnValue({ ...identity.snapshot() });
    expect(job.mock.calls[1]![1].aborted).toBe(change === "会话");
    late.resolve(muxed);
    await pending;
    expect(download).not.toHaveBeenCalled();
    expect(session.complete.value).toBe(false);
    expect(session.error.value).toBe("");
  });

  it.each([
    [new AudioLensError("WORKER_ERROR", "视频处理超时"), "视频处理超时"],
    [new Error("内部异常"), "视频导出失败，请重试"],
  ] as const)("回封失败后恢复可用状态并允许重试 %s", async (error, message) => {
    const { session, approve, download } = fixture();
    await session.decode(file);
    job.mockRejectedValueOnce(error);
    await approve();
    expect(session.error.value).toBe(message);
    expect(session.available.value).toBe(true);
    expect(session.complete.value).toBe(false);
    expect(download).not.toHaveBeenCalled();
    await approve();
    expect(session.error.value).toBe("");
    expect(download).toHaveBeenCalledTimes(1);
  });
});
