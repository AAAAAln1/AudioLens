﻿﻿/**
 * 同源 LLM Gateway 客户端（OpenAI-compatible Chat Completions）。
 *
 * 约束：
 * - 浏览器不保存任何密钥；认证由同源 Gateway 或部署环境注入。
 * - 仅访问 /api/agent，单次超时覆盖响应正文，临时故障按指数退避。
 */
import { AudioLensError } from "../errors";
import { readLimitedJson } from "../agent/sse";
import { AGENT_CONFIG_LIMITS, AGENT_DEFAULTS } from "./limits";
import { isCustomModel, supportsEffort, type ReasoningEffort } from "./models";
import { estimateTokens, type LlmTelemetryEntry } from "./telemetry";

/** Gateway 运行时配置（来自 config/agent.json，不含密钥）。 */
export interface AgentGatewayConfig {
  /** 配置版本。 */
  readonly schemaVersion: number;
  /** 是否启用 LLM；false 时走离线模板。 */
  readonly enabled: boolean;
  /** 同源端点路径，如 /api/agent。 */
  readonly endpoint: string;
  /** 已登记的模型标识，离线为空。 */
  readonly model: string;
  readonly reasoningEffort?: ReasoningEffort;
  /** 单次请求超时毫秒。 */
  readonly timeoutMs: number;
  /** 临时错误重试次数。 */
  readonly maxRetries: number;
  /** 最大对话轮次，零表示不限制。 */
  readonly maxTurns: number;
  /** 每份计划的工具调用预算。 */
  readonly maxToolCalls: number;
  /** 通用调音迭代预算。 */
  readonly maxIterations: number;
}

/** 网关消息。 */
export interface GatewayMessage {
  /** 角色。 */
  readonly role: "system" | "user" | "assistant";
  /** 文本内容（禁止包含音频与路径）。 */
  readonly content: string;
}

/** 单次调用选项。 */
export interface GatewayCallOptions {
  /** 从 1 开始，首次请求也会通知。 */
  readonly onAttempt?: (attempt: number) => void;
  /** 即将退避时通知本次失败的序号和等待时长。 */
  readonly onRetry?: (attempt: number, delayMs: number) => void;
  /** 外部中止信号。 */
  readonly signal?: AbortSignal;
  /** 流式安全正文增量（仅 reply 字符串可确定前缀，已脱敏）。 */
  readonly onDelta?: (text: string) => void;
  readonly onPhase?: (stage: "reasoning" | "full" | "request") => void;
  /** fetch 注入（测试）。 */
  readonly fetchImpl?: typeof fetch;
  /** 请求 ID；未提供时自动生成。 */
  readonly requestId?: string;
  /** 现在时间毫秒（测试）。 */
  readonly now?: () => number;
  /** 重试等待毫秒（测试可设为 0）。 */
  readonly retryDelayMs?: number;
  /** 等待函数（测试注入）。 */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** 调用结果。 */
export interface GatewayCompletion {
  /** 响应文本。 */
  readonly content: string;
  /** 请求 ID。 */
  readonly requestId: string;
  /** 端到端延迟毫秒。 */
  readonly latencyMs: number;
  /** 实际尝试次数。 */
  readonly attempts: number;
  /** 估算 token 数。 */
  readonly tokensEstimate: number;
}

export { AGENT_CONFIG_LIMITS, AGENT_DEFAULTS };

const AGENT_ENDPOINT = "/api/agent";

/** 允许的配置键（白名单，保证 Key 等字段无法混入）。 */
const CONFIG_KEYS = [
  "schemaVersion",
  "enabled",
  "endpoint",
  "model",
  "reasoningEffort",
  "timeoutMs",
  "maxRetries",
  "maxTurns",
  "maxToolCalls",
  "maxIterations",
] as const;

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
 * 仅允许固定的同源网关路径。
 *
 * @param endpoint 端点
 * @returns 是否合法
 */
export function isSameOriginEndpoint(endpoint: string): boolean {
  return endpoint === AGENT_ENDPOINT;
}

/**
 * 校验并规范化 Agent 配置；非法配置返回错误列表，由调用方降级离线模板。
 *
 * @param raw 原始 JSON
 * @returns 校验结果
 */
export function validateAgentConfig(
  raw: unknown,
):
  | { readonly ok: true; readonly config: AgentGatewayConfig }
  | { readonly ok: false; readonly errors: readonly string[] } {
  if (!isRecord(raw)) {
    return { ok: false, errors: ["配置必须为 JSON 对象"] };
  }
  const errors: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
      errors.push(`不允许的配置键：${key}`);
    }
  }
  if (raw["schemaVersion"] !== 1) {
    errors.push("schemaVersion 必须为 1");
  }
  if (typeof raw["enabled"] !== "boolean") {
    errors.push("enabled 必须为布尔值");
  }
  const endpoint = raw["endpoint"];
  if (typeof endpoint !== "string" || !isSameOriginEndpoint(endpoint)) {
    errors.push(`endpoint 必须为 ${AGENT_ENDPOINT}`);
  }
  const model = raw["model"];
  const effort = raw["reasoningEffort"];
  if (typeof model === "string" && effort !== undefined && !supportsEffort(model, effort)) {
    errors.push("该模型不支持所选思考强度");
  }
  if (raw["enabled"] ? !isCustomModel(model) : model !== "") {
    errors.push("model 必须为 custom:<UUID>，仅离线时允许空字符串");
  }
  const numeric = (
    key: "timeoutMs" | "maxRetries" | "maxTurns" | "maxToolCalls" | "maxIterations",
    limits: { readonly min: number; readonly max: number },
  ): number | null => {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < limits.min || value > limits.max) {
      errors.push(`${key} 必须为 ${limits.min}–${limits.max} 的整数`);
      return null;
    }
    return value;
  };
  const timeoutMs = numeric("timeoutMs", AGENT_CONFIG_LIMITS.timeoutMs);
  const maxRetries = numeric("maxRetries", AGENT_CONFIG_LIMITS.maxRetries);
  const maxTurns = numeric("maxTurns", AGENT_CONFIG_LIMITS.maxTurns);
  const maxToolCalls = numeric("maxToolCalls", AGENT_CONFIG_LIMITS.maxToolCalls);
  const maxIterations = numeric("maxIterations", AGENT_CONFIG_LIMITS.maxIterations);
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    config: {
      schemaVersion: 1,
      enabled: raw["enabled"] === true,
      endpoint: AGENT_ENDPOINT,
      model: typeof model === "string" ? model : "",
      ...(effort !== undefined ? { reasoningEffort: effort as ReasoningEffort } : {}),
      timeoutMs: timeoutMs ?? AGENT_DEFAULTS.timeoutMs,
      maxRetries: maxRetries ?? AGENT_DEFAULTS.maxRetries,
      maxTurns: maxTurns ?? AGENT_DEFAULTS.maxTurns,
      maxToolCalls: maxToolCalls ?? AGENT_DEFAULTS.maxToolCalls,
      maxIterations: maxIterations ?? AGENT_DEFAULTS.maxIterations,
    },
  };
}

/**
 * 构造离线降级配置。
 *
 * @returns 禁用 LLM 的配置
 */
export function createOfflineAgentConfig(): AgentGatewayConfig {
  return {
    schemaVersion: 1,
    enabled: false,
    endpoint: AGENT_ENDPOINT,
    model: "",
    ...AGENT_DEFAULTS,
  };
}

/**
 * 生成请求 ID。
 *
 * @returns 请求 ID
 */
export function createRequestId(): string {
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function aborted(requestId: string): AudioLensError {
  return new AudioLensError("LLM_ABORTED", "LLM 请求已中止", { requestId });
}

// 注入的传输、正文读取或等待函数可能不响应 signal，调用方仍需立即退出。
async function interruptible<T>(signal: AbortSignal, requestId: string, run: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw aborted(requestId);
  let cancel: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      cancel = () => reject(aborted(requestId));
      signal.addEventListener("abort", cancel, { once: true });
      run().then(resolve, reject);
    });
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
  }
}

async function backoff(options: GatewayCallOptions, requestId: string, delayMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = () =>
    options.sleep?.(delayMs) ??
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, delayMs);
    });
  try {
    await (options.signal ? interruptible(options.signal, requestId, wait) : wait());
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 提取 choices[0].message.content。
 *
 * @param data 响应 JSON
 * @returns 内容或 null
 */
export function extractContent(data: unknown): string | null {
  if (!isRecord(data) || data.error || !Array.isArray(data.choices)) return null;
  const matches = data.choices.filter(
    (item) =>
      isRecord(item) &&
      (item.index === 0 || (item.index === undefined && data.choices instanceof Array && data.choices.length === 1)),
  );
  const choice = matches[0];
  if (
    matches.length !== 1 ||
    !isRecord(choice) ||
    (choice.finish_reason !== undefined && choice.finish_reason !== "stop")
  )
    return null;
  const message = choice.message;
  if (
    !isRecord(message) ||
    message.refusal ||
    message.tool_calls ||
    message.function_call ||
    (message.role !== undefined && message.role !== "assistant")
  )
    return null;
  const content = message.content;
  return typeof content === "string" && content.trim().length > 0 && content.length <= 20000 ? content : null;
}

/**
 * 发起一次 Chat Completion（含重试与超时）。
 *
 * @param config 配置
 * @param messages 消息
 * @param options 选项
 * @returns 结果
 * @throws AudioLensError LLM_UNAVAILABLE / LLM_ABORTED / LLM_RESPONSE_INVALID
 */
export async function requestAgentCompletion(
  config: AgentGatewayConfig,
  messages: readonly GatewayMessage[],
  options: GatewayCallOptions = {},
): Promise<GatewayCompletion> {
  const requestId = options.requestId ?? createRequestId();
  if (options.signal?.aborted) throw aborted(requestId);
  if (!config.enabled || !isSameOriginEndpoint(config.endpoint) || !isCustomModel(config.model)) {
    throw new AudioLensError("LLM_UNAVAILABLE", "LLM 未配置或端点、模型无效", { requestId });
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const retryDelayMs = options.retryDelayMs ?? 250;
  const startedAt = now();
  const inputTokens = messages.reduce((sum, message) => sum + estimateTokens(message.content), 0);
  const body = JSON.stringify({
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    timeoutMs: config.timeoutMs,
    messages,
    temperature: 0,
    response_format: { type: "json_object" },
    max_tokens: 2048,
  });
  const retries = Number.isInteger(config.maxRetries)
    ? Math.min(config.maxRetries, AGENT_CONFIG_LIMITS.maxRetries.max)
    : 0;
  for (let attempts = 1; ; attempts += 1) {
    if (options.signal?.aborted) throw aborted(requestId);
    options.onAttempt?.(attempts);
    if (options.signal?.aborted) throw aborted(requestId);
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    options.signal?.addEventListener("abort", forwardAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    let status: number | undefined;
    try {
      const response = await interruptible(controller.signal, requestId, () =>
        fetchImpl(AGENT_ENDPOINT, {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body,
          signal: controller.signal,
        }),
      );
      status = response.status;
      if (!response.ok) {
        if (status === 422) {
          const issue: unknown = await interruptible(controller.signal, requestId, () =>
            response.json().catch(() => null),
          );
          if (isRecord(issue) && issue.code === "TRUNCATED") {
            throw new AudioLensError("LLM_RESPONSE_INVALID", "模型回复被截断", { requestId, status });
          }
        } else void response.body?.cancel().catch(() => undefined);
        throw new AudioLensError("LLM_UNAVAILABLE", `LLM 请求失败：HTTP ${status}`, { requestId, status });
      }
      const data: unknown = await interruptible(controller.signal, requestId, () =>
        response.body ? readLimitedJson(response, 128 * 1024, controller.signal) : response.json(),
      );
      if (controller.signal.aborted) throw aborted(requestId);
      const content = extractContent(data);
      if (content === null) {
        throw new AudioLensError("LLM_RESPONSE_INVALID", "LLM 响应截断或缺少 message.content", { requestId, status });
      }
      return {
        content,
        requestId,
        latencyMs: Math.max(0, now() - startedAt),
        attempts,
        tokensEstimate: inputTokens + estimateTokens(content),
      };
    } catch (error) {
      if (options.signal?.aborted) throw aborted(requestId);
      const timedOut = controller.signal.aborted;
      const networkError = status === undefined || (status >= 200 && status < 300 && error instanceof TypeError);
      const transient = timedOut || networkError || status === 408 || status === 429 || (status ?? 0) >= 500;
      if (!transient || attempts > retries) {
        const details = { requestId, status };
        if (timedOut) {
          throw new AudioLensError("LLM_UNAVAILABLE", `LLM 请求超时（${config.timeoutMs}ms）`, details);
        }
        if (error instanceof AudioLensError) throw error;
        if (networkError) throw new AudioLensError("LLM_UNAVAILABLE", "LLM 网络请求失败", details);
        throw new AudioLensError("LLM_RESPONSE_INVALID", "LLM 响应不是 JSON", details);
      }
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", forwardAbort);
    }
    const delayMs = Math.min(8000, retryDelayMs * 2 ** (attempts - 1));
    options.onRetry?.(attempts, delayMs);
    await backoff(options, requestId, delayMs);
  }
}

export { requestAgentStream, type GatewayStreamCompletion } from "./stream-client";

/**
 * 构造遥测记录。
 *
 * @param requestId 请求 ID
 * @param ok 是否成功
 * @param attempts 尝试次数
 * @param latencyMs 延迟
 * @param tokensEstimate token 估算
 * @param errorCode 错误码
 * @param timestamp ISO 时间
 * @returns 记录
 */
export function createTelemetryEntry(
  requestId: string,
  ok: boolean,
  attempts: number,
  latencyMs: number,
  tokensEstimate: number,
  errorCode: string | null,
  timestamp = new Date().toISOString(),
): LlmTelemetryEntry {
  return { requestId, timestamp, ok, attempts, latencyMs, tokensEstimate, errorCode };
}
