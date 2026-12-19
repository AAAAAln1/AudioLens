/**
 * LLM 调用遥测：请求 ID、延迟、错误率与 token 估算。
 *
 * 只记录元数据，不记录密钥、音频、完整文件路径或请求正文。
 */

/** 单次调用遥测记录。 */
export interface LlmTelemetryEntry {
  /** 请求 ID（客户端生成，用于关联日志）。 */
  readonly requestId: string;
  /** ISO 时间。 */
  readonly timestamp: string;
  /** 是否成功。 */
  readonly ok: boolean;
  /** 尝试次数（含首次）。 */
  readonly attempts: number;
  /** 端到端延迟毫秒。 */
  readonly latencyMs: number;
  /** 估算 token 数（输入 + 输出）。 */
  readonly tokensEstimate: number;
  /** 错误码；成功时为 null。 */
  readonly errorCode: string | null;
}

/** 遥测快照。 */
export interface LlmTelemetrySnapshot {
  /** 总请求数。 */
  readonly requests: number;
  /** 失败请求数。 */
  readonly errors: number;
  /** 错误率 0–1。 */
  readonly errorRate: number;
  /** 平均延迟毫秒。 */
  readonly averageLatencyMs: number;
  /** 估算 token 总数。 */
  readonly tokensEstimateTotal: number;
  /** 最近一次错误码。 */
  readonly lastErrorCode: string | null;
}

/** 遥测记录器。 */
export interface LlmTelemetry {
  /**
   * 追加一条记录。
   *
   * @param entry 记录
   */
  record(entry: LlmTelemetryEntry): void;
  /**
   * 读取快照。
   *
   * @returns 汇总
   */
  snapshot(): LlmTelemetrySnapshot;
  /**
   * 读取最近的记录（有界副本）。
   *
   * @returns 记录
   */
  entries(): readonly LlmTelemetryEntry[];
}

/** 默认内存上限。 */
export const LLM_TELEMETRY_LIMIT = 200;

/**
 * 粗略估算 token 数：英文字符约 4 字符/token，中文按 1 字符/token 折中。
 *
 * @param text 文本
 * @returns 估算 token
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let wide = 0;
  for (const char of text) {
    if (char.charCodeAt(0) > 0x2e80) {
      wide += 1;
    }
  }
  const narrow = text.length - wide;
  return Math.max(1, wide + Math.ceil(narrow / 4));
}

/**
 * 创建有界遥测记录器。
 *
 * @param limit 内存上限（默认 200）
 * @returns 记录器
 */
export function createLlmTelemetry(limit = LLM_TELEMETRY_LIMIT): LlmTelemetry {
  const buffer: LlmTelemetryEntry[] = [];
  return {
    record(entry: LlmTelemetryEntry): void {
      buffer.push(entry);
      if (buffer.length > limit) {
        buffer.splice(0, buffer.length - limit);
      }
    },
    snapshot(): LlmTelemetrySnapshot {
      if (buffer.length === 0) {
        return {
          requests: 0,
          errors: 0,
          errorRate: 0,
          averageLatencyMs: 0,
          tokensEstimateTotal: 0,
          lastErrorCode: null,
        };
      }
      let errors = 0;
      let latency = 0;
      let tokens = 0;
      let lastErrorCode: string | null = null;
      for (const entry of buffer) {
        if (!entry.ok) {
          errors += 1;
          lastErrorCode = entry.errorCode;
        }
        latency += entry.latencyMs;
        tokens += entry.tokensEstimate;
      }
      return {
        requests: buffer.length,
        errors,
        errorRate: errors / buffer.length,
        averageLatencyMs: latency / buffer.length,
        tokensEstimateTotal: tokens,
        lastErrorCode,
      };
    },
    entries(): readonly LlmTelemetryEntry[] {
      return [...buffer];
    },
  };
}
