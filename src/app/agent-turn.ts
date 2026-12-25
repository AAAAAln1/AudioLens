/**
 * Agent 单轮处理：LLM 协议响应（只读工具、破坏性审批、参数直接执行）与确定性模板路径。
 */
import type { Ref } from "vue";
import type { AgentGoalSpec, AgentEvaluation, AgentSession } from "../core/agent/types";
import { mergeParamStateChecked, type DirectLoopOutcome } from "../core/agent/direct";
import { validateCrossConstraints } from "../core/params/validate";
import type { SkillTurn } from "../core/agent/skills/types";
import { canTransition, type AgentStateMachine } from "../core/agent/state-machine";
import { addGoal, setIntent as setSessionIntent, setPlan } from "../core/agent/session";
import { resolveGoal } from "../core/agent/goals";
import { planLoudness } from "../core/agent/loudness";
import { parseIntent } from "../core/agent/intent";
import { isDestructiveTool } from "../core/agent/llm-bridge";
import { preflightPlan, resultSummary } from "../core/agent/plan-preflight";
import { AGENT_DEFAULTS, validBudget } from "../core/llm/limits";
import { protocolGoalToSpec, type AgentProtocolResponse } from "../core/agent/protocol";
import type { AgentLlmRequestResult } from "./agent-llm";
import { buildInitialPatch, fallbackIntent } from "./agent-plan";
import {
  createApprovalRequest,
  createApprovalToken,
  describeDestructive,
  type AgentApprovalRequest,
} from "./agent-approval";
import type { AgentSessionOps } from "./agent-session-ops";
import type { AgentDeps, AgentPendingRequest } from "./agent-types";

/** 单轮处理依赖。 */
export interface AgentTurnInput {
  /** 宿主依赖。 */
  readonly deps: AgentDeps;
  /** 会话状态。 */
  readonly session: Ref<AgentSession>;
  /** 最近一次错误码。 */
  readonly error: Ref<string | null>;
  /** 最近一次目标。 */
  readonly goal: Ref<AgentGoalSpec | null>;
  /** 最近一次评估。 */
  readonly lastEvaluation: Ref<AgentEvaluation | null>;
  /** 等待确认的参数调整。 */
  readonly pending: Ref<AgentPendingRequest | null>;
  /** 破坏性操作审批请求。 */
  readonly approvals: Ref<readonly AgentApprovalRequest[]>;
  /** 状态机。 */
  readonly machine: AgentStateMachine;
  /** 会话操作。 */
  readonly ops: Pick<
    AgentSessionOps,
    | "pushMessage"
    | "addCard"
    | "recordTool"
    | "logStage"
    | "buildContext"
    | "validParamKeys"
    | "describeTool"
    | "returnToIdle"
  >;
  /** 执行目标闭环。 */
  readonly execute: (target: AgentGoalSpec, patch: Record<string, unknown>) => Promise<DirectLoopOutcome | null>;
  /** 撤销事务。 */
  readonly undo: (transactionId: string) => boolean | void;
}

/** 单轮处理器。 */
export interface AgentTurnEngine {
  runSkill(turn: SkillTurn, advice?: string): Promise<void>;
  /**
   * 处理 LLM 协议响应：只读工具卡片、破坏性审批、参数直接执行。
   *
   * @param response 协议响应
   * @param request 请求元数据
   * @param userText 用户原文
   */
  handleProtocol(response: AgentProtocolResponse, request: AgentLlmRequestResult, userText: string): Promise<void>;
  /**
   * 确定性模板路径（无 LLM 或 LLM 失败时）。
   *
   * @param text 用户原文
   */
  runDeterministic(text: string): Promise<void>;
  /** 重置追问计数（清空会话时调用）。 */
  resetClarification(): void;
}

/**
 * 创建单轮处理器。
 *
 * @param input 依赖
 * @returns 处理器
 */
export function createTurnEngine(input: AgentTurnInput): AgentTurnEngine {
  const { deps, session, error, goal, lastEvaluation, pending, approvals, machine, ops } = input;
  let clarificationCount = 0;

  const budget = (key: "maxTurns" | "maxToolCalls"): number => {
    const value = deps.gateway?.[key];
    return value !== undefined && validBudget(key, value) ? value : AGENT_DEFAULTS[key];
  };

  const awaitConfirmation = (target: AgentGoalSpec, patch: Record<string, unknown>): void => {
    pending.value = { goal: target, patch };
    ops.logStage("awaiting_approval", "参数调整等待确认");
    ops.pushMessage("agent", "已列出本轮调整，等待你确认。");
  };

  const stopOnFailure = (code: string, message: string): void => {
    error.value = code;
    ops.pushMessage("agent", `${message}。已停止执行后续步骤。`);
    ops.returnToIdle("工具执行失败");
  };

  const handleProtocol = async (
    response: AgentProtocolResponse,
    request: AgentLlmRequestResult,
    userText: string,
  ): Promise<void> => {
    ops.pushMessage("agent", response.reply);
    ops.addCard(
      "llm_request",
      "ok",
      `请求 ${request.requestId ?? "—"}${request.repaired ? "（含修复）" : ""}`,
      `${request.latencyMs}ms · 约 ${request.tokensEstimate} tokens`,
    );
    const steps = response.plan?.steps ?? [];
    const maxToolCalls = budget("maxToolCalls");
    if (steps.length > maxToolCalls) {
      error.value = "AGENT_TURN_LIMIT";
      ops.pushMessage("agent", `计划包含 ${steps.length} 个工具调用，超过上限 ${maxToolCalls}，已拒绝执行。`);
      ops.returnToIdle("工具调用超限");
      return;
    }
    const keys = ops.validParamKeys();
    const { patch, unknown, errors, corrected, immediate, apply, resultSteps } = preflightPlan(steps, keys);
    let planned: AgentGoalSpec | undefined;
    if (!unknown.length && !errors.length && Object.keys(patch).length) {
      const params = deps.getParams();
      const intent = parseIntent(userText, { clarificationCount }).intent ?? fallbackIntent(userText);
      const spec = response.goal ? protocolGoalToSpec(response.goal, userText) : resolveGoal(intent, params);
      planned = planLoudness(spec, patch, deps.getMeasurement?.()?.lufs, patch["loudness.targetLufs"]);
      const merged = mergeParamStateChecked(params, patch);
      errors.push(...merged.rejected.map(({ key, message }) => `${key} ${message}`));
      errors.push(...validateCrossConstraints(merged.state));
      // 计划展示与审批使用同一组响度值，保留各步骤原本的非响度参数。
      for (const [index, step] of apply.entries()) {
        const values = step.args["params"] as Record<string, unknown>;
        for (const key of Object.keys(values)) if (key.startsWith("loudness.")) delete values[key];
        if (index === apply.length - 1) {
          for (const [key, value] of Object.entries(patch)) if (key.startsWith("loudness.")) values[key] = value;
        }
      }
    }
    if (unknown.length || errors.length) {
      error.value = unknown.length ? "PARAM_UNKNOWN_KEY" : "PARAM_INVALID";
      const reason = unknown.length ? `未知或当前处理链不可用的参数 ${unknown.join("、")}` : errors.join("；");
      ops.pushMessage("agent", `参数预检未通过，已拒绝执行。${reason}`);
      ops.returnToIdle("参数非法");
      return;
    }
    if (corrected.length) ops.pushMessage("agent", `已按参数定义修正格式。${corrected.join("、")}`);
    const planMode = response.plan?.mode ?? "suggest";
    let context: ReturnType<typeof ops.buildContext> | undefined;
    for (const step of immediate) {
      if (isDestructiveTool(step.tool) || step.tool === "rollback_params") continue;
      const trace = ops.describeTool(
        step.tool,
        step.args,
        () => {
          context ??= ops.buildContext();
          const { fileName, audioInfo, metrics, summaryCode, codes } = context;
          return {
            fileName,
            audioInfo,
            summaryCode,
            codes,
            metrics: audioInfo ? metrics : null,
            paramCount: keys.length,
            evaluation: lastEvaluation.value ? resultSummary(step.tool, lastEvaluation.value) : null,
          };
        },
        step.stepId,
      );
      if (!trace.ok) {
        stopOnFailure(trace.errorCode ?? "AGENT_TOOL_FAILED", trace.resultSummary);
        return;
      }
    }
    if (planMode === "suggest") {
      ops.pushMessage("agent", "以上为建议，未修改任何参数。");
      ops.returnToIdle("只提供建议");
      return;
    }
    const rollbacks = immediate.filter((entry) => entry.tool === "rollback_params");
    const destructive = steps.filter((step) => isDestructiveTool(step.tool));
    // 导出只能绑定已有结果，不能把上一轮的成品误当成尚未执行的调音结果。
    if (destructive.length && (apply.length || rollbacks.length || destructive.length > 1)) {
      stopOnFailure("AGENT_APPROVAL_REQUIRED", "请先完成调音或撤销，再单独确认一次文件操作");
      return;
    }
    for (const step of rollbacks) {
      const start = performance.now();
      const transactionId = typeof step.args["transactionId"] === "string" ? step.args["transactionId"] : "";
      const transaction = () => session.value.transactions.find((entry) => entry.transactionId === transactionId);
      const available = transaction()?.undoAvailable;
      let ok = false;
      if (available) {
        try {
          const undone = input.undo(transactionId);
          // 兼容旧宿主的 void 返回，仅在事务确已标记撤销时报告成功。
          ok = undone === true || (undone === undefined && transaction()?.undoAvailable === false);
        } catch {
          ok = false;
        }
      }
      const summary = ok ? "已撤销该事务" : available ? "撤销事务失败" : "未找到可撤销事务";
      ops.recordTool({
        tool: step.tool,
        stepId: step.stepId,
        durationMs: Math.round(performance.now() - start),
        argsSummary: transactionId,
        resultSummary: summary,
        ok,
        errorCode: ok ? null : "AGENT_ROLLBACK_FAILED",
      });
      if (!ok) {
        stopOnFailure("AGENT_ROLLBACK_FAILED", summary);
        return;
      }
    }
    if (destructive.length > 0) {
      const created: AgentApprovalRequest[] = [];
      for (const step of destructive) {
        const approval = createApprovalRequest(
          step.tool,
          step.args,
          describeDestructive(step.tool, step.args),
          Date.now(),
          createApprovalToken(deps.randomToken),
        );
        created.push({ ...approval, stepId: step.stepId });
        ops.addCard(step.tool, "pending", step.stepId, "等待人工确认", "AGENT_APPROVAL_REQUIRED", {
          stepId: step.stepId,
          durationMs: 0,
        });
      }
      approvals.value = [...approvals.value, ...created];
      if (canTransition(machine.stage, "awaiting_approval")) {
        ops.logStage("awaiting_approval", "破坏性操作等待确认");
      }
      ops.pushMessage("agent", `有 ${destructive.length} 个破坏性操作需要你确认；确认前不会写入任何文件。`);
      return;
    }
    if (response.plan) {
      session.value = setPlan(session.value, {
        goal: "repair",
        steps: [...immediate, ...apply, ...resultSteps],
        maxTurns: budget("maxTurns"),
        maxToolCalls,
        version: 1,
      });
    }
    if (!planned || Object.keys(patch).length === 0) {
      if (!immediate.length) ops.pushMessage("agent", "计划中没有可执行的参数变更。");
      ops.returnToIdle("无可执行变更");
      return;
    }
    const target = resultSteps.length ? { ...planned, resultSteps } : planned;
    goal.value = target;
    session.value = addGoal(session.value, target);
    if (
      planMode === "confirm" ||
      session.value.executionMode === "confirm" ||
      apply.some((step) => step.requiresApproval)
    ) {
      awaitConfirmation(target, patch);
      return;
    }
    await input.execute(target, patch);
  };

  const runSkill = async (turn: SkillTurn, advice?: string): Promise<void> => {
    clarificationCount = 0;
    ops.pushMessage("agent", turn.message);
    if (advice) ops.pushMessage("agent", `听辨建议 · ${advice}`);
    if (!turn.action || !turn.skill) {
      ops.returnToIdle("技能只读响应");
      return;
    }
    const { goal: target, patch, confirm } = turn.action;
    ops.logStage("planning", turn.skill.name);
    ops.logStage("proposing", "已校验专项参数");
    goal.value = target;
    session.value = addGoal(session.value, target);
    session.value = setPlan(session.value, {
      goal: "repair",
      version: 1,
      maxTurns: budget("maxTurns"),
      maxToolCalls: budget("maxToolCalls"),
      steps: [
        {
          stepId: turn.skill.id,
          tool: "apply_params",
          args: { params: patch },
          reason: turn.message,
          requiresApproval: false,
        },
      ],
    });
    ops.addCard("propose_params", "ok", turn.skill.name, turn.message);
    if (confirm || session.value.executionMode === "confirm") {
      awaitConfirmation(target, patch);
      return;
    }
    await input.execute(target, patch);
  };

  const runDeterministic = async (text: string): Promise<void> => {
    // 保存、设备/录音、撤销等不是音频参数请求，重复澄清后也不能退化为通用“修复”。
    if (/保存|另存|存成|存为/.test(text)) {
      ops.pushMessage("agent", "工作台助手不负责保存音效或文件。请使用导出或另存为；本轮未修改参数。");
      ops.returnToIdle("需要手动保存");
      return;
    }
    if (/麦克风|开麦|话筒|录音|录制|监听|设备|路由|系统音量|主音量/.test(text)) {
      ops.pushMessage(
        "agent",
        "工作台助手不能操作麦克风、录音、监听、设备或系统音量。请在系统或调音台手动处理；本轮未修改参数。",
      );
      ops.returnToIdle("需要手动设备操作");
      return;
    }
    if (/撤销|重做|回滚/.test(text)) {
      ops.pushMessage("agent", "撤销或重做请在事务卡或时间线手动执行；本轮未修改参数。");
      ops.returnToIdle("需要手动撤销");
      return;
    }
    const parsed = parseIntent(text, { clarificationCount });
    if (parsed.needsClarification || !parsed.intent) {
      clarificationCount += 1;
      ops.pushMessage("agent", parsed.question ?? "请说明希望达成的效果，例如：更响、更清晰、降噪。");
      if (canTransition(machine.stage, "error")) {
        ops.logStage("error", "需要追问");
        ops.logStage("idle", "等待补充");
      }
      return;
    }
    clarificationCount = 0;
    const intent = parsed.intent;
    session.value = setSessionIntent(session.value, intent);
    if (intent.goal === "diagnose" || intent.goal === "explain" || intent.goal === "compare") {
      ops.pushMessage(
        "agent",
        intent.goal === "diagnose"
          ? "诊断结果已在听诊台的问题分组中展示；可以继续输入“更响/更清晰/降噪”等目标让我直接调整。"
          : intent.goal === "explain"
            ? "可在参数面板查看每个参数的说明、来源与理由。"
            : "请使用 A/B 试听与验证页对比处理前后指标。",
      );
      ops.returnToIdle("只读请求完成");
      return;
    }
    if (intent.goal === "export" || intent.goal === "video") {
      ops.pushMessage("agent", "导出与视频封装属于破坏性操作，请在验证页或工作区手动确认执行。");
      ops.returnToIdle("需要人工确认");
      return;
    }
    const params = deps.getParams();
    const spec = resolveGoal(intent, params);
    const patch = buildInitialPatch(intent, spec, params, deps.chain);
    const target = planLoudness(spec, patch, deps.getMeasurement?.()?.lufs);
    if (mergeParamStateChecked(params, patch).rejected.length) {
      stopOnFailure("PARAM_INVALID", "目标响度超出参数范围或不符合步长");
      return;
    }
    goal.value = target;
    session.value = addGoal(session.value, target);
    ops.pushMessage(
      "agent",
      target.measurable
        ? `目标：${target.type}；${Object.entries(target.target)
            .map(([key, value]) => `${key}=${value}`)
            .join(
              "，",
            )}。${session.value.executionMode === "confirm" ? "确认后应用并自动评估。" : "将直接应用可逆参数并自动评估。"}`
        : "该目标无法完全客观度量，将使用相对改善与安全约束评估，不会宣称完全达标。",
    );
    ops.logStage("planning", "生成执行计划");
    ops.logStage("proposing", "生成参数提案");
    if (Object.keys(patch).length === 0) {
      ops.pushMessage("agent", "没有可用的参数调整建议。");
      ops.returnToIdle("无参数变更");
      return;
    }
    if (session.value.executionMode === "confirm") {
      awaitConfirmation(target, patch);
      return;
    }
    await input.execute(target, patch);
  };

  const resetClarification = (): void => {
    clarificationCount = 0;
  };

  return { handleProtocol, runSkill, runDeterministic, resetClarification };
}
