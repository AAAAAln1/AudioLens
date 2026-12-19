/**
 * 可视化 Worker：频谱图与频谱分析计算。
 *
 * 只在 Worker 中执行 FFT 密集型任务；返回可序列化的 dB 数据，
 * 不返回音频与原始频谱复数数组。
 */
import { toAudioLensError, type ErrorCode } from "../core/errors";
import {
  analyzeSpectrum,
  computeSpectrogram,
  mixToMono,
  type SpectrogramData,
  type SpectrogramOptions,
} from "../core/visual/spectrogram";

/** 频谱图请求。 */
export interface SpectrogramRequest {
  /** 消息类型。 */
  readonly type: "spectrogram";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 声道。 */
  readonly samples: Float32Array[];
  /** 采样率。 */
  readonly sampleRate: number;
  /** 选项。 */
  readonly options: SpectrogramOptions;
}

/** 频谱分析请求。 */
export interface SpectrumRequest {
  /** 消息类型。 */
  readonly type: "spectrum";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 声道。 */
  readonly samples: Float32Array[];
  /** 采样率。 */
  readonly sampleRate: number;
  /** 中心采样。 */
  readonly centerSample: number;
  /** FFT 长度。 */
  readonly fftSize: number;
}

/** Worker 请求。 */
export type VisualWorkerRequest = SpectrogramRequest | SpectrumRequest;

/** 频谱图响应。 */
export interface SpectrogramResponse {
  /** 消息类型。 */
  readonly type: "spectrogram";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 结果。 */
  readonly data: SpectrogramData;
}

/** 频谱响应。 */
export interface SpectrumResponse {
  /** 消息类型。 */
  readonly type: "spectrum";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 每个频点 dBFS。 */
  readonly values: Float32Array;
  /** FFT 长度。 */
  readonly fftSize: number;
}

/** 错误响应。 */
export interface VisualErrorResponse {
  /** 消息类型。 */
  readonly type: "error";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 错误码。 */
  readonly code: ErrorCode;
  /** 错误信息。 */
  readonly message: string;
}

/** Worker 响应。 */
export type VisualWorkerResponse = SpectrogramResponse | SpectrumResponse | VisualErrorResponse;

/**
 * 可视化 Worker 会话（可在 Node 测试中直接驱动）。
 */
export class VisualWorkerSession {
  private readonly emit: (message: VisualWorkerResponse) => void;

  /**
   * @param emit 响应输出
   */
  constructor(emit: (message: VisualWorkerResponse) => void) {
    this.emit = emit;
  }

  /**
   * 处理一条请求。
   *
   * @param request 请求
   * @returns 完成 Promise
   */
  async handle(request: VisualWorkerRequest): Promise<void> {
    try {
      if (request.type === "spectrogram") {
        const mono = mixToMono(request.samples);
        const data = computeSpectrogram(mono, request.sampleRate, request.options);
        this.emit({ type: "spectrogram", requestId: request.requestId, data });
        return;
      }
      const mono = mixToMono(request.samples);
      const values = analyzeSpectrum(mono, request.centerSample, request.fftSize);
      this.emit({ type: "spectrum", requestId: request.requestId, values, fftSize: request.fftSize });
    } catch (error) {
      const wrapped = toAudioLensError(error, "VISUALIZATION_RENDER_FAILED");
      this.emit({
        type: "error",
        requestId: request.requestId,
        code: wrapped.code,
        message: wrapped.message,
      });
    }
  }
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<VisualWorkerRequest>) => void) | null;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
}

const workerScope = (() => {
  if (typeof self === "undefined" || typeof window !== "undefined") {
    return null;
  }
  const candidate = self as unknown as Partial<WorkerScope>;
  return typeof candidate.postMessage === "function" ? (candidate as WorkerScope) : null;
})();

if (workerScope) {
  const session = new VisualWorkerSession((message) => {
    if (message.type === "spectrogram") {
      workerScope.postMessage(message, [message.data.frames.buffer as Transferable]);
      return;
    }
    if (message.type === "spectrum") {
      workerScope.postMessage(message, [message.values.buffer as Transferable]);
      return;
    }
    workerScope.postMessage(message);
  });
  workerScope.onmessage = (event: MessageEvent<VisualWorkerRequest>) => {
    void session.handle(event.data);
  };
}
