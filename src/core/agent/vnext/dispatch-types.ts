/**
 * 调度公共类型：模型端口、工具端口、预算与运行结果。
 */
import type { GatewayMessage } from "../../llm/gateway";
import type { AgentProtocolResponse } from "../protocol";
import type { ToolScope } from "./catalog";
import type { EventHub, RunEvent, RunState, RunTerminal } from "./events";
import type { ContextPort } from "./messages";
import type { DispatchCounters, ToolCallResult } from "./types";
/** 模型阶段事件名。 */
export type ModelPhase = "request" | "retry" | "repair" | "compact" | "fallback" | "proposing" | "reasoning" | "full";

/** 单次发送选项。 */
export interface ModelAttemptOptions {
  readonly decisionId: number;
  readonly attemptId: number;
  readonly requestId: string;
  readonly signal: AbortSignal;
  /** 是否使用流式；false 为整包路径。 */
  readonly stream: boolean;
  readonly onDelta: (text: string) => void;
  readonly onPhase: (phase: ModelPhase) => void;
}

/** 单次发送结果。 */
export type ModelAttemptResult =
  | { readonly kind: "ok"; readonly content: string; readonly requestId?: string }
  | {
      readonly kind: "error";
      readonly code: string;
      readonly status?: number;
      readonly retryable?: boolean;
      readonly refusedStream?: boolean;
      readonly visibleBody?: boolean;
    }
  | { readonly kind: "aborted" };

/** 模型传输端口（单次发送；重试、修复、精简与降级由调度器记账）。 */
export interface ModelTransport {
  readonly configured: boolean;
  send(messages: readonly GatewayMessage[], options: ModelAttemptOptions): Promise<ModelAttemptResult>;
}

/** 工具调用上下文。 */
export interface ToolCallContext {
  readonly stepId?: string;
  readonly callId: string;
  readonly decisionId: number;
  readonly runId: number;
  readonly signal: AbortSignal;
  readonly onProgress?: (info: Readonly<Record<string, unknown>>) => void;
}

/** 工具执行端结果（内部，可携带 DSP 次数等宿主统计）。 */
export type ToolInvokeOutcome =
  | {
      readonly ok: true;
      readonly scopeRef?: string;
      readonly data: unknown;
      readonly dsp?: number;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly field?: string;
      readonly allowed?: unknown;
      readonly retryable?: boolean;
    };

/** 工具端口：真正执行宿主工具并维护引用与候选。 */
export interface ToolPort {
  invoke(name: string, args: Readonly<Record<string, unknown>>, ctx: ToolCallContext): Promise<ToolInvokeOutcome>;
  version?(): string;
}

/** 预算配置。 */
export interface DispatchBudget {
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly maxTurns: number;
  readonly maxToolCalls: number;
  readonly maxIterations: number;
}

/** 离线/本地回合。 */
export interface LocalTurn {
  readonly reply: string;
  readonly steps?: readonly { readonly tool: string; readonly args: Readonly<Record<string, unknown>> }[];
}

/** 调度器依赖。 */
export interface DispatchDeps {
  readonly scope: ToolScope;
  readonly tools: ToolPort;
  readonly transport?: ModelTransport;
  readonly context: ContextPort;
  readonly submitQueued?: (text: string) => Promise<void>;
  readonly replanLocal?: () => LocalTurn;
  readonly isReadOnly?: () => boolean;
  readonly budget?: Partial<DispatchBudget>;
  readonly sessionId?: string;
  readonly now?: () => number;
  readonly nextRequestId?: () => string;
  readonly onEvent?: (event: RunEvent) => void;
  readonly retryDelayMs?: number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** 提交选项。 */
export interface SubmitOptions {
  readonly readOnly?: boolean;
  readonly hasAudio?: boolean;
  readonly local?: LocalTurn;
  readonly queued?: boolean;
}

/** 单次运行结果。 */
export interface RunOutcome {
  readonly runId: number;
  readonly messageId: string;
  readonly terminal: RunTerminal;
  readonly reason: string | null;
  readonly errorCode: string | null;
  readonly response: AgentProtocolResponse | null;
  readonly toolResults: readonly ToolCallResult[];
  readonly counters: DispatchCounters;
  readonly note?: string;
}

/** 调度会话。 */
export interface DispatchSession {
  readonly sessionId: string;
  readonly hub: EventHub;
  readonly counters: DispatchCounters;
  readonly state: RunState;
  readonly queue: readonly string[];
  readonly awaiting: boolean;
  readonly events: readonly RunEvent[];
  subscribe(listener: (event: RunEvent) => void): () => void;
  submit(text: string, options?: SubmitOptions): Promise<RunOutcome>;
  steer(text: string): boolean;
  followUp(text: string): boolean;
  removeQueued(index: number): boolean;
  abort(reason?: string): void;
  invalidate(reason?: string): void;
  setAwaiting(value: boolean): void;
  touchFacts(): void;
  waitForIdle(): Promise<void>;
}

import { AGENT_DEFAULTS } from "../../llm/limits";

export function createDispatchBudget(config?: Partial<DispatchBudget>): DispatchBudget {
  return {
    timeoutMs: config?.timeoutMs ?? AGENT_DEFAULTS.timeoutMs,
    maxRetries: config?.maxRetries ?? AGENT_DEFAULTS.maxRetries,
    maxTurns: config?.maxTurns ?? AGENT_DEFAULTS.maxTurns,
    maxToolCalls: config?.maxToolCalls ?? AGENT_DEFAULTS.maxToolCalls,
    maxIterations: config?.maxIterations ?? AGENT_DEFAULTS.maxIterations,
  };
}

export function createActiveRun(id: number, messageId: string): ActiveRun {
  let settleDone: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    settleDone = resolve;
  });
  return {
    id,
    messageId,
    generation: 1,
    controller: new AbortController(),
    attemptAbort: null,
    toolControllers: new Set(),
    done,
    settleDone,
    pendingAdditions: [],
    restartRequested: false,
    toolPhase: false,
    aborted: false,
    expired: false,
    abortReason: null,
  };
}

export interface ActiveRun {
  readonly id: number;
  readonly messageId: string;
  generation: number;
  readonly controller: AbortController;
  attemptAbort: AbortController | null;
  readonly toolControllers: Set<AbortController>;
  readonly done: Promise<void>;
  settleDone: () => void;
  pendingAdditions: string[];
  restartRequested: boolean;
  toolPhase: boolean;
  aborted: boolean;
  expired: boolean;
  abortReason: string | null;
}
