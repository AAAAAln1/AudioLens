/**
 * 测量 Worker：接收 measure 请求并返回完整测量结果。
 */
import { toAudioLensError, type ErrorCode } from "../core/errors";
import { measure } from "../core/measure/index";
import type { MeasurementResult } from "../core/measure/types";

/** 测量请求。 */
export interface MeasureRequest {
  /** 消息类型。 */
  readonly type: "measure";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 每声道采样。 */
  readonly samples: Float32Array[];
  /** 采样率。 */
  readonly sampleRate: number;
}

/** 测量成功响应。 */
export interface MeasureResultResponse {
  /** 消息类型。 */
  readonly type: "result";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 测量结果。 */
  readonly measurement: MeasurementResult;
}

/** 错误响应。 */
export interface WorkerErrorResponse {
  /** 消息类型。 */
  readonly type: "error";
  /** 请求 ID。 */
  readonly requestId: string;
  /** 错误码。 */
  readonly code: ErrorCode;
  /** 错误信息。 */
  readonly message: string;
}

/** 测量响应。 */
export type MeasureResponse = MeasureResultResponse | WorkerErrorResponse;

/**
 * 处理测量请求（同步，纯函数，便于单元测试）。
 *
 * @param request 请求
 * @returns 响应
 */
export function handleMeasureRequest(request: MeasureRequest): MeasureResponse {
  try {
    return {
      type: "result",
      requestId: request.requestId,
      measurement: measure(request.samples, request.sampleRate),
    };
  } catch (error) {
    const wrapped = toAudioLensError(error, "WORKER_ERROR");
    return {
      type: "error",
      requestId: request.requestId,
      code: wrapped.code,
      message: wrapped.message,
    };
  }
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<MeasureRequest>) => void) | null;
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
  workerScope.onmessage = (event: MessageEvent<MeasureRequest>) => {
    const response = handleMeasureRequest(event.data);
    workerScope.postMessage(response);
  };
}
