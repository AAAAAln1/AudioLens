/**
 * Agent 用例 vNext：单循环调度、Studio 隔离试听、本地偏好与明确提交的统一入口。
 *
 * - Protect World Model，放开 Mind Model：模型自主选工具与下一步；宿主只核对事实、权限、预算与资源归属。
 * - Studio 试听完全隔离于全局；只有卡片上的“应用到全曲”按钮会触发唯一写入路径。
 * - 本地控件、补充本轮、稍后再做、停止与偏好保存均不经模型。
 */
import { watch } from "vue";
import { createSession, setExecutionMode as setSessionMode } from "../core/agent/session";
import type { AgentExecutionMode } from "../core/agent/types";
import { currentModel } from "./agent-models";
import type { AgentDeps, UseAgentReturn } from "./agent-types";
import { createAgentCommit } from "./agent-vnext/agent-commit";
import { createAgentInput } from "./agent-vnext/agent-input";
import { createAgentMemory } from "./agent-vnext/agent-memory";
import { createAgentRounds } from "./agent-vnext/agent-rounds";
import { createAgentRuntime } from "./agent-vnext/agent-runtime";
import { createAgentSelection } from "./agent-vnext/agent-selection";
import { createAgentState } from "./agent-vnext/agent-state";
export type { AgentDeps, AgentLlmMode, AgentToolCard, MemoryConfirmResult, UseAgentReturn } from "./agent-types";
/**
 * 创建 Agent 用例。
 *
 * @param deps 宿主依赖
 * @returns Agent 状态与动作
 */
export function useAgent(deps: AgentDeps): UseAgentReturn {
  const state = createAgentState(deps);
  const roundActions = createAgentRounds(state);
  // 出队时重新经过完整输入入口，重新判定只读、音源、预算和本地动作。
  const runtime = createAgentRuntime(
    state,
    roundActions,
    async (text): Promise<void> => {
      state.queue.value = runtime.dispatch.queue;
      await input.submit(text, !deps.getMeasurement?.());
    },
    () => input.replan(),
  );
  const memory = createAgentMemory(state, roundActions, () => {
    runtime.dialogue.reset();
    task.recentTurns.length = 0;
    runtime.dispatch.touchFacts();
    if (runtime.dispatch.state === "running") runtime.dispatch.abort("preference_changed");
  });
  const selection = createAgentSelection(state, roundActions, runtime);
  const commit = createAgentCommit(state, roundActions, runtime);
  const input = createAgentInput(state, runtime, memory, selection, commit);
  const {
    session,
    busy,
    progress,
    error,
    goal,
    lastEvaluation,
    pending,
    mode,
    toolCards,
    approvals,
    transactions,
    executionMode,
    runState,
    queue,
    rounds,
    memoryCard,
    lastSavedPreference,
    preferenceNotice,
    preferencesDisabled,
    displayPrefs,
    interactionOverride,
    savedPreferences,
    committedTokens,
    listened,
    roundMeta,
    directionRuntimes,
    actualLoudnessRounds,
    scope,
    gatewayEnabled,
    say,
    activeRound,
    refreshDisplayPrefs,
    audit,
    task,
    EMPTY_LOCKS,
  } = state;
  const { toolPort, dispatch, roundStateRefresh } = runtime;
  const {
    previewMemory,
    setMemoryDraft,
    confirmMemory,
    previousUndo,
    cancelMemory,
    undoLastSavedPreference,
    deletePreference,
    clearPreferences,
    disablePreferencesForTask,
    allowPreferenceForModel,
    setInteractionPreference,
  } = memory;
  const { continueRound, recordListening, chooseCandidate, withdrawSelection, rejectRound } = selection;
  const { commitCandidate, undoCommitted, approve, reject, approveDestructive, rejectDestructive, undoLegacy } = commit;
  const { submit, steer, followUp, removeQueued } = input;
  const stop = (): void => {
    const wasActive = dispatch.state === "running" || dispatch.state === "settling";
    if (task.commitController) {
      task.commitController.abort();
      return;
    }
    dispatch.abort("user_stopped");
    queue.value = dispatch.queue;
    progress.value = null;
    busy.value = false;
    runState.value = dispatch.state;
    audit("stop", "用户停止执行", null);
    say(wasActive ? "已停止等待，不会应用迟到的建议与草稿；已保留现有结果。" : "当前没有正在进行的请求。");
  };

  const setMode = (next: AgentExecutionMode): void => {
    session.value = setSessionMode(session.value, next);
    audit("mode", next === "confirm" ? "切换为执行前确认" : "切换为自动准备试听", null);
  };

  const clear = (): void => {
    task.commitController?.abort();
    task.generation++;
    task.clearing = true;
    dispatch.invalidate("cleared");
    runtime.dialogue.reset();
    task.recentTurns.length = 0;
    deps.studioPreview?.invalidate();
    dispatch.setAwaiting(false);
    task.clearing = false;
    toolPort.reset();
    roundMeta.clear();
    directionRuntimes.clear();
    committedTokens.clear();
    listened.clear();
    previousUndo.clear();
    task.localPending = null;
    task.activeClipExplicit = null;
    task.waveform = null;
    task.lastPlayedId = null;
    task.lastCommittedTxn = null;
    task.consecutiveInaudible = 0;
    interactionOverride.value = null;
    const currentMode = session.value.executionMode;
    session.value = createSession(deps.getParams());
    session.value = setSessionMode(session.value, currentMode);
    lastEvaluation.value = null;
    goal.value = null;
    pending.value = null;
    error.value = null;
    toolCards.value = [];
    approvals.value = [];
    progress.value = null;
    busy.value = false;
    runState.value = "idle";
    queue.value = [];
    rounds.value = [];
    task.roundSeq = 0;
    task.currentRoundNumber = 0;
    memoryCard.value = null;
    lastSavedPreference.value = null;
    preferenceNotice.value = null;
    preferencesDisabled.value = false;
    task.activeConstraints = {
      locks: EMPTY_LOCKS,
      protectTail: false,
      blockedDirections: [],
      readOnly: false,
      ignorePreferences: false,
      neutralRestart: false,
    };
    task.turns = 0;
    task.turnIndex = 0;
    task.activeAssistantTurn = null;
    task.assistantText = "";
    mode.value = gatewayEnabled() ? "configured" : "offline";
    refreshDisplayPrefs();
  };

  // 身份/源/参数变化：停止试听、取消旧任务与撤销待用许可。
  watch(
    () => scope(),
    (current, previous) => {
      if (task.suppressScopeWatch || current === previous) return;
      const hadRounds = rounds.value.length > 0;
      if (dispatch.state === "running" || dispatch.state === "settling" || dispatch.awaiting) {
        dispatch.invalidate("scope_changed");
      }
      toolPort.reset();
      directionRuntimes.clear();
      committedTokens.clear();
      memoryCard.value = null;
      if (hadRounds) {
        rounds.value = rounds.value.map((round) => ({ ...round, active: false, canCommit: false, stale: true }));
        if (!task.clearing) say("音频或参数已更新，旧试听已标为过期；请按当前设置重新试听。");
      }
      approvals.value = approvals.value.map((entry) =>
        entry.consumed ? entry : { ...entry, consumed: true, decision: "rejected" },
      );
      roundStateRefresh();
    },
    { flush: "sync" },
  );

  // 切换模型：废弃旧网络上下文、提案与审批，不抹除已提交记录。
  watch(
    () =>
      JSON.stringify([
        deps.gateway?.model,
        deps.gateway?.reasoningEffort,
        deps.gateway?.enabled,
        deps.getModelScope?.() ?? currentModel.value ?? null,
      ]),
    (next, previous) => {
      if (next === previous) return;
      dispatch.invalidate("model_changed");
      runtime.dialogue.reset();
      task.recentTurns.length = 0;
      toolPort.reset();
      memoryCard.value = null;
      rounds.value = rounds.value.map((round) => ({ ...round, active: false, canCommit: false, stale: true }));
      roundStateRefresh();
      approvals.value = approvals.value.map((entry) =>
        entry.consumed ? entry : { ...entry, consumed: true, decision: "rejected" },
      );
      preferenceNotice.value = null;
      mode.value = gatewayEnabled() ? "configured" : "offline";
    },
  );

  refreshDisplayPrefs();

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
    undo: undoLegacy,
    stop,
    setExecutionMode: setMode,
    clear,
    runState,
    queue,
    rounds,
    activeRound,
    memoryCard,
    lastSavedPreference,
    savedPreferences,
    preferenceNotice,
    displayPrefs,
    preferencesDisabled,
    steer,
    followUp,
    removeQueued,
    chooseCandidate,
    withdrawSelection,
    continueRound,
    rejectRound,
    recordListening,
    commitCandidate,
    undoCommitted,
    previewMemory,
    setMemoryDraft,
    confirmMemory,
    cancelMemory,
    undoLastSavedPreference,
    deletePreference,
    clearPreferences,
    disablePreferencesForTask,
    allowPreferenceForModel,
    setInteractionPreference,
    setRoundActualLoudness(roundId: string, actual: boolean) {
      if (actual) actualLoudnessRounds.add(roundId);
      else actualLoudnessRounds.delete(roundId);
    },
  };
}
