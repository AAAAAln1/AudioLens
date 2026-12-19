/**
 * LLM 翻译层类型：请求、结果与适配器接口。
 *
 * 请求禁止包含音频、PCM、频谱原始数组、文件路径或二进制数据。
 */
import type { DiagnosisReport } from "../diagnose/types";
import type { MeasurementResult } from "../measure/types";
import type { ParamSchemaSummary } from "../params/schema/index";

/** 翻译请求。 */
export interface TranslationRequest {
  /** 诊断报告。 */
  readonly diagnosis: DiagnosisReport;
  /** 测量结果。 */
  readonly measurement: MeasurementResult;
  /** 用户意图原文。 */
  readonly intent: string;
  /** 参数 Schema 摘要。 */
  readonly schema: ParamSchemaSummary;
  /** 语言。 */
  readonly locale: "zh-CN";
}

/** 翻译结果。 */
export interface TranslationResult {
  /** Schema 版本。 */
  readonly schemaVersion: 1;
  /** 全量参数值（缺失键已用默认值补齐）。 */
  readonly params: Record<string, unknown>;
  /** 参数理由，仅包含发生变更的键。 */
  readonly reasons: Record<string, string>;
  /** 置信度 0–1。 */
  readonly confidence: number;
  /** 模式。 */
  readonly mode: "llm" | "template";
  /** 警告。 */
  readonly warnings: string[];
  /** 实际变更的参数键。 */
  readonly changedKeys: string[];
  /** 缺失并以默认值补齐的参数键。 */
  readonly missingKeys: string[];
  /** 越界并被钳制的参数键。 */
  readonly clampedKeys: string[];
}

/** 翻译适配器。 */
export interface TranslationAdapter {
  /**
   * 翻译意图。
   *
   * @param request 请求
   * @param signal 中止信号
   * @returns 翻译结果
   */
  translate(request: TranslationRequest, signal?: AbortSignal): Promise<TranslationResult>;
}

/** 翻译模式。 */
export type TranslationMode = "deterministic" | "llm";

/** 适配器配置（不含任何密钥；认证由同源 Gateway 负责）。 */
export interface AdapterOptions {
  /** 模式；未设置按 deterministic。 */
  readonly mode?: TranslationMode;
  /** 端点；仅 llm 模式使用。 */
  readonly endpoint?: string;
  /** 模型名。 */
  readonly model?: string;
  /** 推理强度，未设置时沿用服务端默认值。 */
  readonly reasoningEffort?: import("./models").ReasoningEffort;
  /** fetch 实现（测试注入）。 */
  readonly fetchImpl?: typeof fetch;
  /** 单次请求超时毫秒；默认 20000。 */
  readonly timeoutMs?: number;
  /** 429/5xx 重试次数；默认 2。 */
  readonly maxRetries?: number;
  /** 遥测回调（只含元数据）。 */
  readonly onTelemetry?: (entry: import("./telemetry").LlmTelemetryEntry) => void;
}
