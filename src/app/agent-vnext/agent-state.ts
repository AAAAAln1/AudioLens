import { computed, ref } from "vue";
import { addAudit, addToolTrace, appendMessage, createSession, setStage } from "../../core/agent/session";
import { createStateMachine } from "../../core/agent/state-machine";
import type {
  AgentEvaluation,
  AgentExecutionMode,
  AgentGoalSpec,
  AgentSession,
  AgentToolTrace,
  AgentTransaction,
} from "../../core/agent/types";
import type { LockSet } from "../../core/agent/vnext/locks";
import { type PreferenceGrid, type StudioDirectionId } from "../../core/agent/vnext/preference-directions";
import { type PreferenceRecord } from "../../core/agent/vnext/preference-records";
import { createPreferenceStore, type PreferenceStore } from "../../core/agent/vnext/preference-store";
import { type PreferenceState } from "../../core/agent/vnext/preferences";
import { type AgentApprovalRequest } from "../agent-approval";
import type { AgentDeps, AgentPendingRequest, AgentToolCard } from "../agent-types";
import type { CommitExpectation } from "../studio-commit";
import { type TurnConstraints } from "./local-rules";
import { type StudioRoundInfo } from "./studio-tools";
import { type MemoryCardView, type PreferenceNotice, type StudioRoundView } from "./studio-views";
const EMPTY_LOCKS: LockSet = { keys: {}, directions: [], descriptions: [] };

function mergeConstraints(prev: TurnConstraints, next: TurnConstraints): TurnConstraints {
  const keys: Record<string, import("../../core/agent/vnext/locks").LockSpec> = { ...prev.locks.keys };
  for (const [key, spec] of Object.entries(next.locks.keys)) {
    const existing = keys[key];
    if (!existing) keys[key] = spec;
    else if (spec.bands || existing.bands) {
      const bands = [...new Set([...(existing.bands ?? []), ...(spec.bands ?? [])])].sort((a, b) => a - b);
      keys[key] = { ...existing, ...spec, bands };
    } else if (spec.exact !== undefined) keys[key] = spec;
  }
  return {
    locks: {
      keys,
      directions: [...new Set([...prev.locks.directions, ...next.locks.directions])],
      descriptions: [...new Set([...prev.locks.descriptions, ...next.locks.descriptions])],
    },
    protectTail: prev.protectTail || next.protectTail,
    blockedDirections: [...new Set([...prev.blockedDirections, ...next.blockedDirections])],
    readOnly: prev.readOnly || next.readOnly,
    ignorePreferences: prev.ignorePreferences || next.ignorePreferences,
    neutralRestart: prev.neutralRestart || next.neutralRestart,
  };
}
function mapHintDirectionToDirectionId(direction: string): StudioDirectionId | null {
  if (["noise", "sibilance", "space", "transient", "clarity", "warmth", "comfort"].includes(direction)) {
    return direction as StudioDirectionId;
  }
  if (direction === "high_tone") return "comfort";
  if (direction === "voice_position") return "clarity";
  return null;
}
export function createAgentState(deps: AgentDeps) {
  const task = {
    turns: 0,
    turnIndex: 0,
    runSeq: 0,
    activeAssistantTurn: null as number | null,
    assistantText: "",
    activeConstraints: {
      locks: EMPTY_LOCKS,
      protectTail: false,
      blockedDirections: [],
      readOnly: false,
      ignorePreferences: false,
      neutralRestart: false,
    } as TurnConstraints,
    committing: false,
    commitController: null as AbortController | null,
    requestText: "",
    recentTurns: [] as string[],
    generation: 0,
    legacySteps: [] as readonly import("../../core/agent/types").AgentPlanStep[],
    clearing: false,
    suppressScopeWatch: false,
    approvalScopes: new Map<string, string>(),
    localPending: null as {
      readonly directionId: StudioDirectionId | null;
      readonly grid: PreferenceGrid | null;
      readonly pointIndices: readonly number[];
      readonly preferenceUsed: readonly string[];
      readonly singleReason: string | null;
    } | null,
    activeClipExplicit: null as { start: number; end: number } | null,
    waveform: null as { startSample: number; endSample: number } | null,
    lastPlayedId: null as string | null,
    lastCommittedTxn: null as string | null,
    consecutiveInaudible: 0,
    roundSeq: 0,
    currentRoundNumber: 0,
  };
  // 发送或补充时拍下选区。运行中单纯移动鼠标不改变已经发出的请求。
  function captureTarget(explicit: typeof task.activeClipExplicit | undefined) {
    const raw = deps.getSelection?.();
    const moved = raw?.startSample !== task.waveform?.startSample || raw?.endSample !== task.waveform?.endSample;
    // 显式秒数只属于当前请求；下一轮没有再次指定时，回到当前波形选区。
    const next = explicit ?? null;
    const changed =
      moved || next?.start !== task.activeClipExplicit?.start || next?.end !== task.activeClipExplicit?.end;
    task.waveform = raw ? { ...raw } : null;
    task.activeClipExplicit = next;
    return changed;
  }

  function targetSnapshot() {
    const measurement = deps.getMeasurement?.();
    if (!measurement) return null;
    const { sampleRate, samplesPerChannel } = measurement;
    const selection = task.waveform;
    const range = task.activeClipExplicit ?? (selection && { start: selection.startSample, end: selection.endSample });
    if (!range || range.start < 0 || range.end > samplesPerChannel || range.end < range.start) return null;
    const source = task.activeClipExplicit
      ? "explicit"
      : range.end === range.start
        ? "playhead"
        : "workbench_selection";
    return {
      source,
      startSample: range.start,
      endSample: range.end,
      sampleRate,
      startSec: range.start / sampleRate,
      endSec: range.end / sampleRate,
      durationSec: (range.end - range.start) / sampleRate,
    };
  }
  const session = ref<AgentSession>(createSession(deps.getParams()));
  const busy = ref(false);
  const progress = ref<import("../agent-types").AgentProgress | null>(null);
  const error = ref<string | null>(null);
  const goal = ref<AgentGoalSpec | null>(null);
  const lastEvaluation = ref<AgentEvaluation | null>(null);
  const pending = ref<AgentPendingRequest | null>(null);
  const mode = ref<import("../agent-types").AgentLlmMode>(deps.gateway?.enabled ? "configured" : "offline");
  const toolCards = ref<readonly AgentToolCard[]>([]);
  const approvals = ref<readonly AgentApprovalRequest[]>([]);
  const machine = createStateMachine();
  const transactions = computed<readonly AgentTransaction[]>(() => session.value.transactions);
  const executionMode = computed<AgentExecutionMode>(() => session.value.executionMode);

  // vNext 状态
  const runState = ref<import("../../core/agent/vnext/events").RunState>("idle");
  const queue = ref<readonly string[]>([]);
  const rounds = ref<readonly StudioRoundView[]>([]);
  const memoryCard = ref<MemoryCardView | null>(null);
  const lastSavedPreference = ref<{ readonly recordId: string; readonly summary: string } | null>(null);
  const preferenceNotice = ref<PreferenceNotice | null>(null);
  const preferencesDisabled = ref(false);
  const displayPrefs = ref<{
    readonly detail: "concise" | "standard" | "technical";
    readonly blindLabels: "on" | "off";
    readonly detailOverridden: boolean;
  }>({ detail: "standard", blindLabels: "off", detailOverridden: false });
  const interactionOverride = ref<"concise" | "technical" | null>(null);

  const store: PreferenceStore = createPreferenceStore(deps.preferenceStorage, {
    now: () => now(),
    nextId: () => nextId(),
  });
  const savedPreferences = ref<readonly PreferenceRecord[]>(store.list());

  const committedTokens = new Set<string>();
  const listened = new Map<string, number>();
  const roundMeta = new Map<
    string,
    {
      readonly info: StudioRoundInfo;
      readonly grid: PreferenceGrid | null;
      readonly directionId: string | null;
      readonly pointByRef: Map<string, number>;
      expectation: CommitExpectation | null;
      referenceBefore: number | null;
      readonly preferenceUsed: readonly string[];
      readonly singleReason: string | null;
    }
  >();
  const directionRuntimes = new Map<string, { grid: PreferenceGrid; state: PreferenceState }>();

  const actualLoudnessRounds = new Set<string>();

  const now = (): string => (deps.now ? deps.now() : new Date().toISOString());
  const nextId = (): string =>
    deps.nextId ? deps.nextId() : `txn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const scope = (): string => deps.getScope?.() ?? "";
  const sourceVersion = (): string => deps.getSourceVersion?.() ?? scope();
  const gatewayEnabled = (): boolean => Boolean(deps.gateway?.enabled);

  function pushMessage(role: "user" | "agent", text: string): number {
    task.turnIndex += 1;
    session.value = appendMessage(session.value, { role, text, turnIndex: task.turnIndex });
    return task.turnIndex;
  }

  function setAssistantText(index: number | null, text: string): void {
    if (index === null) return;
    task.turnIndex = Math.max(task.turnIndex, index);
    session.value = {
      ...session.value,
      messages: session.value.messages.map((message) => (message.turnIndex === index ? { ...message, text } : message)),
    };
    if (index === task.activeAssistantTurn) task.assistantText = text;
  }

  function say(text: string): void {
    pushMessage("agent", text);
  }

  function updateRound(roundId: string, patch: Partial<StudioRoundView>): void {
    rounds.value = rounds.value.map((round) => (round.roundId === roundId ? { ...round, ...patch } : round));
  }

  function getRound(roundId: string): StudioRoundView | null {
    return rounds.value.find((round) => round.roundId === roundId) ?? null;
  }

  const activeRound = computed<StudioRoundView | null>(() => {
    const list = rounds.value;
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const round = list[index]!;
      if (round.active && !round.stale && round.commitState !== "committed") return round;
    }
    return null;
  });

  function updateProgress(stage: string, label: string, attempt = 1, resetTimer = false): void {
    progress.value = {
      stage,
      label,
      attempt,
      startedAt: resetTimer || !progress.value ? Date.now() : progress.value.startedAt,
    };
  }

  function refreshSaved(): void {
    savedPreferences.value = store.list();
    refreshDisplayPrefs();
  }

  function refreshDisplayPrefs(): void {
    const detail = store.readInteraction<"concise" | "standard" | "technical">("detail", "standard");
    const blindLabels = store.readInteraction<"on" | "off">("blindLabels", "off");
    displayPrefs.value = {
      detail:
        interactionOverride.value ?? (["concise", "standard", "technical"].includes(detail) ? detail : "standard"),
      blindLabels: blindLabels === "on" ? "on" : "off",
      detailOverridden: interactionOverride.value !== null,
    };
  }

  function audit(
    action: import("../../core/agent/types").AgentAuditAction,
    detail: string,
    transactionId: string | null,
  ): void {
    session.value = addAudit(session.value, {
      id: `audit-${Date.now().toString(36)}`,
      timestamp: now(),
      actor: "agent",
      action,
      detail,
      transactionId,
    });
  }

  function recordTool(trace: AgentToolTrace & { stepId: string; durationMs: number }): void {
    session.value = addToolTrace(session.value, trace);
    addCard(trace.tool, trace.ok ? "ok" : "failed", trace.argsSummary, trace.resultSummary, trace.errorCode);
  }

  function addCard(
    tool: string,
    status: AgentToolCard["status"],
    argsSummary: string,
    resultSummary: string,
    errorCode: string | null = null,
    id?: string,
  ): void {
    const seq = id ?? `card-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const card: AgentToolCard = { id: seq, tool, status, argsSummary, resultSummary, errorCode };
    const existing = toolCards.value.findIndex((entry) => entry.id === seq);
    toolCards.value =
      existing >= 0
        ? toolCards.value.map((entry, index) => (index === existing ? card : entry))
        : [...toolCards.value.slice(-11), card];
  }

  function stage(to: import("../../core/agent/types").AgentStage, reason: string): void {
    if (to === machine.stage) return;
    try {
      machine.transition(to, reason, task.turnIndex);
      const record = machine.log[machine.log.length - 1];
      if (record) session.value = setStage(session.value, machine.stage, record);
    } catch {
      // 阶段仅用于兼容旧展示；非法转移不阻断 vNext 调度。
    }
  }

  return {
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
    store,
    savedPreferences,
    committedTokens,
    listened,
    roundMeta,
    directionRuntimes,
    actualLoudnessRounds,
    now,
    scope,
    sourceVersion,
    gatewayEnabled,
    pushMessage,
    setAssistantText,
    say,
    updateRound,
    getRound,
    activeRound,
    captureTarget,
    targetSnapshot,
    updateProgress,
    refreshSaved,
    refreshDisplayPrefs,
    audit,
    recordTool,
    addCard,
    stage,
    deps,
    task,
    EMPTY_LOCKS,
    mapHintDirectionToDirectionId,
    mergeConstraints,
  };
}
export type AgentState = ReturnType<typeof createAgentState>;
