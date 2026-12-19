import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildProbe } from "../../../src/core/video/probe";
import type { FfmpegWorkerResponse } from "../../../src/workers/ffmpeg.worker";

const probe = buildProbe({
  container: "mp4",
  durationSamples: 2,
  videoStreams: [{ index: 0, codec: "h264" }],
  audioStreams: [{ index: 1, codec: "aac", channels: 1, sampleRate: 48000 }],
});
const request = { id: 7, type: "extract" as const, bytes: new Uint8Array([1]) };

/** 每个用例使用独立的模块实例，避免常驻 Worker 状态跨用例泄漏。 */
async function loadModule() {
  vi.resetModules();
  return import("../../../src/app/video-jobs");
}

function fixture() {
  const worker = {
    postMessage: vi.fn(),
    terminate: vi.fn(),
    onmessage: null as ((event: { data: FfmpegWorkerResponse }) => void) | null,
    onerror: null as (() => void) | null,
    onmessageerror: null as (() => void) | null,
  };
  const create = vi.fn(() => worker);
  vi.stubGlobal("Worker", create);
  const controller = new AbortController();
  const progress = vi.fn();
  const send = (data: FfmpegWorkerResponse) => worker.onmessage?.({ data });
  const broken = (event: "onerror" | "onmessageerror") => worker[event]?.();
  return { worker, create, controller, progress, send, broken };
}

describe("视频 Worker 任务", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("转发进度，忽略其他任务的终态，仅接收当前提取结果", async () => {
    const { runVideoJob } = await loadModule();
    const { worker, create, controller, progress, send } = fixture();
    const pending = runVideoJob(request, controller.signal, progress);
    expect(create).toHaveBeenCalledWith(expect.any(URL), { type: "module" });
    expect(worker.postMessage).toHaveBeenCalledWith(request);
    send({ id: 7, type: "progress", stage: "提取音轨" });
    expect(progress).toHaveBeenCalledWith("提取音轨");
    send({ id: 8, type: "aborted" });
    expect(worker.terminate).not.toHaveBeenCalled();
    const result = { id: 7, type: "extract" as const, wav: new Uint8Array([2]), probe };
    send(result);
    await expect(pending).resolves.toBe(result);
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("后续任务复用同一 Worker 与已加载内核", async () => {
    const { runVideoJob } = await loadModule();
    const { worker, create, controller, progress, send } = fixture();
    const first = runVideoJob(request, controller.signal, progress);
    const extracted = { id: 7, type: "extract" as const, wav: new Uint8Array([2]), probe };
    send(extracted);
    await expect(first).resolves.toBe(extracted);
    const job = {
      id: 9,
      type: "mux" as const,
      before: probe,
      video: request.bytes,
      videoName: "a.mp4",
      originalSamples: 2,
      targetLufs: -16,
      audio: { samples: [new Float32Array(2)], sampleRate: 48000 },
    };
    const second = runVideoJob(job, controller.signal, progress);
    expect(create).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).toHaveBeenLastCalledWith(job);
    const muxed = { id: 9, type: "mux" as const, output: new Uint8Array([3]), outputName: "a-audiolens.mp4" };
    send(muxed);
    await expect(second).resolves.toBe(muxed);
    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it("任务串行执行，排队中的任务取消不影响当前任务", async () => {
    const { runVideoJob } = await loadModule();
    const { worker, create, send } = fixture();
    const first = new AbortController();
    const second = new AbortController();
    const current = runVideoJob(request, first.signal, () => undefined);
    const queued = runVideoJob({ ...request, id: 8 }, second.signal, () => undefined);
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    second.abort();
    await expect(queued).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    const result = { id: 7, type: "extract" as const, wav: new Uint8Array([1]), probe };
    send(result);
    await expect(current).resolves.toBe(result);
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each(["完成", "超时", "出错", "取消"])("音轨先行交付，封面%s时结束任务且仅在异常时终止 Worker", async (event) => {
    const { runVideoJob } = await loadModule();
    const { worker, controller, send, broken } = fixture();
    const pending = runVideoJob(request, controller.signal, () => undefined);
    const audio = { id: 7, type: "extract" as const, wav: new Uint8Array([3]), probe };
    const image = new Blob(["cover"]);
    send({ ...audio, posterPending: true });
    send({ id: 8, type: "poster", image });
    vi.advanceTimersByTime(1499);
    expect(worker.terminate).not.toHaveBeenCalled();
    if (event === "超时") vi.advanceTimersByTime(1);
    if (event === "出错") broken("onerror");
    if (event === "取消") controller.abort();
    send({ id: 7, type: "poster", image });
    if (event === "取消") await expect(pending).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    else await expect(pending).resolves.toEqual(event === "完成" ? { ...audio, poster: image } : audio);
    expect(worker.terminate).toHaveBeenCalledTimes(event === "完成" ? 0 : 1);
  });

  it("回封不转移播放器样本缓冲区，保留输出名和字节", async () => {
    const { runVideoJob } = await loadModule();
    const { worker, controller, progress, send } = fixture();
    const job = {
      id: 9,
      type: "mux" as const,
      before: probe,
      video: request.bytes,
      videoName: "a.mp4",
      originalSamples: 2,
      targetLufs: -16,
      audio: { samples: [new Float32Array(2)], sampleRate: 48000 },
    };
    const pending = runVideoJob(job, controller.signal, progress);
    expect(worker.postMessage.mock.calls).toEqual([[job]]);
    const result = { id: 9, type: "mux" as const, output: new Uint8Array([3]), outputName: "a-audiolens.mp4" };
    send(result);
    await expect(pending).resolves.toBe(result);
    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it("启动前取消不创建 Worker", async () => {
    const { runVideoJob } = await loadModule();
    const { controller, create } = fixture();
    controller.abort();
    await expect(runVideoJob(request, controller.signal, () => undefined)).rejects.toMatchObject({
      code: "PROCESS_ABORTED",
    });
    expect(create).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["Worker", "WebAssembly"])("缺少 %s 时报告组件不可用", async (name) => {
    const { runVideoJob } = await loadModule();
    const { create } = fixture();
    vi.stubGlobal(name, undefined);
    await expect(runVideoJob(request, new AbortController().signal, () => undefined)).rejects.toMatchObject({
      code: "FFMPEG_MISSING",
    });
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["主线程", "Worker"])("%s 取消会终止任务", async (origin) => {
    const { runVideoJob } = await loadModule();
    const { controller, send, worker } = fixture();
    const pending = runVideoJob(request, controller.signal, () => undefined);
    if (origin === "主线程") controller.abort();
    else send({ id: 7, type: "aborted" });
    await expect(pending).rejects.toMatchObject({ code: "PROCESS_ABORTED" });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it.each(["onerror", "onmessageerror"] as const)("%s 释放资源并报告运行错误", async (event) => {
    const { runVideoJob } = await loadModule();
    const { worker, controller, broken } = fixture();
    const pending = runVideoJob(request, controller.signal, () => undefined);
    broken(event);
    await expect(pending).rejects.toMatchObject({ code: "WORKER_ERROR", message: expect.stringContaining("运行失败") });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("保留 Worker 返回的业务错误", async () => {
    const { runVideoJob } = await loadModule();
    const { worker, controller, send } = fixture();
    const pending = runVideoJob(request, controller.signal, () => undefined);
    const error = { code: "FFMPEG_MISSING" as const, message: "组件未加载" };
    send({ id: 7, type: "error", ...error });
    await expect(pending).rejects.toMatchObject(error);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("拒绝同一编号但操作类型错误的响应", async () => {
    const { runVideoJob } = await loadModule();
    const { worker, controller, send } = fixture();
    const pending = runVideoJob(request, controller.signal, () => undefined);
    send({ id: 7, type: "probe", probe });
    await expect(pending).rejects.toMatchObject({ code: "WORKER_ERROR", message: "视频任务响应不匹配" });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("发送失败时原样抛出异常并清理", async () => {
    const { runVideoJob } = await loadModule();
    const { worker } = fixture();
    const error = new Error("发送失败");
    worker.postMessage.mockImplementationOnce(() => {
      throw error;
    });
    await expect(runVideoJob(request, new AbortController().signal, () => undefined)).rejects.toBe(error);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("满十分钟才超时并终止 Worker", async () => {
    const { runVideoJob } = await loadModule();
    const { worker } = fixture();
    const pending = runVideoJob(request, new AbortController().signal, () => undefined);
    vi.advanceTimersByTime(599999);
    expect(worker.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await expect(pending).rejects.toMatchObject({ code: "WORKER_ERROR", message: expect.stringContaining("超时") });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("预热创建常驻 Worker，首个任务复用并省去重复等待提示", async () => {
    const { prewarmVideo, runVideoJob } = await loadModule();
    const { worker, create, controller, progress, send } = fixture();
    prewarmVideo();
    prewarmVideo();
    expect(create).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).toHaveBeenCalledWith({ id: 0, type: "warm" });
    send({ id: 0, type: "ready" });
    const pending = runVideoJob(request, controller.signal, progress);
    expect(create).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).toHaveBeenLastCalledWith(request);
    expect(progress).not.toHaveBeenCalledWith("正在加载视频组件");
    const result = { id: 7, type: "extract" as const, wav: new Uint8Array([4]), probe };
    send(result);
    await expect(pending).resolves.toBe(result);
  });

  it("预热未完成时任务仍提示加载中，等待内核就绪后返回", async () => {
    const { prewarmVideo, runVideoJob } = await loadModule();
    const { worker, create, controller, progress, send } = fixture();
    prewarmVideo();
    send({ id: 0, type: "progress", stage: "正在加载视频组件" });
    const pending = runVideoJob(request, controller.signal, progress);
    expect(progress).toHaveBeenCalledWith("正在加载视频组件");
    send({ id: 0, type: "ready" });
    const result = { id: 7, type: "extract" as const, wav: new Uint8Array([4]), probe };
    send(result);
    await expect(pending).resolves.toBe(result);
    expect(create).toHaveBeenCalledTimes(1);
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
  });

  it("预热加载失败时丢弃 Worker，后续任务重新创建", async () => {
    const { prewarmVideo, runVideoJob } = await loadModule();
    const { worker, create, controller, send } = fixture();
    prewarmVideo();
    send({ id: 0, type: "error", code: "FFMPEG_MISSING", message: "wasm unavailable" });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    const pending = runVideoJob(request, controller.signal, () => undefined);
    expect(create).toHaveBeenCalledTimes(2);
    const result = { id: 7, type: "extract" as const, wav: new Uint8Array([4]), probe };
    send(result);
    await expect(pending).resolves.toBe(result);
  });
});
