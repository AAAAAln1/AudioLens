import { AudioLensError } from "../core/errors";
import type { FfmpegWorkerRequest, FfmpegWorkerResponse } from "../workers/ffmpeg.worker";

type Operation = "extract" | "mux";
type Request = Extract<FfmpegWorkerRequest, { type: Operation }>;
type Response<K> = Extract<FfmpegWorkerResponse, { type: K }>;

interface PendingJob {
  readonly request: FfmpegWorkerRequest;
  readonly signal: AbortSignal;
  readonly progress: (label: string) => void;
  readonly resolve: (response: FfmpegWorkerResponse) => void;
  readonly reject: (error: unknown) => void;
  onAbort: () => void;
  extracted: Response<"extract"> | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  done: boolean;
}

/**
 * 常驻 Worker 与任务队列：WASM 内核只加载一次，供后续导入、导出任务复用。
 * 取消或运行异常时终止并丢弃 Worker，由下一个任务重建。WASM 同步执行期间无法
 * 消费 abort 消息，因此取消只能通过终止 Worker 实现。
 */
let worker: Worker | null = null;
let loaded = false;
let active: PendingJob | null = null;
const queue: PendingJob[] = [];

function disposeWorker(): void {
  if (worker) {
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
  }
  worker = null;
  loaded = false;
}

function ensureWorker(): Worker | null {
  if (worker) return worker;
  if (typeof Worker === "undefined" || typeof WebAssembly === "undefined") return null;
  const created = new Worker(new URL("../workers/ffmpeg.worker.ts", import.meta.url), { type: "module" });
  created.onmessage = (event: MessageEvent<FfmpegWorkerResponse>) => handleMessage(event.data);
  created.onerror = created.onmessageerror = () => handleWorkerFailure();
  worker = created;
  loaded = false;
  return created;
}

function release(job: PendingJob): void {
  if (job.timer !== undefined) clearTimeout(job.timer);
  job.timer = undefined;
  job.signal.removeEventListener("abort", job.onAbort);
}

function startNext(): void {
  if (active) return;
  const next = queue.shift();
  if (next) start(next);
}

function succeed(job: PendingJob, response: FfmpegWorkerResponse): void {
  if (job.done) return;
  job.done = true;
  release(job);
  if (active === job) active = null;
  job.resolve(response);
  startNext();
}

function fail(job: PendingJob, error: unknown, dropWorker: boolean): void {
  if (job.done) return;
  job.done = true;
  release(job);
  if (active === job) active = null;
  if (dropWorker) disposeWorker();
  job.reject(error);
  startNext();
}

function completePoster(job: PendingJob, image: Blob | null): void {
  const extracted = job.extracted;
  if (job.done || !extracted) return;
  const { id, type, probe, wav } = extracted;
  succeed(job, { id, type, probe, wav, ...(image ? { poster: image } : {}) });
}

function cancel(job: PendingJob): void {
  if (job.done) return;
  const error = new AudioLensError("PROCESS_ABORTED", "已取消视频处理");
  if (active === job) {
    fail(job, error, true);
    return;
  }
  const index = queue.indexOf(job);
  if (index >= 0) queue.splice(index, 1);
  job.done = true;
  release(job);
  job.reject(error);
}

function handleWorkerFailure(): void {
  const job = active;
  if (!job || job.done) {
    disposeWorker();
    return;
  }
  if (job.extracted) {
    disposeWorker();
    completePoster(job, null);
    return;
  }
  fail(job, new AudioLensError("WORKER_ERROR", "视频组件运行失败，请刷新页面后重试"), true);
}

function handleMessage(data: FfmpegWorkerResponse): void {
  if (data.type === "ready") {
    loaded = true;
    return;
  }
  const job = active;
  if (!job || job.done) {
    // 预热加载失败的响应没有归属任务，直接丢弃 Worker 让后续任务重新加载。
    if (data.type === "error") disposeWorker();
    return;
  }
  if (data.type === "progress") return job.progress(data.stage);
  if (data.id !== job.request.id) return;
  if (data.type === "poster" && job.extracted) return completePoster(job, data.image);
  if (data.type === "error") return fail(job, new AudioLensError(data.code, data.message), true);
  if (data.type === "aborted") return fail(job, new AudioLensError("PROCESS_ABORTED", "已取消视频处理"), true);
  if (data.type !== job.request.type) return fail(job, new AudioLensError("WORKER_ERROR", "视频任务响应不匹配"), true);
  if (data.type === "extract" && data.posterPending) {
    job.extracted = data;
    job.progress("选取视频封面");
    if (job.timer !== undefined) clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      // 取帧超时说明 Worker 仍被同步取帧占用，终止后按无封面交付音轨。
      if (job.done || !job.extracted) return;
      disposeWorker();
      completePoster(job, null);
    }, 1500);
    return;
  }
  succeed(job, data);
}

function start(job: PendingJob): void {
  active = job;
  job.timer = setTimeout(
    () => fail(job, new AudioLensError("WORKER_ERROR", "视频处理超时，请缩短视频后再试"), true),
    600000,
  );
  if (!loaded) job.progress("正在加载视频组件");
  const target = ensureWorker();
  if (!target) {
    fail(job, new AudioLensError("FFMPEG_MISSING", "此浏览器不支持视频处理，请使用新版 Chrome 或 Edge"), false);
    return;
  }
  try {
    // 样本所有权留在播放器，不能转移并分离当前渲染结果的 ArrayBuffer。
    target.postMessage(job.request);
  } catch (error) {
    fail(job, error, true);
  }
}

/** 预热视频组件：创建常驻 Worker 并提前加载、实例化内核，供首个视频任务复用。 */
export function prewarmVideo(): void {
  if (worker) return;
  const target = ensureWorker();
  if (!target) return;
  try {
    target.postMessage({ id: 0, type: "warm" });
  } catch {
    disposeWorker();
  }
}

/** 提交视频任务；同一 Worker 复用内核，任务按提交顺序串行执行。 */
export function runVideoJob<K extends Operation>(
  request: Request & { type: K },
  signal: AbortSignal,
  progress: (label: string) => void,
): Promise<Response<K>> {
  return new Promise((resolve, reject) => {
    const cancelled = () => new AudioLensError("PROCESS_ABORTED", "已取消视频处理");
    if (signal.aborted) return reject(cancelled());
    if (typeof Worker === "undefined" || typeof WebAssembly === "undefined") {
      return reject(new AudioLensError("FFMPEG_MISSING", "此浏览器不支持视频处理，请使用新版 Chrome 或 Edge"));
    }
    const job: PendingJob = {
      request,
      signal,
      progress,
      resolve: (response) => resolve(response as Response<K>),
      reject,
      onAbort: () => undefined,
      extracted: undefined,
      timer: undefined,
      done: false,
    };
    job.onAbort = () => cancel(job);
    signal.addEventListener("abort", job.onAbort, { once: true });
    queue.push(job);
    startNext();
  });
}
