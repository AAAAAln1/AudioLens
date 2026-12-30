/**
 * vNext 公共类型：工具回执、预算余量与运行计数器。
 */

/** 工具成功回执。 */
export interface ToolSuccessResult {
  /** 本地调用 ID。 */
  readonly callId: string;
  readonly ok: true;
  /** 本地绑定的短引用。 */
  readonly scopeRef?: string;
  /** 事实数据。 */
  readonly data: unknown;
}

/** 工具失败回执。 */
export interface ToolErrorResult {
  /** 本地调用 ID。 */
  readonly callId: string;
  readonly ok: false;
  /** 结构化错误码。 */
  readonly code: string;
  /** 相关字段。 */
  readonly field?: string;
  /** 允许值或范围。 */
  readonly allowed?: unknown;
  /** 是否可据此修正后重试。 */
  readonly retryable?: boolean;
}

/** 工具回执。 */
export type ToolCallResult = ToolSuccessResult | ToolErrorResult;

/** 剩余预算（发给模型）。 */
export interface RemainingBudget {
  /** 本运行内还可发起的新决策。 */
  readonly decisions: number;
  /** 整条自主链剩余的工具调用数。 */
  readonly calls: number;
  /** 本运行剩余发送数。 */
  readonly sends: number;
}

/** 运行计数器（用于核对 2.3.2）。 */
export interface DispatchCounters {
  /** 新决策数。 */
  decisions: number;
  /** 网络发送次数（含重试、修复、压缩、整包降级）。 */
  sends: number;
  /** 已接纳批次的工具调用数（含缓存命中与可恢复参数错误）。 */
  toolCalls: number;
  /** 已用网络重试（含整包降级）。 */
  retriesUsed: number;
  /** 已用格式修复。 */
  repairsUsed: number;
  /** 已用 413 精简。 */
  compactionsUsed: number;
  /** 已用流式降级为整包。 */
  fallbacksUsed: number;
  /** 实际执行（非缓存）的工具次数。 */
  executions: number;
  /** 缓存命中次数。 */
  cacheHits: number;
  /** 实际候选 DSP 次数（由宿主在工具结果上报）。 */
  dsp: number;
}

/** 创建初始计数器。 */
export function emptyCounters(): DispatchCounters {
  return {
    decisions: 0,
    sends: 0,
    toolCalls: 0,
    retriesUsed: 0,
    repairsUsed: 0,
    compactionsUsed: 0,
    fallbacksUsed: 0,
    executions: 0,
    cacheHits: 0,
    dsp: 0,
  };
}
