/**
 * 可视化计算任务：优先 Worker，Worker 不可用时主线程回退。
 *
 * 请求只发送音频副本；返回 dB 数据，不返回音频。
 */
import { AudioLensError, toAudioLensError } from "../core/errors";
import { computePeakPyramid, StreamingPeakBuilder, type PeakPyramid } from "../core/visual/peaks";
import {
  analyzeSpectrum,
  computeSpectrogram,
  type SpectrogramData,
  type SpectrogramOptions,
} from "../core/visual/spectrogram";
import type {
  SpectrogramRequest,
  SpectrumRequest,
  VisualWorkerRequest,
  VisualWorkerResponse,
} from "../workers/visual.worker";
import { yieldToMain } from "./yield-main";

let requestCounter = 0;

/**
 * 生成请求 ID。
 *
 * @param prefix 前缀
 * @returns 请求 ID
 */
function nextRequestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${Date.now()}-${requestCounter}`;
}

/**
 * 复制声道用于 transfer。
 *
 * 分片复制并在块间让出主线程，长音频不会产生上百毫秒的长任务。
 *
 * @param samples 声道
 * @returns 副本与缓冲区
 */
async function copyForTransfer(
  samples: readonly Float32Array[],
): Promise<{ copies: Float32Array[]; buffers: Transferable[] }> {
  const chunk = 512 * 1024;
  const length = samples[0]?.length ?? 0;
  const copies = samples.map((channel) => new Float32Array(channel.length));
  for (let offset = 0; offset < length; offset += chunk) {
    const end = Math.min(length, offset + chunk);
    for (let index = 0; index < samples.length; index += 1) {
      const source = samples[index];
      const target = copies[index];
      if (source && target) {
        target.set(source.subarray(offset, end), offset);
      }
    }
    if (end < length) {
      await yieldToMain();
    }
  }
  return { copies, buffers: copies.map((channel) => channel.buffer as Transferable) };
}

/**
 * 创建可视化 Worker。
 *
 * @returns Worker 或 null
 */
async function createVisualWorker(): Promise<Worker | null> {
  if (typeof Worker === "undefined") {
    return null;
  }
  try {
    const module = await import("../workers/visual.worker?worker&inline");
    return new module.default();
  } catch {
    return null;
  }
}

/**
 * 计算峰值金字塔；主线程执行，避免复制整段音频。
 *
 * 长音频按 1M 采样分片构建并在片间让出主线程，单任务远低于 50ms。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @returns 峰值金字塔
 */
export async function computePeaks(channels: readonly Float32Array[], sampleRate: number): Promise<PeakPyramid> {
  const length = channels[0]?.length ?? 0;
  if (channels.length === 0 || length === 0) {
    return computePeakPyramid(channels, sampleRate);
  }
  const chunk = 256 * 1024;
  if (length <= chunk) {
    return computePeakPyramid(channels, sampleRate);
  }
  // 先让出当前任务，避免与调用方（如完成态渲染）合并成长任务。
  await yieldToMain();
  const builder = new StreamingPeakBuilder(channels.length, length);
  for (let offset = 0; offset < length; offset += chunk) {
    const end = Math.min(length, offset + chunk);
    builder.push(channels.map((channel) => channel.subarray(offset, end)));
    if (end < length) {
      await yieldToMain();
    }
  }
  return builder.finish(sampleRate);
}

/**
 * 计算频谱图。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param options 选项
 * @returns 频谱图
 * @throws AudioLensError 计算失败
 */
export async function computeSpectrogramAsync(
  channels: readonly Float32Array[],
  sampleRate: number,
  options: SpectrogramOptions,
): Promise<SpectrogramData> {
  if (channels.length === 0) {
    throw new AudioLensError("VISUALIZATION_RENDER_FAILED", "缺少音频数据");
  }
  const worker = await createVisualWorker();
  if (!worker) {
    return computeSpectrogram(channels[0] ?? new Float32Array(0), sampleRate, options);
  }
  const requestId = nextRequestId("spectrogram");
  const { copies, buffers } = await copyForTransfer(channels);
  return new Promise<SpectrogramData>((resolve, reject) => {
    const cleanup = (): void => {
      worker.terminate();
    };
    worker.onmessage = (event: MessageEvent<VisualWorkerResponse>) => {
      const message = event.data;
      if (message.requestId !== requestId) {
        return;
      }
      cleanup();
      if (message.type === "spectrogram") {
        resolve(message.data);
      } else if (message.type === "error") {
        reject(new AudioLensError(message.code, message.message));
      } else {
        reject(new AudioLensError("VISUALIZATION_RENDER_FAILED", "频谱图响应类型错误"));
      }
    };
    worker.onerror = () => {
      cleanup();
      reject(new AudioLensError("VISUALIZATION_RENDER_FAILED", "频谱图 Worker 执行失败"));
    };
    const request: SpectrogramRequest = {
      type: "spectrogram",
      requestId,
      samples: copies,
      sampleRate,
      options,
    };
    worker.postMessage(request, buffers);
  });
}

/**
 * 计算单点频谱。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param centerSample 中心采样
 * @param fftSize FFT 长度
 * @returns 每个频点 dBFS
 * @throws AudioLensError 计算失败
 */
export async function analyzeSpectrumAsync(
  channels: readonly Float32Array[],
  sampleRate: number,
  centerSample: number,
  fftSize = 4096,
): Promise<Float32Array> {
  if (channels.length === 0) {
    throw new AudioLensError("VISUALIZATION_RENDER_FAILED", "缺少音频数据");
  }
  const worker = await createVisualWorker();
  if (!worker) {
    return analyzeSpectrum(channels[0] ?? new Float32Array(0), centerSample, fftSize);
  }
  const requestId = nextRequestId("spectrum");
  const { copies, buffers } = await copyForTransfer(channels);
  return new Promise<Float32Array>((resolve, reject) => {
    const cleanup = (): void => {
      worker.terminate();
    };
    worker.onmessage = (event: MessageEvent<VisualWorkerResponse>) => {
      const message = event.data;
      if (message.requestId !== requestId) {
        return;
      }
      cleanup();
      if (message.type === "spectrum") {
        resolve(message.values);
      } else if (message.type === "error") {
        reject(new AudioLensError(message.code, message.message));
      } else {
        reject(new AudioLensError("VISUALIZATION_RENDER_FAILED", "频谱响应类型错误"));
      }
    };
    worker.onerror = () => {
      cleanup();
      reject(new AudioLensError("VISUALIZATION_RENDER_FAILED", "频谱 Worker 执行失败"));
    };
    const request: SpectrumRequest = {
      type: "spectrum",
      requestId,
      samples: copies,
      sampleRate,
      centerSample,
      fftSize,
    };
    worker.postMessage(request, buffers);
  });
}

/**
 * 把未知异常收敛为可视化错误。
 *
 * @param error 异常
 * @returns AudioLensError
 */
export function normalizeVisualError(error: unknown): AudioLensError {
  return toAudioLensError(error, "VISUALIZATION_RENDER_FAILED");
}

/**
 * 判断请求类型是否受支持（测试与类型收窄用）。
 *
 * @param request 请求
 * @returns 是否受支持
 */
export function isVisualRequest(request: VisualWorkerRequest): boolean {
  return request.type === "spectrogram" || request.type === "spectrum";
}
