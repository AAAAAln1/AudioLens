/**
 * OpenAI-compatible 翻译适配器。
 *
 * 确定性模式只调用模板；LLM 模式仅允许访问单一端点；
 * 解析或校验失败时最多发起一次修复请求，仍失败则降级模板。
 */
import { AudioLensError } from "../errors";
import { createDefaultState } from "../params/defaults";
import { PARAM_KEYS, PARAM_SCHEMA_MAP } from "../params/schema/index";
import type { ParamDefinition, ParamState } from "../params/types";
import { clampValue, validateState, validateValue } from "../params/validate";
import { requestAgentCompletion, type AgentGatewayConfig, type GatewayCallOptions } from "./gateway";
import { AGENT_DEFAULTS } from "./limits";
import { parseModelOutput } from "./parse";
import { buildUserPrompt, SYSTEM_PROMPT } from "./prompt";
import { templateTranslate } from "./template";
import type {
  AdapterOptions as BaseAdapterOptions,
  TranslationAdapter,
  TranslationMode,
  TranslationRequest,
  TranslationResult,
} from "./types";

/** 单次会话最大请求次数。 */
const MAX_REQUESTS = 2;

export type AdapterOptions = BaseAdapterOptions & Pick<GatewayCallOptions, "onAttempt" | "onRetry">;

/** 允许的顶层字段。 */
const TOP_LEVEL_KEYS = ["params", "reasons", "confidence"];

/**
 * 判断是否为普通对象。
 *
 * @param value 任意值
 * @returns 是否为对象
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 解析模式：未设置或 deterministic 均走模板。
 *
 * @param options 配置
 * @returns 模式
 */
export function resolveMode(options: AdapterOptions = {}): TranslationMode {
  if (options.mode) {
    return options.mode;
  }
  return "deterministic";
}

/**
 * 按步长量化数字。
 *
 * @param definition 定义
 * @param value 数字
 * @returns 量化值
 */
function quantize(definition: ParamDefinition, value: number): number {
  if (definition.step !== undefined && definition.step > 0 && definition.min !== undefined) {
    const steps = Math.round((value - definition.min) / definition.step);
    return Number((definition.min + steps * definition.step).toFixed(6));
  }
  return value;
}

/**
 * 校验并规范化模型输出。
 *
 * @param content 模型输出文本
 * @param request 翻译请求
 * @returns 结果或错误列表
 */
export function parseAndValidate(
  content: string,
  request: TranslationRequest,
): { readonly ok: true; readonly result: TranslationResult } | { readonly ok: false; readonly errors: string[] } {
  if (request.schema.schemaVersion !== 2) {
    return { ok: false, errors: ["SCHEMA_VERSION: 仅支持 v2"] };
  }
  const parsed = parseModelOutput(content);
  if (!parsed.ok) {
    return { ok: false, errors: [`${parsed.code}: ${parsed.message}`] };
  }
  if (!isRecord(parsed.value)) {
    return { ok: false, errors: ["TOP_LEVEL: 必须为 JSON 对象"] };
  }
  const payload = parsed.value;
  const errors: string[] = [];
  for (const key of Object.keys(payload)) {
    if (!TOP_LEVEL_KEYS.includes(key)) {
      errors.push(`TOP_LEVEL: 不允许字段 ${key}`);
    }
  }
  const rawParams = payload.params;
  const rawReasons = payload.reasons;
  const confidence = payload.confidence;
  if (!isRecord(rawParams)) {
    errors.push("params: 必须为对象");
  }
  if (!isRecord(rawReasons)) {
    errors.push("reasons: 必须为对象");
  }
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    errors.push("confidence: 必须为 0–1 的有限数字");
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  const params = rawParams as Record<string, unknown>;
  const reasons = rawReasons as Record<string, string>;
  for (const key of Object.keys(params)) {
    if (!PARAM_SCHEMA_MAP[key]) {
      errors.push(`UNKNOWN_KEY: ${key}`);
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const defaults = createDefaultState();
  const state: ParamState = { ...defaults };
  const accepted: Record<string, unknown> = {};
  const acceptedReasons: Record<string, string> = {};
  const clampedKeys: string[] = [];
  let missingReasons = 0;

  for (const [key, rawValue] of Object.entries(params)) {
    const definition = PARAM_SCHEMA_MAP[key];
    if (!definition) {
      continue;
    }
    let value = rawValue;
    let validation = validateValue(definition, value);
    if (!validation.ok && (validation.code === "RANGE" || validation.code === "STEP")) {
      if (definition.type === "number" && typeof value === "number") {
        value = quantize(definition, value);
      }
      value = clampValue(definition, value);
      clampedKeys.push(key);
      validation = validateValue(definition, value);
    }
    if (!validation.ok) {
      errors.push(`${key}: ${validation.message}`);
      continue;
    }
    const reason = reasons[key];
    if (typeof reason !== "string" || reason.trim().length === 0) {
      missingReasons += 1;
      continue;
    }
    state[key] = { value, source: "model", reason };
    accepted[key] = value;
    acceptedReasons[key] = reason;
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const stateResult = validateState(state);
  if (!stateResult.ok) {
    return { ok: false, errors: [`CROSS_CONSTRAINT: ${stateResult.message}`] };
  }

  const fullParams: Record<string, unknown> = {};
  for (const key of PARAM_KEYS) {
    fullParams[key] = state[key]?.value;
  }
  const missingKeys = PARAM_KEYS.filter((key) => !(key in params));
  const warnings: string[] = [];
  if (missingReasons > 0) {
    warnings.push(`MISSING_REASONS:${missingReasons}`);
  }
  if (clampedKeys.length > 0) {
    warnings.push(`CLAMPED_KEYS:${clampedKeys.length}`);
  }
  return {
    ok: true,
    result: {
      schemaVersion: 1,
      params: fullParams,
      reasons: acceptedReasons,
      confidence: typeof confidence === "number" ? confidence : 0,
      mode: "llm",
      warnings,
      changedKeys: Object.keys(accepted),
      missingKeys,
      clampedKeys,
    },
  };
}

/**
 * 判断是否因钳制比例过高而降级。
 *
 * @param result 结果
 * @param request 请求
 * @returns 最终结果
 */
function applyClampPolicy(result: TranslationResult, request: TranslationRequest): TranslationResult {
  const providedCount = Object.keys(result.reasons).length + result.clampedKeys.length;
  if (providedCount === 0) {
    return result;
  }
  if (result.clampedKeys.length / providedCount > 0.2) {
    const template = templateTranslate(request);
    return {
      ...template,
      warnings: Array.from(new Set([...template.warnings, "CLAMPED_TOO_MANY"])),
      clampedKeys: Array.from(new Set([...template.clampedKeys, ...result.clampedKeys])),
    };
  }
  return result;
}

/**
 * 构造模板兜底结果。
 *
 * @param request 请求
 * @param warning 警告
 * @returns 翻译结果
 */
function fallback(request: TranslationRequest, warning: string): TranslationResult {
  const template = templateTranslate(request);
  return { ...template, warnings: Array.from(new Set([...template.warnings, warning])) };
}

/**
 * 请求一次 Chat Completion（经同源 Gateway，无密钥）。
 *
 * @param options 配置
 * @param messages 消息
 * @param signal 中止信号
 * @returns 内容文本
 * @throws AudioLensError 网络、HTTP 或空响应
 */
async function requestCompletion(
  options: AdapterOptions,
  messages: { role: "system" | "user"; content: string }[],
  signal?: AbortSignal,
): Promise<string> {
  const gateway: AgentGatewayConfig = {
    ...AGENT_DEFAULTS,
    schemaVersion: 1,
    enabled: true,
    endpoint: options.endpoint ?? "/api/agent",
    model: options.model ?? "",
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    timeoutMs: options.timeoutMs ?? AGENT_DEFAULTS.timeoutMs,
    maxRetries: options.maxRetries ?? AGENT_DEFAULTS.maxRetries,
  };
  const startedAt = Date.now();
  let attempts = 0;
  try {
    const completion = await requestAgentCompletion(gateway, messages, {
      ...(signal ? { signal } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      onAttempt(attempt) {
        attempts = attempt;
        options.onAttempt?.(attempt);
      },
      ...(options.onRetry ? { onRetry: options.onRetry } : {}),
    });
    options.onTelemetry?.({
      requestId: completion.requestId,
      timestamp: new Date().toISOString(),
      ok: true,
      attempts: completion.attempts,
      latencyMs: completion.latencyMs,
      tokensEstimate: completion.tokensEstimate,
      errorCode: null,
    });
    return completion.content;
  } catch (error) {
    const wrapped =
      error instanceof AudioLensError
        ? error
        : new AudioLensError("LLM_UNAVAILABLE", error instanceof Error ? error.message : "LLM 请求失败");
    options.onTelemetry?.({
      requestId: wrapped.details?.["requestId"]?.toString() ?? "unknown",
      timestamp: new Date().toISOString(),
      ok: false,
      attempts,
      latencyMs: Math.max(0, Date.now() - startedAt),
      tokensEstimate: 0,
      errorCode: wrapped.code,
    });
    throw wrapped;
  }
}

/**
 * 构造修复消息。
 *
 * @param original 原始响应
 * @param errors 错误列表
 * @returns 消息
 */
function repairMessages(original: string, errors: readonly string[]): { role: "system" | "user"; content: string }[] {
  return [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        "上一次响应无法使用。请只输出修正后的 JSON 对象，不要输出解释或代码块。",
        "原始响应：",
        original,
        "错误列表：",
        ...errors.map((error, index) => `${index + 1}. ${error}`),
      ].join("\n"),
    },
  ];
}

/**
 * LLM 模式翻译。
 *
 * @param request 请求
 * @param options 配置
 * @param signal 中止信号
 * @returns 翻译结果
 * @throws AudioLensError 中止
 */
async function translateWithLlm(
  request: TranslationRequest,
  options: AdapterOptions,
  signal?: AbortSignal,
): Promise<TranslationResult> {
  try {
    const first = await requestCompletion(
      options,
      [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildUserPrompt(request) },
      ],
      signal,
    );
    const firstResult = parseAndValidate(first, request);
    if (firstResult.ok) {
      return applyClampPolicy(firstResult.result, request);
    }
    const repaired = await requestCompletion(options, repairMessages(first, firstResult.errors), signal);
    const repairedResult = parseAndValidate(repaired, request);
    if (repairedResult.ok) {
      return applyClampPolicy(repairedResult.result, request);
    }
    return fallback(request, "LLM_FALLBACK");
  } catch (error) {
    if (error instanceof AudioLensError && error.code === "LLM_ABORTED") {
      throw error;
    }
    if (signal?.aborted) {
      throw new AudioLensError("LLM_ABORTED", "翻译已中止");
    }
    return fallback(request, "LLM_UNAVAILABLE");
  }
}

/**
 * 创建翻译适配器。
 *
 * @param options 配置
 * @returns 适配器
 */
export function createTranslationAdapter(options: AdapterOptions = {}): TranslationAdapter {
  return {
    translate: async (request: TranslationRequest, signal?: AbortSignal): Promise<TranslationResult> => {
      if (resolveMode(options) === "deterministic") {
        return templateTranslate(request);
      }
      return translateWithLlm(request, options, signal);
    },
  };
}

/** 单次会话最大请求次数（供契约测试断言）。 */
export const MAX_LLM_REQUESTS = MAX_REQUESTS;
