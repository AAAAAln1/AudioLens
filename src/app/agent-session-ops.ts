/**
 * Agent 会话运行期操作：消息、工具卡、阶段日志、审计、只读工具与上下文摘要。
 *
 * 这些操作共享同一状态机与轮次计数，集中在一处避免调用方重复维护。
 */
import type { Ref } from "vue";
import { PARAM_SCHEMA_MAP } from "../core/params/schema/index";
import { isParamAvailable } from "../core/params/consumers";
import { canTransition, type AgentStateMachine } from "../core/agent/state-machine";
import { addAudit, addToolTrace, appendMessage, setStage } from "../core/agent/session";
import {
  collectActiveParams,
  describeReadOnlyTool,
  summarizeMeasurement,
  type AgentContextSummary,
} from "../core/agent/llm-bridge";
import type { AgentAuditAction, AgentSession, AgentStage, AgentToolMeta, AgentToolTrace } from "../core/agent/types";
import { getTool, summarizeArgs } from "../core/agent/tools";
import { AudioLensError } from "../core/errors";
import { TOOL_CARD_LIMIT, type AgentDeps, type AgentToolCard } from "./agent-types";

/** 只读工具快照类型（与 llm-bridge 保持一致）。 */
export type ToolHostSnapshot = Parameters<typeof describeReadOnlyTool>[2];

/** 会话运行期操作。 */
export interface AgentSessionOps {
  /**
   * 追加消息。
   *
   * @param role 角色
   * @param text 文本
   */
  pushMessage(role: "user" | "agent", text: string): void;
  /**
   * 追加工具卡（有界）。
   *
   * @param tool 工具名
   * @param status 状态
   * @param argsSummary 参数摘要
   * @param resultSummary 结果摘要
   * @param errorCode 错误码
   * @param meta 协议步骤和耗时
   */
  addCard(
    tool: string,
    status: AgentToolCard["status"],
    argsSummary: string,
    resultSummary: string,
    errorCode?: string | null,
    meta?: AgentToolMeta,
  ): void;
  recordTool(trace: AgentToolTrace & AgentToolMeta): void;
  /**
   * 记录阶段转移（非法转移跳过，不阻断主流程）。
   *
   * @param to 目标阶段
   * @param reason 原因
   */
  logStage(to: AgentStage, reason: string): void;
  /**
   * 记录审计。
   *
   * @param action 动作
   * @param detail 说明
   * @param transactionId 事务
   */
  audit(action: AgentAuditAction, detail: string, transactionId: string | null): void;
  /**
   * 只读工具卡片与轨迹。
   *
   * @param tool 工具名
   * @param args 参数
   * @param snapshot 宿主快照
   * @param stepId 计划步骤 ID
   * @returns 与卡片一致的执行轨迹
   */
  describeTool(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    snapshot: ToolHostSnapshot | (() => ToolHostSnapshot),
    stepId: string,
  ): AgentToolTrace & AgentToolMeta;
  /**
   * 构造 LLM 可见的上下文摘要（仅文本）。
   *
   * @returns 摘要
   */
  buildContext(): AgentContextSummary;
  /**
   * 当前处理链有效参数键。
   *
   * @returns 键列表
   */
  validParamKeys(): readonly string[];
  /**
   * 回到空闲：只读请求或需要人工操作时使用。
   *
   * @param reason 原因
   */
  returnToIdle(reason: string): void;
}

/** 会话运行期操作依赖。 */
export interface AgentSessionOpsInput {
  /** 宿主依赖。 */
  readonly deps: AgentDeps;
  /** 会话状态。 */
  readonly session: Ref<AgentSession>;
  /** 工具卡状态。 */
  readonly toolCards: Ref<readonly AgentToolCard[]>;
  /** 状态机。 */
  readonly machine: AgentStateMachine;
  /** 当前时间。 */
  readonly now: () => string;
}

/**
 * 创建会话运行期操作。
 *
 * @param input 依赖
 * @returns 操作集合
 */
export function createSessionOps(input: AgentSessionOpsInput): AgentSessionOps {
  const { deps, session, toolCards, machine } = input;
  let turnIndex = 0;
  let cardSeq = 0;

  const pushMessage = (role: "user" | "agent", text: string): void => {
    turnIndex += 1;
    session.value = appendMessage(session.value, { role, text, turnIndex });
  };

  const addCard = (
    tool: string,
    status: AgentToolCard["status"],
    argsSummary: string,
    resultSummary: string,
    errorCode: string | null = null,
    meta?: AgentToolMeta,
  ): void => {
    cardSeq += 1;
    const card: AgentToolCard = {
      id: `card-${cardSeq}`,
      tool,
      status,
      argsSummary,
      resultSummary,
      errorCode,
      ...meta,
    };
    toolCards.value = [...toolCards.value.slice(-(TOOL_CARD_LIMIT - 1)), card];
  };

  const logStage = (to: AgentStage, reason: string): void => {
    if (!canTransition(machine.stage, to)) {
      return;
    }
    machine.transition(to, reason, turnIndex);
    const record = machine.log[machine.log.length - 1];
    if (record) {
      session.value = setStage(session.value, machine.stage, record);
    }
  };

  const audit = (action: AgentAuditAction, detail: string, transactionId: string | null): void => {
    session.value = addAudit(session.value, {
      id: `audit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: input.now(),
      actor: "agent",
      action,
      detail,
      transactionId,
    });
  };

  const recordTool: AgentSessionOps["recordTool"] = (trace) => {
    session.value = addToolTrace(session.value, trace);
    const { tool, ok, argsSummary, resultSummary, errorCode, stepId, durationMs } = trace;
    addCard(tool, ok ? "ok" : "failed", argsSummary, resultSummary, errorCode, { stepId, durationMs });
  };

  const describeTool: AgentSessionOps["describeTool"] = (tool, args, snapshot, stepId) => {
    const start = performance.now();
    let resultSummary: string;
    let errorCode: string | null = null;
    try {
      const described = describeReadOnlyTool(tool, args, typeof snapshot === "function" ? snapshot() : snapshot);
      resultSummary = described.ok ? described.summary : described.error;
      if (!described.ok) errorCode = getTool(tool) ? "AGENT_TOOL_FAILED" : "AGENT_TOOL_NOT_ALLOWED";
    } catch (caught) {
      errorCode = caught instanceof AudioLensError ? caught.code : "AGENT_TOOL_FAILED";
      resultSummary = caught instanceof AudioLensError ? caught.message : "读取工具结果失败";
    }
    const trace = {
      tool,
      stepId,
      durationMs: Math.round(performance.now() - start),
      argsSummary: summarizeArgs(args).slice(0, 120),
      resultSummary,
      ok: errorCode === null,
      errorCode,
    };
    recordTool(trace);
    return trace;
  };

  const buildContext = (): AgentContextSummary => {
    const diagnosis = deps.getDiagnosis?.() ?? null;
    const measurement = deps.getMeasurement?.() ?? null;
    return {
      fileName: deps.getFileName?.() ?? null,
      audioInfo: measurement
        ? `${measurement.sampleRate} Hz · ${measurement.channels} 声道 · ${measurement.samplesPerChannel} 采样`
        : null,
      summaryCode: diagnosis?.summaryCode ?? null,
      codes: diagnosis?.findings.map((finding) => finding.code) ?? [],
      metrics: measurement ? summarizeMeasurement(measurement) : {},
      activeParams: collectActiveParams(deps.getParams()),
      selection: deps.getSelection?.() ?? null,
    };
  };

  const validParamKeys = (): readonly string[] =>
    Object.keys(PARAM_SCHEMA_MAP).filter((key) => isParamAvailable(key, deps.chain));

  const returnToIdle = (reason: string): void => {
    logStage("idle", reason);
  };

  return {
    pushMessage,
    addCard,
    recordTool,
    logStage,
    audit,
    describeTool,
    buildContext,
    validParamKeys,
    returnToIdle,
  };
}
