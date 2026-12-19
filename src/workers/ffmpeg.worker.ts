/**
 * ffmpeg.wasm Worker（Phase 15）：probe / extract / mux / abort 协议。
 *
 * 真实 ffmpeg.wasm 资产需本地安装；资产缺失时返回 FFMPEG_MISSING。
 */
import { AudioLensError, type ErrorCode } from "../core/errors";
import { extractAudio } from "../core/video/extract";
import { type FFmpegBridge, type MediaInput, type VideoProbe } from "../core/video/probe";
import { checkVideoSize, mediaSize, renderSize, renderVideo, type VideoRender } from "../core/video/render";
import { WasmBridge } from "../core/video/wasm-bridge";

/** Worker 请求。 */
export type FfmpegWorkerRequest =
  | { readonly id: number; readonly type: "probe"; readonly bytes: Uint8Array }
  | { readonly id: number; readonly type: "extract"; readonly bytes: MediaInput }
  | ({ readonly id: number; readonly type: "mux" } & VideoRender)
  | { readonly id: number; readonly type: "warm" }
  | { readonly id: number; readonly type: "abort" };

/** Worker 响应。 */
export type FfmpegWorkerResponse =
  | { readonly id: number; readonly type: "progress"; readonly stage: string }
  | { readonly id: number; readonly type: "ready" }
  | { readonly id: number; readonly type: "probe"; readonly probe: VideoProbe }
  | { readonly id: number; readonly type: "poster"; readonly image: Blob | null }
  | {
      readonly id: number;
      readonly type: "extract";
      readonly wav: Uint8Array;
      readonly probe: VideoProbe;
      readonly posterPending?: boolean;
      poster?: Blob;
    }
  | { readonly id: number; readonly type: "mux"; readonly output: Uint8Array; readonly outputName: string }
  | { readonly id: number; readonly type: "error"; readonly code: ErrorCode; readonly message: string }
  | { readonly id: number; readonly type: "aborted" };

/**
 * Worker 会话核心（可在 Node 中测试）。
 */
export class FfmpegWorkerSession {
  private loaded = false;

  private readonly aborted = new Set<number>();

  /**
   * @param bridge ffmpeg 桥接
   * @param onProgress 进度回调
   */
  constructor(
    private readonly bridge: FFmpegBridge = new WasmBridge(),
    private readonly onProgress: (stage: string) => void = () => undefined,
  ) {}

  /** 懒加载内核并缓存，供同一 Worker 的后续任务复用。 */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.onProgress("正在加载视频组件");
    await this.bridge.load((stage) => this.onProgress(stage));
    this.loaded = true;
  }

  /**
   * 处理请求。
   *
   * @param request 请求
   * @returns 响应
   */
  async handle(request: FfmpegWorkerRequest): Promise<FfmpegWorkerResponse> {
    if (request.type === "abort") {
      this.aborted.add(request.id);
      return { id: request.id, type: "aborted" };
    }
    if (this.aborted.has(request.id)) {
      return { id: request.id, type: "aborted" };
    }
    try {
      if (request.type === "warm") {
        await this.ensureLoaded();
        return { id: request.id, type: "ready" };
      }
      checkVideoSize(request.type === "mux" ? renderSize(request) : mediaSize(request.bytes));
      await this.ensureLoaded();
      if (request.type === "probe") {
        const probe = await this.bridge.probe(request.bytes);
        return { id: request.id, type: "probe", probe };
      }
      if (request.type === "extract") {
        const result = await extractAudio(request.bytes, this.bridge, true);
        return { id: request.id, type: "extract", ...result };
      }
      const result = await renderVideo(request, this.bridge, this.onProgress);
      return { id: request.id, type: "mux", ...result };
    } catch (error) {
      const code =
        error instanceof AudioLensError ? error.code : request.type === "mux" ? "MUX_VERIFY_FAILED" : "EXTRACT_FAILED";
      const message = error instanceof AudioLensError ? error.message : "视频处理失败，请检查视频格式和可用内存";
      return { id: request.id, type: "error", code, message };
    }
  }
}

/** Worker 全局作用域。 */
interface WorkerScope {
  onmessage: ((event: MessageEvent<FfmpegWorkerRequest>) => void) | null;
  postMessage(message: FfmpegWorkerResponse, transfer: Transferable[]): void;
}

if (typeof self !== "undefined" && typeof document === "undefined") {
  const scope = self as unknown as WorkerScope;
  if (typeof scope.postMessage === "function") {
    const bridge = new WasmBridge();
    const session = new FfmpegWorkerSession(bridge, (stage) => {
      scope.postMessage({ id: 0, type: "progress", stage }, []);
    });
    // 预热与正式任务共用同一内核，按到达顺序串行，避免加载期间并发执行。
    let queue: Promise<void> = Promise.resolve();
    const respond = async (request: FfmpegWorkerRequest) => {
      const response = await session.handle(request);
      const bytes = response.type === "extract" ? response.wav : response.type === "mux" ? response.output : null;
      const transfer = bytes?.buffer instanceof ArrayBuffer ? [bytes.buffer] : [];
      if (request.type === "extract" && response.type === "extract") {
        const frame = response.probe.videoStreams[0];
        const pixels = (frame?.width ?? 0) * (frame?.height ?? 0);
        if (pixels > 0 && pixels <= 4096 * 2160) {
          // 先交付完整音轨。即使可选取帧阻塞 WASM，主线程仍可独立结束任务。
          scope.postMessage({ ...response, posterPending: true }, transfer);
          const image = bridge.poster(request.bytes, response.probe);
          scope.postMessage({ id: request.id, type: "poster", image }, []);
          return;
        }
      }
      scope.postMessage(response, transfer);
    };
    scope.onmessage = (event: MessageEvent<FfmpegWorkerRequest>) => {
      const request = event.data;
      queue = queue.then(() => respond(request)).catch(() => undefined);
    };
  }
}
