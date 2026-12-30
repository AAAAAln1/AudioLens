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
import type { StudioPreviewService } from "./studio-preview";
import type { StudioCommitPort, CommitExpectation, CommitOutcome, UndoCommittedOutcome } from "./studio-commit";
import type { MemoryCardView, MemoryDraft, PreferenceNotice, StudioRoundView } from "./agent-vnext/studio-views";
import type { PreferenceRecord } from "../core/agent/vnext/preference-records";
import type { RunState } from "../core/agent/vnext/events";
import type { InteractionPreferenceRecord } from "../core/agent/vnext/preference-records";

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
  getConversationScope?(): string;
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
  /** 重试等待（测试可设 0）。 */
  retryDelayMs?: number;
  /** vNext Studio 隔离试听服务。 */
  studioPreview?: StudioPreviewService | null;
  /** vNext 全曲提交端口。 */
  studioCommit?: StudioCommitPort | null;
  /** 当前身份快照（一次性提交令牌绑定）。 */
  getCommitExpectation?: () => CommitExpectation | null;
  /** 已发布结果是否可导出。 */
  canExport?: () => boolean;
  /** 当前用途（如 podcast / music）。 */
  getPurpose?: () => string | null;
  /** 本机隔离设备键（不透明字符串）。 */
  getDeviceKey?: () => string | null;
  /** 源身份（与试听服务一致；缺省由作用域组成）。 */
  getSourceVersion?: () => string;
  /** 本机存储（缺省使用 localStorage；测试可注入）。 */
  preferenceStorage?: Pick<Storage, "getItem" | "setItem"> & { removeItem?(key: string): void };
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
  /** 最近一次目标（旧协议兼容字段）。 */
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
  /** 当前运行状态（idle / running / waiting / settling）。 */
  readonly runState: Ref<RunState>;
  /** 稍后再做队列。 */
  readonly queue: Ref<readonly string[]>;
  /** 试听轮次（历史与当前）。 */
  readonly rounds: Ref<readonly StudioRoundView[]>;
  /** 当前可操作的轮次。 */
  readonly activeRound: ComputedRef<StudioRoundView | null>;
  /** 偏好保存确认卡。 */
  readonly memoryCard: Ref<MemoryCardView | null>;
  /** 最近一次保存的偏好（可撤销这次保存）。 */
  readonly lastSavedPreference: Ref<{ readonly recordId: string; readonly summary: string } | null>;
  /** 已保存的本机偏好。 */
  readonly savedPreferences: Ref<readonly PreferenceRecord[]>;
  /** 本轮参考的偏好与忽略原因。 */
  readonly preferenceNotice: Ref<PreferenceNotice | null>;
  /** 生效的显示偏好（全局 + 本次临时覆盖）。 */
  readonly displayPrefs: Ref<{
    readonly detail: "concise" | "standard" | "technical";
    readonly blindLabels: "on" | "off";
    readonly detailOverridden: boolean;
  }>;
  /** 本轮是否忽略已保存偏好。 */
  readonly preferencesDisabled: Ref<boolean>;
  /** 补充本轮（运行中）。 */
  steer(text: string): boolean;
  /** 排到下一轮（最多 3 条）。 */
  followUp(text: string): boolean;
  /** 移除排队项。 */
  removeQueued(index: number): void;
  /** 选择某版本（不投票、不提交）。 */
  chooseCandidate(candidateId: string): void;
  /** 撤回这次选择/投票。 */
  withdrawSelection(): void;
  /** 本地继续同轴下一轮（无模型调用，失败时回退到模型）。 */
  continueRound(mode?: "explore" | "lighter" | "stronger" | "half"): Promise<boolean>;
  /** 都不合适 / 听不出区别 / 还是原来好。 */
  rejectRound(reason: "none" | "inaudible" | "original_better"): Promise<void>;
  /** 记录实际可听时长（来自播放器，不因播放自动投票）。 */
  recordListening(id: string, seconds: number): void;
  /** 把当前卡片所选版本应用到全曲（唯一写入路径，需用户点击）。 */
  commitCandidate(candidateId: string): Promise<CommitOutcome>;
  /** 撤销已提交的全曲事务。 */
  undoCommitted(transactionId: string): UndoCommittedOutcome;
  /** 打开/更新/确认/取消偏好保存卡。 */
  previewMemory(text?: string): void;
  setMemoryDraft(patch: Partial<MemoryDraft>): void;
  confirmMemory(): Promise<MemoryConfirmResult>;
  cancelMemory(): void;
  undoLastSavedPreference(): Promise<void>;
  deletePreference(id: string, expectedRevision?: number): Promise<boolean>;
  clearPreferences(): Promise<boolean>;
  disablePreferencesForTask(): void;
  /** 允许本次把最小偏好摘要发给模型。 */
  allowPreferenceForModel(): void;
  /** 保存/切换交互偏好（全局显示/盲听）。 */
  setInteractionPreference(option: InteractionPreferenceRecord["option"], value: string): Promise<boolean>;
  /** 切换某轮“听实际音量”（关闭相对匹配，不参与成对学习）。 */
  setRoundActualLoudness(roundId: string, actual: boolean): void;
}

/** 偏好确认结果。 */
export interface MemoryConfirmResult {
  readonly ok: boolean;
  readonly message: string;
  readonly savedId?: string;
}

/** 工具卡上限。 */
export const TOOL_CARD_LIMIT = 12;
