/**
 * Agent 类型（Phase 14）：状态机、意图、计划、工具、评审、会话。
 */
import type { MeasurementResult } from "../measure/types";
import type { ParamState } from "../params/types";
import type { AudioSkillId } from "./skills/types";

/** 对话阶段（13 个）。 */
export type AgentStage =
  | "idle"
  | "understanding"
  | "planning"
  | "proposing"
  | "executing"
  | "measuring"
  | "evaluating"
  | "iterating"
  | "awaiting_approval"
  | "applying_destructive"
  | "verifying_destructive"
  | "done"
  | "error";

/** 目标。 */
export type AgentGoal = "repair" | "master" | "diagnose" | "compare" | "explain" | "export" | "video";

/** 目标音色。 */
export type AgentTarget = "clarity" | "warmth" | "loudness" | "naturalness" | "punch" | "width";

/** 作用范围。 */
export type AgentScope = "full" | "section" | "range";

/** 意图。 */
export interface AgentIntent {
  /** 目标。 */
  readonly goal: AgentGoal;
  /** 音色目标。 */
  readonly target: AgentTarget;
  /** 约束列表。 */
  readonly constraints: readonly string[];
  /** 作用范围。 */
  readonly scope: AgentScope;
  /** 段 ID。 */
  readonly sectionId: string | null;
  /** 范围起点。 */
  readonly rangeStartSample: number | null;
  /** 范围终点。 */
  readonly rangeEndSample: number | null;
  /** 参考曲 ID。 */
  readonly referenceId: string | null;
  /** 用户原文。 */
  readonly userText: string;
}

/** 意图解析结果。 */
export interface IntentParseResult {
  /** 意图；追问中可为 null。 */
  readonly intent: AgentIntent | null;
  /** 是否需要追问。 */
  readonly needsClarification: boolean;
  /** 追问问题。 */
  readonly question: string | null;
  /** 备注（如 INTENT_DEFAULTED）。 */
  readonly notes: readonly string[];
}

/** 计划步骤。 */
export interface AgentPlanStep {
  /** 步骤 ID。 */
  readonly stepId: string;
  /** 工具名。 */
  readonly tool: string;
  /** 参数。 */
  readonly args: Readonly<Record<string, unknown>>;
  /** 理由。 */
  readonly reason: string;
  /** 是否需要人工确认。 */
  readonly requiresApproval: boolean;
}

/** 计划。 */
export interface AgentPlan {
  /** 目标。 */
  readonly goal: AgentGoal;
  /** 步骤。 */
  readonly steps: readonly AgentPlanStep[];
  /** 最大轮次。 */
  readonly maxTurns: number;
  /** 最大工具调用数。 */
  readonly maxToolCalls: number;
  /** 版本号。 */
  readonly version: number;
}

/** 消息。 */
export interface AgentMessage {
  /** 角色。 */
  readonly role: "user" | "agent" | "system";
  /** 文本。 */
  readonly text: string;
  /** 轮次。 */
  readonly turnIndex: number;
}

/** 协议步骤的执行信息。 */
export interface AgentToolMeta {
  readonly stepId: string;
  readonly durationMs: number;
}

/** 非协议调用可省略步骤信息。 */
export interface AgentToolTrace extends Partial<AgentToolMeta> {
  /** 工具名。 */
  readonly tool: string;
  /** 输入摘要。 */
  readonly argsSummary: string;
  /** 输出摘要。 */
  readonly resultSummary: string;
  /** 是否成功。 */
  readonly ok: boolean;
  /** 错误码。 */
  readonly errorCode: string | null;
}

/** 评审问题。 */
export interface EvaluationIssue {
  /** 失败码。 */
  readonly code: string;
  /** 指标名。 */
  readonly metric: string;
  /** 实测值。 */
  readonly value: number;
  /** 阈值。 */
  readonly threshold: number;
  /** 说明。 */
  readonly message: string;
}

/** 参数调整。 */
export interface ParamAdjustment {
  /** 参数键。 */
  readonly paramKey: string;
  /** 原值。 */
  readonly from: unknown;
  /** 新值。 */
  readonly to: unknown;
  /** 理由。 */
  readonly reason: string;
}

/** 评审报告。 */
export interface EvaluationReport {
  /** 是否通过。 */
  readonly pass: boolean;
  /** 分数 0–1。 */
  readonly score: number;
  /** 问题列表。 */
  readonly issues: readonly EvaluationIssue[];
  /** 建议调整。 */
  readonly adjustments: readonly ParamAdjustment[];
  /** 置信度 0–1。 */
  readonly confidence: number;
}

/** 确认记录。 */
export interface ApprovalRecord {
  /** 一次性令牌。 */
  readonly token: string;
  /** 工具名。 */
  readonly tool: string;
  /** 是否确认。 */
  readonly approved: boolean;
}

/** 状态转移记录。 */
export interface TransitionRecord {
  /** 起点。 */
  readonly from: AgentStage;
  /** 终点。 */
  readonly to: AgentStage;
  /** 理由。 */
  readonly reason: string;
  /** 轮次。 */
  readonly turnIndex: number;
}

/** 预览记录。 */
export interface PreviewRecord {
  /** 预览 ID。 */
  readonly artifactId: string;
  /** 参数哈希。 */
  readonly paramsHash: string;
  /** 指标摘要。 */
  readonly metricsSummary: string;
}

/** 诊断摘要。 */
export interface DiagnosisDigest {
  /** 汇总码。 */
  readonly summaryCode: string;
  /** 诊断码列表。 */
  readonly codes: readonly string[];
}

/** 会话。 */
export interface AgentSession {
  /** 会话 ID。 */
  readonly sessionId: string;
  /** 阶段。 */
  readonly stage: AgentStage;
  /** 意图。 */
  readonly intent: AgentIntent | null;
  /** 计划。 */
  readonly plan: AgentPlan | null;
  /** 消息。 */
  readonly messages: readonly AgentMessage[];
  /** 工具轨迹。 */
  readonly toolTrace: readonly AgentToolTrace[];
  /** 诊断摘要。 */
  readonly diagnosisDigest: DiagnosisDigest | null;
  /** 参数状态。 */
  readonly params: ParamState;
  /** 预览记录。 */
  readonly previews: readonly PreviewRecord[];
  /** 评审记录（客观评审器输出）。 */
  readonly evaluations: readonly EvaluationReport[];
  /** 可度量目标。 */
  readonly goals: readonly AgentGoalSpec[];
  /** 目标评估记录。 */
  readonly agentEvaluations: readonly AgentEvaluation[];
  /** 直接执行事务。 */
  readonly transactions: readonly AgentTransaction[];
  /** 审计日志。 */
  readonly auditLog: readonly AgentAuditEntry[];
  /** 执行权限模式。 */
  readonly executionMode: AgentExecutionMode;
  /** 确认记录。 */
  readonly approvals: readonly ApprovalRecord[];
  /** 转移记录。 */
  readonly transitionLog: readonly TransitionRecord[];
  /** 版本信息。 */
  readonly versions: {
    readonly model: string;
    readonly prompt: string;
    readonly schema: number;
  };
}

/** 工具定义。 */
export interface AgentToolDefinition {
  /** 工具名。 */
  readonly name: string;
  /** 说明。 */
  readonly description: string;
  /** 是否修改音频。 */
  readonly modifiesAudio: boolean;
  /** 是否需要确认。 */
  readonly requiresApproval: boolean;
}

/** 工具执行上下文。 */
export interface AgentToolContext {
  /** 测量结果（只读摘要来源）。 */
  readonly measurement?: MeasurementResult;
  /** 诊断摘要。 */
  readonly diagnosisDigest?: DiagnosisDigest;
  /** 预览指标。 */
  readonly previewMetrics?: MeasurementResult;
  /** 工具实现。 */
  readonly implementations: Readonly<Record<string, (args: Readonly<Record<string, unknown>>) => unknown>>;
}

/** 执行权限模式。 */
export type AgentExecutionMode = "auto" | "confirm";

/** 可度量目标类型。 */
export type AgentGoalType = "loudness" | "clarity" | "noise" | "deess" | "warmth" | "broadcast" | "custom";

/** 目标约束。 */
export type AgentConstraint = "no_clipping" | "no_nan" | "no_output_over_1" | "no_regression" | "param_range";

/** 可度量目标。 */
export interface AgentGoalSpec {
  /** 宿主随目标传递的后置只读步骤，确认后仍属于同一次执行。 */
  readonly resultSteps?: readonly AgentPlanStep[];
  /** 仅由宿主技能规划器设置，模型协议不接受此字段。 */
  readonly skillId?: AudioSkillId;
  /** 目标类型。 */
  readonly type: AgentGoalType;
  /** 目标值，如 lufs / truePeakDbtp / mudDbDelta / snrDbDelta。 */
  readonly target: Readonly<Record<string, number>>;
  /** 容差。 */
  readonly tolerance: Readonly<Record<string, number>>;
  /** 约束。 */
  readonly constraints: readonly AgentConstraint[];
  /** 优先级。 */
  readonly priority: "primary" | "secondary";
  /** 用户原话。 */
  readonly userText: string;
  /** 是否可客观度量。 */
  readonly measurable: boolean;
}

/** 单指标对比。 */
export interface AgentMetricDelta {
  /** 指标名。 */
  readonly metric: string;
  /** 处理前。 */
  readonly before: number;
  /** 处理后。 */
  readonly after: number;
  /** 变化量。 */
  readonly delta: number;
  /** 目标值；无目标时为 null。 */
  readonly target: number | null;
  /** 容差；无目标时为 null。 */
  readonly tolerance: number | null;
  /** 保留正式复测的警告，不将非失败等同于无异常。 */
  readonly warning?: boolean;
  /** 是否通过。 */
  readonly passed: boolean;
}

/** 安全约束检查。 */
export interface AgentGuardrail {
  /** 约束名。 */
  readonly name: string;
  /** 是否通过。 */
  readonly passed: boolean;
  /** 说明。 */
  readonly detail: string;
}

/** 目标评估（文档 16.9）。 */
export interface AgentEvaluation {
  /** 事务 ID。 */
  readonly transactionId: string;
  /** 目标。 */
  readonly goal: AgentGoalSpec;
  /** 处理前关键指标。 */
  readonly before: Readonly<Record<string, number>>;
  /** 处理后关键指标。 */
  readonly after: Readonly<Record<string, number>>;
  /** 变化量。 */
  readonly delta: Readonly<Record<string, number>>;
  /** 结论。 */
  readonly success: "met" | "partial" | "not_met";
  /** 置信度 0–1。 */
  readonly confidence: number;
  /** 逐条原因。 */
  readonly reasons: readonly string[];
  /** 指标对比。 */
  readonly metrics: readonly AgentMetricDelta[];
  /** 安全约束。 */
  readonly guardrails: readonly AgentGuardrail[];
  /** 迭代轮次（0 起）。 */
  readonly iteration: number;
  /** 评估时间 ISO。 */
  readonly evaluatedAt: string;
}

/** 参数变更。 */
export interface ParamChange {
  /** 参数键。 */
  readonly key: string;
  /** 原值。 */
  readonly from: unknown;
  /** 新值。 */
  readonly to: unknown;
}

/** 审计动作。 */
export type AgentAuditAction = "apply" | "evaluate" | "rollback" | "stop" | "confirm" | "reject" | "error" | "mode";

/** 审计记录。 */
export interface AgentAuditEntry {
  /** 记录 ID。 */
  readonly id: string;
  /** ISO 时间。 */
  readonly timestamp: string;
  /** 操作者。 */
  readonly actor: "agent" | "user" | "host";
  /** 动作。 */
  readonly action: AgentAuditAction;
  /** 说明。 */
  readonly detail: string;
  /** 关联事务。 */
  readonly transactionId: string | null;
}

/** 直接执行事务（文档 16.10）。 */
export interface AgentTransaction {
  /** 事务 ID。 */
  readonly transactionId: string;
  /** 来源。 */
  readonly source: "agent" | "user";
  /** 执行前参数。 */
  readonly beforeParams: ParamState;
  /** 执行后参数。 */
  readonly afterParams: ParamState;
  /** 执行前结果指纹。 */
  readonly beforeResultFingerprint: string | null;
  /** 执行后结果指纹。 */
  readonly afterResultFingerprint: string | null;
  /** 变更集。 */
  readonly changeSet: readonly ParamChange[];
  /** 开始时间。 */
  readonly startedAt: string;
  /** 应用时间。 */
  readonly appliedAt: string;
  /** 是否可撤销。 */
  readonly undoAvailable: boolean;
  /** 目标评估。 */
  readonly evaluation: AgentEvaluation | null;
  /** 事务审计记录。 */
  readonly auditEntries: readonly AgentAuditEntry[];
  /** 迭代轮次。 */
  readonly iteration: number;
}
