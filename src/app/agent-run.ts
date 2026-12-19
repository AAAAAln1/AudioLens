/**
 * Agent 直接执行运行器：事务、评估、迭代、取消与失败回滚文案。
 *
 * 只依赖注入的宿主能力与会话操作；运行令牌保证并发提交时旧结果不落盘。
 */
import type { Ref } from "vue";
import { AudioLensError } from "../core/errors";
import { AGENT_DEFAULTS } from "../core/llm/limits";
import { summarizeArgs } from "../core/agent/tools";
import type { AgentSessionOps } from "./agent-session-ops";
import { runDirectLoop, type DirectLoopOutcome } from "../core/agent/direct";
import { addAgentEvaluation, addAudit, addToolTrace, addTransaction } from "../core/agent/session";
import { isResultTool, resultSummary } from "../core/agent/plan-preflight";
import { canTransition, type AgentStateMachine } from "../core/agent/state-machine";
import type { AgentAuditAction, AgentEvaluation, AgentGoalSpec, AgentSession, AgentStage } from "../core/agent/types";
import type { AgentDeps, AgentPendingRequest } from "./agent-types";

/** 运行器依赖。 */
export interface DirectRunnerInput {
  /** 宿主依赖。 */
  readonly deps: AgentDeps;
  /** 会话状态。 */
  readonly session: Ref<AgentSession>;
  /** 是否执行中。 */
  readonly busy: Ref<boolean>;
  /** 最近一次错误码。 */
  readonly error: Ref<string | null>;
  /** 最近一次评估。 */
  readonly lastEvaluation: Ref<AgentEvaluation | null>;
  /** 等待确认的参数调整。 */
  readonly pending: Ref<AgentPendingRequest | null>;
  /** 状态机。 */
  readonly machine: AgentStateMachine;
  /** 追加消息。 */
  readonly pushMessage: (role: "user" | "agent", text: string) => void;
  /** 追加工具卡。 */
  readonly addCard: AgentSessionOps["addCard"];
  readonly onProgress?: (stage: string, label: string) => void;
  /** 记录阶段。 */
  readonly logStage: (to: AgentStage, reason: string) => void;
  /** 回到空闲阶段（无实际变更时使用，避免状态机停在 executing）。 */
  readonly returnToIdle: (reason: string) => void;
  /** 记录审计。 */
  readonly audit: (action: AgentAuditAction, detail: string, transactionId: string | null) => void;
  /** 事务 ID。 */
  readonly nextId: () => string;
  /** 当前时间。 */
  readonly now: () => string;
}

/** 直接执行运行器。 */
export interface DirectRunner {
  /**
   * 执行目标闭环。
   *
   * @param target 目标
   * @param patch 首轮补丁
   * @returns 结果
   */
  execute(target: AgentGoalSpec, patch: Record<string, unknown>): Promise<DirectLoopOutcome | null>;
  /** 中止当前执行（保留已有结果）。 */
  stop(supersede?: boolean): void;
}

/**
 * 创建直接执行运行器。
 *
 * @param input 依赖
 * @returns 运行器
 */
export function createDirectRunner(input: DirectRunnerInput): DirectRunner {
  const { deps, session, busy, error, lastEvaluation, pending, machine } = input;
  let activeRun: { readonly controller: AbortController; superseded: boolean } | null = null;
  let runToken = 0;

  const execute = async (target: AgentGoalSpec, patch: Record<string, unknown>): Promise<DirectLoopOutcome | null> => {
    const token = ++runToken;
    if (activeRun) {
      // 旧运行被新提交取代：它随后的回滚不得覆盖新运行的参数。
      activeRun.superseded = true;
      activeRun.controller.abort();
    }
    const current = { controller: new AbortController(), superseded: false };
    let ownedScope: string | undefined;
    let rolledBack = false;
    let committed = false;
    let started = performance.now();
    let stepId = session.value.plan?.steps.find((step) => step.tool === "apply_params")?.stepId ?? "apply_params";
    const recordTool = (
      tool: string,
      argsSummary: string,
      resultSummary: string,
      errorCode: string | null,
      id = stepId,
      start = started,
    ) => {
      const timing = { stepId: id, durationMs: Math.round(performance.now() - start) };
      const ok = errorCode === null;
      session.value = addToolTrace(session.value, { ...timing, tool, argsSummary, resultSummary, ok, errorCode });
      input.addCard(tool, ok ? "ok" : "failed", argsSummary, resultSummary, errorCode, timing);
    };
    const returnToIdle = (reason: string) => {
      if (machine.stage === "idle") return;
      if (!canTransition(machine.stage, "idle")) input.logStage("error", reason);
      input.returnToIdle(reason);
    };
    activeRun = current;
    busy.value = true;
    error.value = null;
    pending.value = null;
    try {
      const outcome = await runDirectLoop({
        goal: target,
        initialPatch: patch,
        host: {
          getParams: deps.getParams,
          getResultFingerprint: deps.getResultFingerprint,
          applyParams: (next) => {
            if (token !== runToken) throw new AudioLensError("PROCESS_ABORTED", "会话已更新");
            try {
              return deps.applyParams(next, current.controller.signal);
            } finally {
              // 管线同步写入后也可能同步抛错，仍需保存本轮版本。
              ownedScope = deps.getParamScope?.();
            }
          },
          restoreParams: async (previous) => {
            if (current.superseded || ownedScope !== deps.getParamScope?.()) {
              current.controller.abort();
              return;
            }
            await deps.restoreParams(previous);
            rolledBack = true;
          },
          nextTransactionId: input.nextId,
          now: input.now,
        },
        // 专项技能只渲染一次，避免通用迭代策略覆盖声场或峰值保护。
        maxIterations: target.skillId ? 1 : (deps.gateway?.maxIterations ?? AGENT_DEFAULTS.maxIterations),
        signal: current.controller.signal,
        onStage: (stage, iteration) => {
          if (token !== runToken) return;
          if (stage === "measuring" && ownedScope !== deps.getParamScope?.()) {
            current.controller.abort();
            return;
          }
          if (stage === "executing") {
            committed = false;
            started = performance.now();
            if (iteration > 1) stepId = `iteration-${iteration}`;
          }
          const labels = {
            executing: "正在应用修改并处理音频",
            measuring: "正在核对复测数据",
            evaluating: "正在评估调音结果",
            iterating: "正在生成下轮参数",
          };
          const label = `第 ${iteration} 轮 · ${labels[stage]}`;
          input.logStage(stage, label);
          input.onProgress?.(stage, label);
        },
        onTransaction: (transaction) => {
          if (token !== runToken) {
            return;
          }
          session.value = addTransaction(session.value, transaction);
          if (transaction.evaluation) {
            session.value = addAgentEvaluation(session.value, transaction.evaluation);
            lastEvaluation.value = transaction.evaluation;
          }
          for (const entry of transaction.auditEntries) {
            session.value = addAudit(session.value, entry);
          }
          committed = true;
          recordTool(
            "apply_params",
            `${transaction.changeSet.length} 个参数`,
            `评估：${transaction.evaluation?.success ?? "未评估"}`,
            null,
          );
        },
        onMessage: (text) => {
          if (token === runToken) {
            input.pushMessage("agent", text);
          }
        },
      });
      if (token !== runToken) {
        return null;
      }
      if (outcome.stopped === "cancelled") {
        returnToIdle("执行取消");
        input.pushMessage("agent", "已停止本次执行，保留已有结果。");
      } else if (outcome.evaluation) {
        if (machine.stage === "evaluating") input.logStage("done", "停止条件已满足");
        // 仅在本次运行完成后发布最终评估，避免确认、取消或多轮迭代读取旧结果。
        for (const { tool, args, stepId } of target.resultSteps ?? []) {
          if (!isResultTool(tool)) continue;
          const start = performance.now();
          const argsSummary = summarizeArgs(args).slice(0, 120);
          const summary = resultSummary(tool, outcome.evaluation);
          recordTool(tool, argsSummary, summary, null, stepId, start);
        }
        const status =
          outcome.evaluation.success === "met"
            ? "已达标"
            : outcome.evaluation.success === "partial"
              ? "部分达标"
              : "未达标";
        const stopText =
          outcome.stopped === "oscillation"
            ? "检测到参数震荡，已停止迭代。"
            : outcome.stopped === "no_improvement"
              ? outcome.stagnant
                ? "连续两轮无改善，已停止迭代。"
                : "没有可继续应用的参数变更。"
              : !target.skillId && (outcome.stopped === "max_iterations" || outcome.stopped === "not_met")
                ? "达到最大迭代次数，已停止。"
                : "";
        input.pushMessage(
          "agent",
          `${status}（置信度 ${(outcome.evaluation.confidence * 100).toFixed(0)}%）。${stopText}${outcome.evaluation.reasons.join("；")}`,
        );
        if (outcome.errorCode) {
          error.value = outcome.errorCode;
        }
        if (outcome.evaluation.success !== "met") {
          input.pushMessage("agent", "可继续手动调整参数，或换用更合适的素材/目标。");
        }
      } else {
        input.pushMessage("agent", "参数已经是目标值，无需调整。");
        returnToIdle("无参数变更");
      }
      return outcome;
    } catch (caught) {
      const rollbackFailed = caught instanceof AudioLensError && caught.code === "AGENT_ROLLBACK_FAILED";
      if (token !== runToken && !(rollbackFailed && activeRun === current && !current.superseded)) {
        return null;
      }
      const wrapped =
        caught instanceof AudioLensError
          ? caught
          : new AudioLensError("AGENT_TOOL_FAILED", caught instanceof Error ? caught.message : "Agent 执行失败");
      error.value = wrapped.code;
      input.audit("error", wrapped.message, null);
      if (!committed) recordTool("apply_params", "直接执行", wrapped.message, wrapped.code);
      if (token === runToken && canTransition(machine.stage, "error")) {
        input.logStage("error", wrapped.message);
      }
      if (wrapped.code === "AGENT_ROLLBACK_FAILED") {
        input.pushMessage("agent", "自动回滚失败，请检查当前参数后再继续。未自动重放本轮操作。");
        return null;
      }
      if (!rolledBack) {
        input.pushMessage("agent", `执行失败：${wrapped.message}`);
        return null;
      }
      const priorCount = session.value.transactions.filter((t) => t.undoAvailable).length;
      input.pushMessage(
        "agent",
        `执行失败：${wrapped.message}。本轮已回滚到执行前参数${priorCount > 0 ? `；前序 ${priorCount} 条事务仍可单独撤销` : "；未产生参数变更"}。`,
      );
      return null;
    } finally {
      if (activeRun === current) activeRun = null;
      if (token === runToken) busy.value = false;
    }
  };

  const stop = (supersede = false): void => {
    if (supersede && activeRun) activeRun.superseded = true;
    // 用户主动停止：保留当前运行的回滚行为（current.superseded 保持 false）。
    activeRun?.controller.abort();
    // 普通停止保留引用，直到回滚完成或新一轮接管。
    if (supersede) activeRun = null;
    runToken += 1;
    busy.value = false;
  };

  return { execute, stop };
}
