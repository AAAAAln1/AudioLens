/**
 * Agent 用例公共类型：宿主依赖、返回值、工具卡与审批请求。
 *
 * 仅类型与常量，不包含运行时逻辑，便于 useAgent 与其子模块共享。
 */
import type { ComputedRef, Ref } from "vue";
import type { DiagnosisReport } from "../core/diagnose/types";
import type { MeasurementResult } from "../core/measure/types";
import type { ParamState } from "../core/params/types";
import type { ProcessChain } from "../core/process/chain-profile";
import type { ProcessResult } from "../core/process/types";
import type {
  AgentEvaluation,
  AgentExecutionMode,
  AgentGoalSpec,
  AgentSession,
  AgentToolMeta,
  AgentTransaction,
} from "../core/agent/types";
import type { AgentGatewayConfig } from "../core/llm/gateway";
import type { LlmTelemetryEntry } from "../core/llm/telemetry";
import type { AgentApprovalRequest } from "./agent-approval";

/** Agent 在线状态。 */
export type AgentLlmMode = "offline" | "configured" | "online" | "degraded";

/** 工具卡。 */
export interface AgentToolCard extends Partial<AgentToolMeta> {
  /** 卡片 ID。 */
  readonly id: string;
  /** 工具名。 */
  readonly tool: string;
  /** 状态。 */
  readonly status: "ok" | "failed" | "pending";
  /** 参数摘要。 */
  readonly argsSummary: string;
  /** 结果摘要。 */
  readonly resultSummary: string;
  /** 错误码。 */
  readonly errorCode: string | null;
}

/** 等待确认的参数调整。 */
export interface AgentPendingRequest {
  readonly dialogue?: { owner: string; user: string; reply: string };
  /** 目标。 */
  readonly goal: AgentGoalSpec;
  /** 参数补丁。 */
  readonly patch: Record<string, unknown>;
}

/** Agent 宿主依赖。 */
export interface AgentDeps {
  getScope?(): string;
  getModelScope?(): string;
  getParamScope?(): string;
  /** 当前参数。 */
  getParams(): ParamState;
  /** 应用参数并处理。 */
  applyParams(params: ParamState, signal?: AbortSignal): Promise<ProcessResult>;
  /** 恢复参数。 */
  restoreParams(params: ParamState): void;
  /** 当前处理结果指纹。 */
  getResultFingerprint(): string | null;
  /** 处理链。 */
  chain: ProcessChain;
  /** 诊断报告（供 LLM 文本摘要与只读工具）。 */
  getDiagnosis?(): DiagnosisReport | null;
  /** 测量结果（供 LLM 文本摘要与只读工具）。 */
  getMeasurement?(): MeasurementResult | null;
  /** 文件名（仅名称）。 */
  getFileName?(): string | null;
  /** 当前选区。 */
  getSelection?(): { readonly startSample: number; readonly endSample: number } | null;
  /** 使当前处理结果失效（撤销后调用）。 */
  invalidateResult?(reason: string): void;
  /** Gateway 配置；缺省或未启用时走离线模板。 */
  gateway?: AgentGatewayConfig;
  /** fetch 注入（测试）。 */
  fetchImpl?: typeof fetch;
  /** 遥测回调（只含元数据）。 */
  onTelemetry?: (entry: LlmTelemetryEntry) => void;
  /** 破坏性操作宿主实现：导出音频。 */
  exportAudio?: () => Promise<void> | void;
  /** 令牌生成注入（测试）。 */
  randomToken?: () => string;
  /** 事务 ID 生成注入（测试）。 */
  nextId?: () => string;
  /** 当前时间。 */
  now?: () => string;
}

export interface AgentProgress {
  readonly stage: string;
  readonly label: string;
  readonly attempt: number;
  readonly startedAt: number;
}

/** useAgent 返回值。 */
export interface UseAgentReturn {
  readonly progress: Ref<AgentProgress | null>;
  /** 会话。 */
  readonly session: Ref<AgentSession>;
  /** 是否执行中。 */
  readonly busy: Ref<boolean>;
  /** 最近一次错误。 */
  readonly error: Ref<string | null>;
  /** 最近一次目标。 */
  readonly goal: Ref<AgentGoalSpec | null>;
  /** 最近一次评估。 */
  readonly lastEvaluation: Ref<AgentEvaluation | null>;
  /** 等待确认的参数调整（confirm 模式）。 */
  readonly pending: Ref<AgentPendingRequest | null>;
  /** 事务列表。 */
  readonly transactions: ComputedRef<readonly AgentTransaction[]>;
  /** 执行权限模式。 */
  readonly executionMode: ComputedRef<AgentExecutionMode>;
  /** LLM 在线状态。 */
  readonly mode: Ref<AgentLlmMode>;
  /** 工具卡（有界）。 */
  readonly toolCards: Ref<readonly AgentToolCard[]>;
  /** 破坏性操作审批请求。 */
  readonly approvals: Ref<readonly AgentApprovalRequest[]>;
  /** readOnly 为 true 时仅进行无音频咨询，不执行操作。 */
  submit(text: string, readOnly?: boolean): Promise<void>;
  /** 确认执行（confirm 模式）。 */
  approve(): Promise<void>;
  /** 拒绝执行（confirm 模式）。 */
  reject(): void;
  /** 确认破坏性操作。 */
  approveDestructive(token: string): Promise<void>;
  /** 拒绝破坏性操作。 */
  rejectDestructive(token: string): void;
  /** 撤销最近一次直接执行。 */
  undo(transactionId: string): void;
  /** 停止当前执行。 */
  stop(): void;
  /** 切换执行权限模式。 */
  setExecutionMode(mode: AgentExecutionMode): void;
  /** 清空会话消息。 */
  clear(): void;
}

/** 工具卡上限。 */
export const TOOL_CARD_LIMIT = 12;
