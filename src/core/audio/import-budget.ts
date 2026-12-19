/**
 * 导入容量协商：以设备可用内存与架构副本数计算容量，禁止固定字节/采样点上限。
 *
 * 设计要点：
 * 1. 预算来源优先 `performance.memory`，不可用时使用保守常量并标注估算来源；
 * 2. 容量判定只决定「整段驻留」还是「流式分块」，不作为拒绝导入的理由；
 * 3. 仅当流式路径不可用且所需内存超过预算时，才构造 `FILE_TOO_LARGE`，
 *    且消息必须包含实际时长、所需内存、可用预算与可执行建议。
 */
import limits from "../../../config/limits.json";
import { AudioLensError } from "../errors";

/** 每采样字节数（float32）。 */
export const BYTES_PER_SAMPLE = 4;

/** 保守堆上限：无法探测时使用。 */
export const CONSERVATIVE_HEAP_BYTES = 512 * 1024 * 1024;

/** 预算来源。 */
export type BudgetSource = "measured" | "conservative";

/** 内存预算。 */
export interface MemoryBudget {
  /** 设备可用字节数（探测值或保守上限）。 */
  readonly availableBytes: number;
  /** 可分配给音频处理的预算字节数。 */
  readonly budgetBytes: number;
  /** 预算比例。 */
  readonly ratio: number;
  /** 架构常量：同时驻留的等价副本数。 */
  readonly requiredCopies: number;
  /** 预算来源。 */
  readonly source: BudgetSource;
}

/** 预算覆盖项（测试与部署可注入）。 */
export interface MemoryBudgetOverride {
  /** 直接指定可用字节数。 */
  readonly availableBytes?: number;
  /** 预算比例，0–1。 */
  readonly ratio?: number;
  /** 副本数，≥1。 */
  readonly requiredCopies?: number;
}

/** 容量请求。 */
export interface CapacityRequest {
  /** 每声道采样点数；未知（压缩格式未解码）时为 null。 */
  readonly totalSamples: number | null;
  /** 声道数。 */
  readonly channels: number;
  /** 采样率。 */
  readonly sampleRate: number;
  /** 压缩文件字节数；未知时为 null。 */
  readonly fileBytes: number | null;
  /** 流式路径是否可用。 */
  readonly streamingAvailable: boolean;
  /** 预算覆盖。 */
  readonly budget?: MemoryBudgetOverride;
}

/** 导入模式。 */
export type ImportMode = "memory" | "streaming" | "unavailable";

/** 容量判定结果。 */
export interface CapacityVerdict {
  /** 采用的导入模式。 */
  readonly mode: ImportMode;
  /** 整段驻留所需字节数。 */
  readonly requiredBytes: number;
  /** 可用预算字节数。 */
  readonly budgetBytes: number;
  /** 整段驻留容量（每声道采样点数）。 */
  readonly capacitySamples: number;
  /** 音频时长（秒）；未知时为 0。 */
  readonly durationSeconds: number;
  /** 文件字节数；未知时为 0。 */
  readonly fileBytes: number;
  /** 预算来源。 */
  readonly source: BudgetSource;
  /** 说明文本（面向用户，含数字与建议）；仅在 unavailable 时非空。 */
  readonly message: string | null;
}

/** 浏览器堆信息（Chromium 专有，缺失时按保守预算）。 */
interface HeapMemoryInfo {
  readonly usedJSHeapSize?: number;
  readonly jsHeapSizeLimit?: number;
}

/** 带 heap 信息的 performance。 */
interface PerformanceWithMemory {
  readonly memory?: HeapMemoryInfo;
}

/**
 * 读取浏览器堆信息。
 *
 * @returns 堆信息；不可用时 null
 */
function readHeapMemory(): HeapMemoryInfo | null {
  if (typeof performance === "undefined") {
    return null;
  }
  const candidate = performance as Performance & PerformanceWithMemory;
  const memory = candidate.memory;
  if (!memory) {
    return null;
  }
  const limit = memory.jsHeapSizeLimit;
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
    return null;
  }
  return memory;
}

/**
 * 解析内存预算。
 *
 * @param override 覆盖项
 * @returns 预算
 */
export function resolveMemoryBudget(override: MemoryBudgetOverride = {}): MemoryBudget {
  const ratio = clampNumber(override.ratio ?? limits.memoryBudgetRatio, 0.05, 1);
  const requiredCopies = Math.max(1, Math.round(override.requiredCopies ?? limits.requiredCopies));
  if (typeof override.availableBytes === "number" && Number.isFinite(override.availableBytes)) {
    const available = Math.max(1, Math.floor(override.availableBytes));
    return {
      availableBytes: available,
      budgetBytes: Math.max(1, Math.floor(available * ratio)),
      ratio,
      requiredCopies,
      source: "measured",
    };
  }
  const configured = limits.memoryBudgetBytes;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return {
      availableBytes: Math.floor(configured),
      budgetBytes: Math.max(1, Math.floor(configured * ratio)),
      ratio,
      requiredCopies,
      source: "measured",
    };
  }
  const heap = readHeapMemory();
  if (heap) {
    const limit = heap.jsHeapSizeLimit ?? 0;
    const used = typeof heap.usedJSHeapSize === "number" ? heap.usedJSHeapSize : 0;
    const available = Math.max(1, limit - Math.max(0, used));
    return {
      availableBytes: available,
      budgetBytes: Math.max(1, Math.floor(available * ratio)),
      ratio,
      requiredCopies,
      source: "measured",
    };
  }
  return {
    availableBytes: CONSERVATIVE_HEAP_BYTES,
    budgetBytes: Math.max(1, Math.floor(CONSERVATIVE_HEAP_BYTES * ratio)),
    ratio,
    requiredCopies,
    source: "conservative",
  };
}

/**
 * 限制数值到区间。
 *
 * @param value 输入
 * @param min 最小
 * @param max 最大
 * @returns 限制值
 */
function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * 计算整段驻留容量（每声道采样点数）。
 *
 * @param channels 声道数
 * @param budget 预算
 * @returns 容量采样点数
 */
export function capacitySamples(channels: number, budget: MemoryBudget): number {
  const safeChannels = Math.max(1, Math.round(channels));
  const perSample = BYTES_PER_SAMPLE * safeChannels * budget.requiredCopies;
  return Math.max(0, Math.floor(budget.budgetBytes / perSample));
}

/**
 * 格式化时长文本。
 *
 * @param seconds 秒
 * @returns `h:mm:ss` 或 `m:ss` 文本
 */
export function formatDurationLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return "未知";
  }
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
  }
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

/**
 * 格式化字节文本（MB，保留 1 位小数）。
 *
 * @param bytes 字节
 * @returns 文本
 */
export function formatBytesLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "未知";
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 生成容量建议文本。
 *
 * @param durationSeconds 实际时长
 * @param requiredBytes 实际需求
 * @param budgetBytes 可用预算
 * @param fileBytes 文件字节数
 * @returns 面向用户的说明
 */
export function buildCapacityMessage(
  durationSeconds: number,
  requiredBytes: number,
  budgetBytes: number,
  fileBytes: number,
): string {
  const duration = durationSeconds > 0 ? formatDurationLabel(durationSeconds) : "无法预判（压缩格式）";
  const file = fileBytes > 0 ? formatBytesLabel(fileBytes) : "未知";
  return [
    `音频时长 ${duration}，文件 ${file}，整段解码需要约 ${formatBytesLabel(requiredBytes)}，`,
    `当前设备可用预算约 ${formatBytesLabel(budgetBytes)}。`,
    "建议：关闭其他占用内存的标签页或程序后重试；",
    "使用 Chrome/Edge 90+ 打开以启用 WAV 流式分块处理；",
    "或将素材拆分为多段分别处理后再合并。",
  ].join("");
}

/**
 * 评估导入容量。
 *
 * @param request 请求
 * @returns 判定结果
 */
export function assessCapacity(request: CapacityRequest): CapacityVerdict {
  const budget = resolveMemoryBudget(request.budget ?? {});
  const channels = Math.max(1, Math.round(request.channels));
  const sampleRate = Math.max(1, Math.round(request.sampleRate));
  const capacity = capacitySamples(channels, budget);
  const knownSamples = request.totalSamples !== null && Number.isFinite(request.totalSamples);
  const totalSamples = knownSamples ? Math.max(0, Math.round(request.totalSamples as number)) : 0;
  const requiredBytes = knownSamples ? totalSamples * channels * BYTES_PER_SAMPLE : 0;
  const durationSeconds = knownSamples && sampleRate > 0 ? totalSamples / sampleRate : 0;
  const fileBytes =
    request.fileBytes !== null && Number.isFinite(request.fileBytes) ? Math.max(0, request.fileBytes) : 0;
  if (!knownSamples) {
    // 压缩格式无法在解码前得知时长：交给浏览器解码器尝试，不设人为上限。
    return {
      mode: request.streamingAvailable ? "streaming" : "memory",
      requiredBytes: 0,
      budgetBytes: budget.budgetBytes,
      capacitySamples: capacity,
      durationSeconds: 0,
      fileBytes,
      source: budget.source,
      message: null,
    };
  }
  if (totalSamples <= capacity) {
    return {
      mode: "memory",
      requiredBytes,
      budgetBytes: budget.budgetBytes,
      capacitySamples: capacity,
      durationSeconds,
      fileBytes,
      source: budget.source,
      message: null,
    };
  }
  if (request.streamingAvailable) {
    return {
      mode: "streaming",
      requiredBytes,
      budgetBytes: budget.budgetBytes,
      capacitySamples: capacity,
      durationSeconds,
      fileBytes,
      source: budget.source,
      message: null,
    };
  }
  return {
    mode: "unavailable",
    requiredBytes,
    budgetBytes: budget.budgetBytes,
    capacitySamples: capacity,
    durationSeconds,
    fileBytes,
    source: budget.source,
    message: buildCapacityMessage(durationSeconds, requiredBytes, budget.budgetBytes, fileBytes),
  };
}

/**
 * 由判定结果构造错误。
 *
 * @param verdict 判定结果
 * @param fileName 文件名（仅记录扩展名与大小，不记录完整路径）
 * @returns FILE_TOO_LARGE 错误
 */
export function capacityError(verdict: CapacityVerdict, fileName: string): AudioLensError {
  return new AudioLensError("FILE_TOO_LARGE", verdict.message ?? "设备内存不足且流式路径不可用", {
    fileName,
    durationSeconds: Math.round(verdict.durationSeconds),
    requiredBytes: verdict.requiredBytes,
    budgetBytes: verdict.budgetBytes,
    capacitySamples: verdict.capacitySamples,
    fileBytes: verdict.fileBytes,
    budgetSource: verdict.source,
  });
}

/**
 * 构造流式不可用错误。
 *
 * @param reason 原因
 * @param fileName 文件名
 * @returns STREAMING_UNAVAILABLE 错误
 */
export function streamingUnavailableError(reason: string, fileName: string): AudioLensError {
  return new AudioLensError(
    "STREAMING_UNAVAILABLE",
    `当前浏览器不支持流式处理：${reason}。建议使用 Chrome/Edge 90+。`,
    {
      fileName,
    },
  );
}
