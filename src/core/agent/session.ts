/**
 * 会话存储（Phase 14）：只保存文本、指标摘要与参数，禁止 PCM/音频/频谱原始数组。
 */
import type { ParamState } from "../params/types";
import { isAudioLensError } from "../errors";
import type {
  AgentAuditEntry,
  AgentEvaluation,
  AgentExecutionMode,
  AgentGoalSpec,
  AgentIntent,
  AgentMessage,
  AgentPlan,
  AgentSession,
  AgentStage,
  AgentToolTrace,
  AgentTransaction,
  ApprovalRecord,
  DiagnosisDigest,
  EvaluationReport,
  PreviewRecord,
  TransitionRecord,
} from "./types";

/**
 * 创建会话。
 *
 * @param params 初始参数
 * @param sessionId 会话 ID
 * @returns 会话
 */
export function createSession(params: ParamState, sessionId?: string): AgentSession {
  return {
    sessionId: sessionId ?? `session-${Date.now().toString(36)}`,
    stage: "idle",
    intent: null,
    plan: null,
    messages: [],
    toolTrace: [],
    diagnosisDigest: null,
    params,
    previews: [],
    evaluations: [],
    goals: [],
    agentEvaluations: [],
    transactions: [],
    auditLog: [],
    executionMode: "auto",
    approvals: [],
    transitionLog: [],
    versions: { model: "deterministic-rules-v1", prompt: "agent-prompt-v2", schema: 1 },
  };
}

/**
 * 追加消息。
 *
 * @param session 会话
 * @param message 消息
 * @returns 新会话
 */
export function appendMessage(session: AgentSession, message: AgentMessage): AgentSession {
  return { ...session, messages: [...session.messages, message] };
}

/**
 * 更新阶段与转移日志。
 *
 * @param session 会话
 * @param stage 新阶段
 * @param record 转移记录
 * @returns 新会话
 */
export function setStage(session: AgentSession, stage: AgentStage, record: TransitionRecord): AgentSession {
  return { ...session, stage, transitionLog: [...session.transitionLog, record] };
}

/**
 * 设置意图。
 *
 * @param session 会话
 * @param intent 意图
 * @returns 新会话
 */
export function setIntent(session: AgentSession, intent: AgentIntent): AgentSession {
  return { ...session, intent };
}

/**
 * 设置计划。
 *
 * @param session 会话
 * @param plan 计划
 * @returns 新会话
 */
export function setPlan(session: AgentSession, plan: AgentPlan): AgentSession {
  return { ...session, plan };
}

/**
 * 设置诊断摘要。
 *
 * @param session 会话
 * @param digest 摘要
 * @returns 新会话
 */
export function setDiagnosisDigest(session: AgentSession, digest: DiagnosisDigest): AgentSession {
  return { ...session, diagnosisDigest: digest };
}

/**
 * 追加工具轨迹。
 *
 * @param session 会话
 * @param trace 轨迹
 * @returns 新会话
 */
export function addToolTrace(session: AgentSession, trace: AgentToolTrace): AgentSession {
  return { ...session, toolTrace: [...session.toolTrace, trace] };
}

/**
 * 追加预览记录。
 *
 * @param session 会话
 * @param preview 预览
 * @returns 新会话
 */
export function addPreview(session: AgentSession, preview: PreviewRecord): AgentSession {
  return { ...session, previews: [...session.previews, preview] };
}

/**
 * 追加评审记录。
 *
 * @param session 会话
 * @param evaluation 评审
 * @returns 新会话
 */
export function addEvaluation(session: AgentSession, evaluation: EvaluationReport): AgentSession {
  return { ...session, evaluations: [...session.evaluations, evaluation] };
}

/**
 * 追加确认记录。
 *
 * @param session 会话
 * @param approval 确认
 * @returns 新会话
 */
export function addApproval(session: AgentSession, approval: ApprovalRecord): AgentSession {
  return { ...session, approvals: [...session.approvals, approval] };
}

/**
 * 递归检查禁止的音频数据。
 *
 * @param value 任意值
 * @param path 路径
 * @throws Error 包含音频数据
 */
function assertNoAudio(value: unknown, path: string): void {
  if (value === null || value === undefined) {
    return;
  }
  if (value instanceof Float32Array || value instanceof Float64Array || value instanceof ArrayBuffer) {
    throw new Error(`会话包含音频数据：${path}`);
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoAudio(entry, `${path}[${index}]`));
    return;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "samples" || key === "pcm" || key === "spectrumRaw") {
        throw new Error(`会话包含音频字段：${path}.${key}`);
      }
      assertNoAudio(entry, `${path}.${key}`);
    }
  }
}

/**
 * 导出会话 JSON。
 *
 * @param session 会话
 * @returns JSON 文本
 * @throws Error 包含音频数据
 */
export function exportSessionJson(session: AgentSession): string {
  assertNoAudio(session, "session");
  return JSON.stringify(session, null, 2);
}

/**
 * 恢复会话。
 *
 * @param json JSON 文本
 * @returns 会话
 * @throws Error JSON 非法或包含音频数据
 */
export function restoreSession(json: string): AgentSession {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("会话 JSON 非法");
  }
  assertNoAudio(parsed, "session");
  return parsed as AgentSession;
}

/**
 * 判断是否为 AudioLens 错误（辅助调用方处理类型化错误）。
 *
 * @param error 异常
 * @returns 是否 AudioLensError
 */
export function isAgentError(error: unknown): boolean {
  return isAudioLensError(error);
}

/**
 * 设置执行权限模式。
 *
 * @param session 会话
 * @param mode 模式
 * @returns 新会话
 */
export function setExecutionMode(session: AgentSession, mode: AgentExecutionMode): AgentSession {
  return { ...session, executionMode: mode };
}

/**
 * 追加可度量目标。
 *
 * @param session 会话
 * @param goal 目标
 * @returns 新会话
 */
export function addGoal(session: AgentSession, goal: AgentGoalSpec): AgentSession {
  return { ...session, goals: [...session.goals, goal] };
}

/**
 * 追加目标评估。
 *
 * @param session 会话
 * @param evaluation 评估
 * @returns 新会话
 */
export function addAgentEvaluation(session: AgentSession, evaluation: AgentEvaluation): AgentSession {
  return { ...session, agentEvaluations: [...session.agentEvaluations, evaluation] };
}

/**
 * 追加事务。
 *
 * @param session 会话
 * @param transaction 事务
 * @returns 新会话
 */
export function addTransaction(session: AgentSession, transaction: AgentTransaction): AgentSession {
  return { ...session, transactions: [...session.transactions, transaction] };
}

/**
 * 追加审计记录。
 *
 * @param session 会话
 * @param entry 审计记录
 * @returns 新会话
 */
export function addAudit(session: AgentSession, entry: AgentAuditEntry): AgentSession {
  return { ...session, auditLog: [...session.auditLog, entry] };
}

/**
 * 把事务标记为已撤销。
 *
 * @param session 会话
 * @param transactionId 事务 ID
 * @returns 新会话
 */
export function markTransactionUndone(session: AgentSession, transactionId: string): AgentSession {
  return {
    ...session,
    transactions: session.transactions.map((transaction) =>
      transaction.transactionId === transactionId ? { ...transaction, undoAvailable: false } : transaction,
    ),
  };
}
