import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProbe } from "../../../src/core/video/probe";
import type { FfmpegWorkerRequest, FfmpegWorkerResponse } from "../../../src/workers/ffmpeg.worker";

vi.mock("@ffmpeg/core", () => ({ default: () => Promise.reject(new Error("wasm unavailable")) }));

async function extractThroughWorker(width: number) {
  vi.resetModules();
  const { WasmBridge } = await import("../../../src/core/video/wasm-bridge");
  const probe = buildProbe({
    container: "mp4",
    durationSamples: 48000,
    videoStreams: [{ index: 0, codec: "h264", width, height: 2160 }],
    audioStreams: [{ index: 1, codec: "aac", sampleRate: 48000, channels: 2 }],
  });
  const bytes = new Uint8Array([1]);
  const wav = new Uint8Array([2, 3]);
  const image = new Blob(["frame"], { type: "image/jpeg" });
  const order: string[] = [];
  vi.spyOn(WasmBridge.prototype, "load").mockResolvedValue(undefined);
  vi.spyOn(WasmBridge.prototype, "probe").mockResolvedValue(probe);
  vi.spyOn(WasmBridge.prototype, "extract").mockResolvedValue(wav);
  const poster = vi.spyOn(WasmBridge.prototype, "poster").mockImplementation(() => {
    // 记录取帧开始时刻，防止先取帧再依次发送两条消息的回归。
    order.push("取帧");
    return image;
  });
  const messages: { message: FfmpegWorkerResponse; transfer: Transferable[] }[] = [];
  const scope = {
    onmessage: null as ((event: { data: FfmpegWorkerRequest }) => void) | null,
    postMessage(message: FfmpegWorkerResponse, transfer: Transferable[]) {
      if (message.type === "progress") return;
      order.push(message.type);
      messages.push({ message, transfer });
    },
  };
  vi.stubGlobal("self", scope);
  await import("../../../src/workers/ffmpeg.worker");
  scope.onmessage?.({ data: { id: 10, type: "extract", bytes } });
  await vi.waitFor(() => expect(messages.length).toBeGreaterThan(0));
  expect(messages[0]?.transfer).toHaveLength(1);
  expect(messages[0]?.transfer[0]).toBe(wav.buffer);
  return { messages, order, poster, bytes, probe, wav, image };
}

describe("ffmpeg Worker 注册", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("注册 onmessage 并响应请求", async () => {
    vi.resetModules();
    const messages: unknown[] = [];
    const scope: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (message: unknown) => void } = {
      onmessage: null,
      postMessage: (message) => {
        messages.push(message);
      },
    };
    vi.stubGlobal("self", scope);
    await import("../../../src/workers/ffmpeg.worker");
    expect(typeof scope.onmessage).toBe("function");
    scope.onmessage?.({ data: { id: 9, type: "probe", bytes: new Uint8Array([1]) } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(messages.length).toBeGreaterThan(0);
    const error = messages.find(
      (message): message is { type: string; code?: string } =>
        typeof message === "object" && message !== null && (message as { type?: string }).type === "error",
    );
    expect(error?.code).toBe("FFMPEG_MISSING");
  });

  it("达到像素上限时先交付音轨，再取帧并发送封面", async () => {
    const { messages, order, poster, bytes, probe, wav, image } = await extractThroughWorker(4096);
    expect(order).toEqual(["extract", "取帧", "poster"]);
    expect(messages[0]?.message).toStrictEqual({ id: 10, type: "extract", wav, probe, posterPending: true });
    expect(poster).toHaveBeenCalledWith(bytes, probe);
    expect(messages[1]).toStrictEqual({ message: { id: 10, type: "poster", image }, transfer: [] });
  });

  it("超过像素上限时仅交付音轨，跳过取帧和封面消息", async () => {
    const { messages, order, poster, probe, wav } = await extractThroughWorker(4097);
    expect(order).toEqual(["extract"]);
    expect(messages[0]?.message).toStrictEqual({ id: 10, type: "extract", wav, probe });
    expect(poster).not.toHaveBeenCalled();
  });

  it("预热与后续提取串行共用内核，只加载一次", async () => {
    vi.resetModules();
    const { WasmBridge } = await import("../../../src/core/video/wasm-bridge");
    const probe = buildProbe({
      container: "mp4",
      durationSamples: 48000,
      videoStreams: [],
      audioStreams: [{ index: 0, codec: "aac", sampleRate: 48000, channels: 2 }],
    });
    const wav = new Uint8Array([2, 3]);
    const load = vi.spyOn(WasmBridge.prototype, "load").mockResolvedValue(undefined);
    vi.spyOn(WasmBridge.prototype, "probe").mockResolvedValue(probe);
    vi.spyOn(WasmBridge.prototype, "extract").mockResolvedValue(wav);
    const messages: FfmpegWorkerResponse[] = [];
    const scope = {
      onmessage: null as ((event: { data: FfmpegWorkerRequest }) => void) | null,
      postMessage(message: FfmpegWorkerResponse) {
        if (message.type !== "progress") messages.push(message);
      },
    };
    vi.stubGlobal("self", scope);
    await import("../../../src/workers/ffmpeg.worker");
    scope.onmessage?.({ data: { id: 1, type: "warm" } });
    scope.onmessage?.({ data: { id: 2, type: "extract", bytes: new Uint8Array([1]) } });
    await vi.waitFor(() => expect(messages.some((message) => message.type === "extract")).toBe(true));
    expect(load).toHaveBeenCalledTimes(1);
    expect(messages[0]).toStrictEqual({ id: 1, type: "ready" });
    expect(messages[1]).toMatchObject({ id: 2, type: "extract", wav });
  });
});
