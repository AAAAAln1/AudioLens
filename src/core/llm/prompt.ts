/**
 * 翻译 Prompt。
 */
import type { MeasurementResult } from "../measure/types";
import type { ParamSchemaSummary } from "../params/schema/index";
import type { TranslationRequest } from "./types";

/** Prompt 版本。 */
export const PROMPT_VERSION = "v1";

/** 固定系统提示词（禁止删改）。 */
export const SYSTEM_PROMPT = `You are an audio parameter translator.
You never process audio.
You never call tools.
You output only one JSON object.
You must not invent parameter keys.
You must not output values outside the ranges in the schema.
If a value is uncertain, use the schema default.
Every changed parameter must include a Chinese reason.`;

/** 测量摘要。 */
export interface MeasurementSummary {
  /** 采样率。 */
  readonly sampleRate: number;
  /** 声道数。 */
  readonly channels: number;
  /** 每声道采样点数。 */
  readonly samplesPerChannel: number;
  /** 峰值 dBFS。 */
  readonly peakDb: number;
  /** RMS dBFS。 */
  readonly rmsDb: number;
  /** 峰值因数 dB。 */
  readonly crestDb: number;
  /** 综合响度。 */
  readonly lufs: number;
  /** 响度范围。 */
  readonly lra: number;
  /** 真峰值。 */
  readonly truePeakDbtp: number;
  /** 削波数量。 */
  readonly clippingCount: number;
  /** 最长削波长度。 */
  readonly clippingLongestRun: number;
  /** DC 最大绝对值。 */
  readonly dcOffsetMaxAbs: number;
  /** 左右相关。 */
  readonly correlation: number;
  /** 静音比例。 */
  readonly silenceRatio: number;
  /** 低中频堆积。 */
  readonly mudDb: number;
  /** 高频刺耳。 */
  readonly harshDb: number;
  /** 低频空缺。 */
  readonly lowNullDb: number;
  /** 高频上限。 */
  readonly hfCutoffHz: number;
  /** onset 数量。 */
  readonly onsetCount: number;
  /** 间隔变异系数。 */
  readonly intervalCv: number;
}

/**
 * 构造测量摘要，排除频谱原始数组与共振列表。
 *
 * @param measurement 测量结果
 * @returns 摘要
 */
export function buildMeasurementSummary(measurement: MeasurementResult): MeasurementSummary {
  return {
    sampleRate: measurement.sampleRate,
    channels: measurement.channels,
    samplesPerChannel: measurement.samplesPerChannel,
    peakDb: measurement.peakDb,
    rmsDb: measurement.rmsDb,
    crestDb: measurement.crestDb,
    lufs: measurement.lufs,
    lra: measurement.lra,
    truePeakDbtp: measurement.truePeakDbtp,
    clippingCount: measurement.clipping.count,
    clippingLongestRun: measurement.clipping.longestRun,
    dcOffsetMaxAbs: measurement.dcOffset.maxAbs,
    correlation: measurement.correlation,
    silenceRatio: measurement.silenceRatio,
    mudDb: measurement.mudDb,
    harshDb: measurement.harshDb,
    lowNullDb: measurement.lowNullDb,
    hfCutoffHz: measurement.hfCutoffHz,
    onsetCount: measurement.performance.onsetCount,
    intervalCv: measurement.performance.intervalCv,
  };
}

/**
 * 构造参数 Schema 摘要 JSON。
 *
 * @param schema Schema 摘要
 * @returns JSON 字符串
 */
export function serializeSchema(schema: ParamSchemaSummary): string {
  return JSON.stringify(schema);
}

/**
 * 构造用户消息。
 *
 * @param request 翻译请求
 * @returns 用户消息字符串
 */
export function buildUserPrompt(request: TranslationRequest): string {
  const diagnosis = JSON.stringify(request.diagnosis, null, 2);
  const measurement = JSON.stringify(buildMeasurementSummary(request.measurement), null, 2);
  const schema = serializeSchema(request.schema);
  const outputShape = JSON.stringify(
    {
      params: { "loudness.targetLufs": -16 },
      reasons: { "loudness.targetLufs": "课堂录音需要更稳的响度" },
      confidence: 0.8,
    },
    null,
    2,
  );
  return [
    "诊断摘要：",
    diagnosis,
    "测量摘要：",
    measurement,
    `用户意图：${request.intent.length > 0 ? request.intent : "（未提供）"}`,
    "参数 Schema：",
    schema,
    "输出 JSON 形状（仅允许 params、reasons、confidence）：",
    outputShape,
    // 部分上游中转会丢弃 system 消息（2026-12-28 实测），把系统约束同步写进用户消息。
    "系统约束：",
    SYSTEM_PROMPT,
    "禁止事项：",
    "1. 禁止输出音频、PCM、频谱原始数组、文件路径或二进制数据。",
    "2. 禁止发明 Schema 之外的参数键。",
    "3. 禁止输出超出 Schema 范围的值。",
    "4. 仅输出一个 JSON 对象，不要输出解释文字或代码块。",
  ].join("\n");
}
