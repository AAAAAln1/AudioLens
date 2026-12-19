/**
 * Agent 用例编排：意图/LLM 计划 → 可度量目标 → 可逆参数直接执行 → 测量 → 评估 → 迭代。
 *
 * 宿主注入参数与处理能力；Agent 只通过事务、评估、审计与审批记录结果。
 * 可逆操作直接执行；破坏性操作必须一次性确认；LLM 只提供文本计划，宿主校验后执行。
 */
import { computed, ref, watch } from "vue";
import { createSession, addApproval, setExecutionMode } from "../core/agent/session";
import { createUndo } from "./agent-undo";
import { canTransition, createStateMachine } from "../core/agent/state-machine";
import { buildAgentMessages } from "../core/agent/llm-bridge";
import { planSkillTurn } from "../core/agent/skills/registry";
import type { AgentExecutionMode, AgentTransaction } from "../core/agent/types";
import { requestAgentPlan } from "./agent-llm";
import { createSessionOps } from "./agent-session-ops";
import { createDirectRunner } from "./agent-run";
import { createTurnEngine } from "./agent-turn";
import { executeApprovedTool, isApprovalActive } from "./agent-approval";
import type { AgentDeps, AgentLlmMode, AgentPendingRequest, AgentToolCard, UseAgentReturn } from "./agent-types";
import type { AgentApprovalRequest } from "./agent-approval";
import type { AgentEvaluation, AgentGoalSpec, AgentSession } from "../core/agent/types";
import { AGENT_DEFAULTS } from "../core/llm/limits";
import { consultationMessages, createDialogue, providerIssue, safeText } from "./agent-context";
import type { AgentProgress } from "./agent-types";

export type { AgentDeps, AgentLlmMode, AgentToolCard, UseAgentReturn } from "./agent-types";

/**
 * 创建 Agent 用例。
 *
 * @param deps 宿主依赖
 * @returns Agent 状态与动作
 */
export function useAgent(deps: AgentDeps): UseAgentReturn {
  const session = ref<AgentSession>(createSession(deps.getParams()));
  const busy = ref(false);
  const dialogue = createDialogue();
  const progress = ref<AgentProgress | null>(null);
  const update = (stage: string, label: string, attempt = 1) => {
    progress.value = { stage, label, attempt, startedAt: progress.value?.startedAt ?? Date.now() };
  };
  const modelScope = () => JSON.stringify([deps.gateway?.model, deps.gateway?.reasoningEffort, deps.getModelScope?.()]);
  const error = ref<string | null>(null);
  const goal = ref<AgentGoalSpec | null>(null);
  const lastEvaluation = ref<AgentEvaluation | null>(null);
  const pending = ref<AgentPendingRequest | null>(null);
  const mode = ref<AgentLlmMode>(deps.gateway?.enabled ? "configured" : "offline");
  // 参数变更只取消未完成的模型请求，保留本地事务和撤销历史。
  watch(
    () => ({ ...deps.gateway, identity: modelScope() }),
    (current, previous) => {
      if (waiting || (busy.value && machine.stage === "executing")) stop();
      if (current.identity !== previous.identity) {
        dialogue.reset();
        if (pending.value || approvals.value.some((a) => !a.consumed)) expire();
      }
      mode.value = deps.gateway?.enabled ? "configured" : "offline";
    },
    { flush: "sync" },
  );
  const toolCards = ref<readonly AgentToolCard[]>([]);
  const approvals = ref<readonly AgentApprovalRequest[]>([]);
  const machine = createStateMachine();
  const transactions = computed<readonly AgentTransaction[]>(() => session.value.transactions);
  const executionMode = computed<AgentExecutionMode>(() => session.value.executionMode);
  let turns = 0,
    epoch = 0;
  let waiting: AbortController | null = null;
  const scope = () => deps.getScope?.() ?? "";
  let pendingScope = "";
  const approvalScopes = new Map<string, string>();
  const clearPendingCards = () => {
    toolCards.value = toolCards.value.filter((card) => card.status !== "pending");
    approvalScopes.clear();
  };
  function deferDialogue(owner: string, user: string, reply: string) {
    if (!pending.value) return false;
    pending.value = { ...pending.value, dialogue: { owner, user, reply } };
    return true;
  }
  function expire() {
    dialogue.reset();
    pending.value = null;
    approvals.value = [];
    clearPendingCards();
    ops.returnToIdle("参数已变化");
    ops.pushMessage("agent", "当前文件或设置已更新，请重新提出请求。");
  }
  function interrupt() {
    epoch++;
    progress.value = null;
    waiting?.abort();
    waiting = null;
    busy.value = false;
  }

  const now = (): string => (deps.now ? deps.now() : new Date().toISOString());
  const nextId = (): string =>
    deps.nextId ? deps.nextId() : `txn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  const ops = createSessionOps({ deps, session, toolCards, machine, now });

  const runner = createDirectRunner({
    onProgress: update,
    deps,
    session,
    busy,
    error,
    lastEvaluation,
    pending,
    machine,
    pushMessage: ops.pushMessage,
    addCard: ops.addCard,
    logStage: ops.logStage,
    returnToIdle: ops.returnToIdle,
    audit: ops.audit,
    nextId,
    now,
  });

  const undo = createUndo(deps, ops, { session, error, lastEvaluation }, dialogue.reset);

  const turn = createTurnEngine({
    deps,
    session,
    error,
    goal,
    lastEvaluation,
    pending,
    approvals,
    machine,
    ops,
    execute: runner.execute,
    undo,
  });

  /**
   * 发送用户意图：优先 LLM 计划，失败降级确定性模板。
   *
   * @param text 原文
   * @param readOnly 仅咨询，不进入音频处理流程
   */
  const submit = async (text: string, readOnly = false): Promise<void> => {
    if (pending.value || approvals.value.some((x) => isApprovalActive(x, Date.now()))) {
      ops.pushMessage("agent", "请先处理当前待确认项。");
      return;
    }
    if (busy.value) {
      return;
    }
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return;
    }
    const maxTurns = deps.gateway?.maxTurns ?? AGENT_DEFAULTS.maxTurns;
    if (maxTurns > 0 && turns >= maxTurns) {
      error.value = "AGENT_TURN_LIMIT";
      ops.pushMessage("agent", `已达到最大轮次 ${maxTurns}，可在助手参数中提高上限或填 0 继续当前会话。`);
      return;
    }
    if (machine.stage === "awaiting_approval") {
      clearPendingCards();
      approvals.value = approvals.value.filter((entry) => entry.consumed);
      ops.returnToIdle("审批已过期");
    }
    turns += 1;
    session.value = { ...session.value, plan: null };
    if (machine.stage === "done" || machine.stage === "error") {
      ops.logStage("idle", "开始新一轮");
    }
    if (!readOnly) ops.logStage("understanding", "解析意图");
    ops.pushMessage("user", trimmed);

    const gateway = deps.gateway && { ...deps.gateway };
    const generation = ++epoch,
      base = scope();
    pendingScope = base;
    error.value = null;
    if (readOnly && !gateway?.enabled) {
      mode.value = "offline";
      ops.pushMessage("agent", "当前处于离线模式，请配置并启用在线模型后再咨询。未执行任何操作。");
      return;
    }
    busy.value = true;
    update("understanding", "正在准备本轮上下文");
    try {
      const skill = readOnly
        ? null
        : planSkillTurn(trimmed, deps.getMeasurement?.() ?? null, deps.getParams(), deps.chain);
      if (skill && !skill.skill) {
        await turn.runSkill(skill);
        return;
      }
      if (gateway?.enabled) {
        const owner = JSON.stringify([modelScope(), readOnly, readOnly ? null : deps.getFileName?.()]);
        const user = safeText(trimmed);
        const previous = transactions.value.at(-1);
        const controller = new AbortController();
        waiting = controller;
        const request = await requestAgentPlan(
          {
            gateway,
            onProgress: (stage, label, attempt) => {
              if (generation === epoch && !controller.signal.aborted) update(stage, label, attempt);
            },
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
            ...(deps.onTelemetry ? { onTelemetry: deps.onTelemetry } : {}),
          },
          dialogue.prepare(
            owner,
            readOnly
              ? consultationMessages(user)
              : buildAgentMessages(
                  { ...ops.buildContext(), fileName: deps.getFileName?.() ? "已导入" : null },
                  user,
                  ops.validParamKeys(),
                  skill,
                  gateway.maxToolCalls,
                ),
          ),
          controller.signal,
        );
        if (epoch !== generation || controller.signal.aborted) return;
        waiting = null;
        if (scope() !== base) {
          expire();
          return;
        }
        // 只读咨询到此结束，即使模型返回有效计划或请求失败也不进入执行流程。
        if (readOnly) {
          mode.value = request.response ? "online" : "degraded";
          error.value = request.errorCode;
          const issue = providerIssue(request.errorMessage) || "在线咨询暂时不可用，请检查连接或切换模型。";
          ops.pushMessage("agent", request.response?.reply ?? `${issue}未执行任何操作。`);
          if (request.response) dialogue.remember(owner, user, request.response.reply);
          return;
        }
        if (request.response) {
          update("proposing", "正在预检工具和调音参数");
          mode.value = "online";
          error.value = null;
          if (skill) {
            const accepted = !request.response.plan && !request.response.goal;
            ops.addCard(
              "llm_request",
              accepted ? "ok" : "failed",
              gateway.model,
              accepted ? `${request.latencyMs} ms` : "已丢弃超出技能范围的模型计划",
            );
            if (!accepted) mode.value = "degraded";
            await turn.runSkill(skill, accepted ? request.response.reply : undefined);
          } else {
            ops.logStage("planning", "模型生成计划");
            ops.logStage("proposing", "校验模型计划");
            await turn.handleProtocol(request.response, request, trimmed);
            if (epoch === generation)
              for (const approval of approvals.value)
                if (isApprovalActive(approval, Date.now())) approvalScopes.set(approval.token, base);
          }
          if (
            generation === epoch &&
            mode.value === "online" &&
            !error.value &&
            !approvals.value.some((a) => isApprovalActive(a, Date.now())) &&
            !deferDialogue(owner, user, request.response.reply)
          ) {
            const latest = transactions.value.at(-1);
            dialogue.remember(owner, user, request.response.reply, latest !== previous ? latest : undefined);
          }
          return;
        }
        mode.value = "degraded";
        error.value = request.errorCode;
        ops.addCard("llm_request", "failed", "同源 Gateway", request.errorMessage ?? "请求失败", request.errorCode);
        const issue = providerIssue(request.errorMessage) || `LLM 不可用（${request.errorCode ?? "未知"}），`;
        if (
          request.errorCode === "LLM_RESPONSE_INVALID" ||
          request.errorMessage?.includes("413") ||
          request.errorMessage?.includes("内容过长")
        ) {
          ops.pushMessage("agent", `${providerIssue(request.errorMessage) || "模型回复不完整。"}未执行任何操作。`);
          ops.returnToIdle("模型响应不可执行");
          return;
        }
        ops.pushMessage("agent", `${issue}已降级为离线模板继续处理。`);
      }
      if (skill) await turn.runSkill(skill);
      else await turn.runDeterministic(trimmed);
    } catch {
      if (epoch !== generation) return;
      error.value = "AGENT_TOOL_FAILED";
      ops.logStage("error", "本轮执行中断");
      ops.pushMessage("agent", "本轮执行中断，请检查当前音频和参数后重试。");
    } finally {
      if (epoch === generation) {
        waiting = null;
        busy.value = false;
        progress.value = null;
      }
    }
  };

  /**
   * 确认执行（confirm 模式）。
   */
  const approve = async (): Promise<void> => {
    const request = pending.value;
    if (!request) {
      return;
    }
    if (scope() !== pendingScope) {
      expire();
      return;
    }
    ops.audit("apply", "用户确认直接执行", null);
    pending.value = null;
    const generation = epoch;
    try {
      const outcome = await runner.execute(request.goal, request.patch);
      if (generation === epoch && request.dialogue && outcome && outcome.stopped !== "cancelled" && !error.value) {
        const { owner, user, reply } = request.dialogue;
        dialogue.remember(owner, user, reply, outcome.transactions.at(-1));
      }
    } finally {
      if (generation === epoch) progress.value = null;
    }
  };

  /**
   * 拒绝执行（confirm 模式）。
   */
  const reject = (): void => {
    if (!pending.value) {
      return;
    }
    ops.audit("reject", "用户拒绝直接执行", null);
    pending.value = null;
    ops.pushMessage("agent", "已拒绝本次参数调整，未修改任何参数。");
    // 文档 11.3：用户取消必须回到 idle，避免会话阶段停在 proposing。
    ops.returnToIdle("拒绝参数调整");
  };

  /**
   * 先消费确认再调用宿主，防止双击重复导出。
   *
   * @param token 令牌
   */
  const approveDestructive = async (token: string): Promise<void> => {
    if (busy.value) return;
    const request = approvals.value.find((entry) => entry.token === token);
    if (!request || !isApprovalActive(request, Date.now())) {
      error.value = "AGENT_APPROVAL_REQUIRED";
      ops.pushMessage("agent", "该确认已过期或已使用，请重新发起请求。");
      return;
    }
    if (approvalScopes.get(token) !== scope()) {
      expire();
      return;
    }
    const generation = epoch;
    clearPendingCards();
    approvals.value = approvals.value.map((entry) =>
      entry.token === token ? { ...entry, consumed: true, decision: "approved" } : entry,
    );
    session.value = addApproval(session.value, { token, tool: request.tool, approved: true });
    ops.audit("confirm", `确认破坏性操作 ${request.tool}（${request.argsHash}）`, null);
    if (canTransition(machine.stage, "applying_destructive")) {
      ops.logStage("applying_destructive", "执行已确认的破坏性操作");
    }
    busy.value = true;
    update("applying_destructive", "正在发起导出");
    try {
      const trace = await executeApprovedTool(request, deps.exportAudio);
      if (generation !== epoch) return;
      ops.recordTool(trace);
      error.value = trace.errorCode;
      if (!trace.ok) {
        ops.pushMessage("agent", `破坏性操作失败：${trace.resultSummary}。未重复消费令牌。`);
        ops.logStage("error", trace.resultSummary);
        return;
      }
      ops.logStage("verifying_destructive", "检查宿主导出结果");
      ops.pushMessage("agent", `${trace.resultSummary}。`);
      ops.logStage("done", "导出请求已提交");
    } finally {
      if (generation === epoch) {
        busy.value = false;
        progress.value = null;
      }
    }
  };

  /**
   * 拒绝破坏性操作：无副作用。
   *
   * @param token 令牌
   */
  const rejectDestructive = (token: string): void => {
    const request = approvals.value.find((entry) => entry.token === token);
    if (!request || request.consumed) {
      return;
    }
    clearPendingCards();
    approvals.value = approvals.value.map((entry) =>
      entry.token === token ? { ...entry, consumed: true, decision: "rejected" } : entry,
    );
    session.value = addApproval(session.value, { token, tool: request.tool, approved: false });
    ops.audit("reject", `拒绝破坏性操作 ${request.tool}`, null);
    ops.pushMessage("agent", `已拒绝 ${request.tool}，未写入任何文件。`);
    if (canTransition(machine.stage, "idle")) {
      ops.logStage("idle", "拒绝破坏性操作");
    }
  };

  /**
   * 停止执行。
   */
  const stop = (): void => {
    const planning = !!waiting;
    interrupt();
    runner.stop();
    ops.audit("stop", "用户停止执行", null);
    if (canTransition(machine.stage, "error")) {
      ops.logStage("error", "用户停止");
      ops.logStage("idle", "停止后回到空闲");
    }
    ops.pushMessage("agent", planning ? "已停止等待，不会应用迟到的建议。" : "已停止当前执行，保留已有结果。");
  };

  /**
   * 切换执行权限模式。
   *
   * @param next 模式
   */
  const setMode = (next: AgentExecutionMode): void => {
    session.value = setExecutionMode(session.value, next);
    ops.audit("mode", next === "confirm" ? "切换为执行前确认" : "切换为自动执行", null);
  };

  /**
   * 清空会话消息与记录。
   */
  const clear = (): void => {
    dialogue.reset();
    interrupt();
    runner.stop(true);
    approvalScopes.clear();
    if (machine.stage !== "idle") {
      if (!canTransition(machine.stage, "idle")) ops.logStage("error", "结束旧会话");
      ops.logStage("idle", "重置会话");
    }
    const currentMode = session.value.executionMode;
    session.value = createSession(deps.getParams());
    session.value = setExecutionMode(session.value, currentMode);
    lastEvaluation.value = null;
    goal.value = null;
    pending.value = null;
    error.value = null;
    toolCards.value = [];
    approvals.value = [];
    turns = 0;
    turn.resetClarification();
    mode.value = deps.gateway?.enabled ? "configured" : "offline";
  };

  return {
    session,
    progress,
    busy,
    error,
    goal,
    lastEvaluation,
    pending,
    transactions,
    executionMode,
    mode,
    toolCards,
    approvals,
    submit,
    approve,
    reject,
    approveDestructive,
    rejectDestructive,
    undo: (id) => {
      if (!busy.value) undo(id);
    },
    stop,
    setExecutionMode: setMode,
    clear,
  };
}
