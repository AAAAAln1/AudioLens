import { paramsFingerprint } from "../../core/agent/vnext/candidates";
import { mergeEffectiveChecked } from "../../core/agent/vnext/param-merge";
import {
  buildDirectionGrid,
  type PreferenceGrid,
  type StudioDirectionId,
} from "../../core/agent/vnext/preference-directions";
import { createPreferenceState, type PreferenceState } from "../../core/agent/vnext/preferences";
import { createApprovalRequest, createApprovalToken, type AgentApprovalRequest } from "../agent-approval";
import type { CommitExpectation } from "../studio-commit";
import type { AgentState } from "./agent-state";
import { type HostApprovalInput, type StudioRoundInfo } from "./studio-tools";
import { buildRoundView, directionLabel, inferDirectionFromChanges } from "./studio-views";

export function createAgentRounds({
  approvals,
  rounds,
  savedPreferences,
  preferenceNotice,
  roundMeta,
  directionRuntimes,
  scope,
  addCard,
  stage,
  deps,
  task,
}: AgentState) {
  function preferenceRuntimeFor(grid: PreferenceGrid): { grid: PreferenceGrid; state: PreferenceState } {
    const existing = directionRuntimes.get(grid.directionId);
    if (existing && existing.grid.id === grid.id) return existing;
    // 同方向语义版本与尺度相容的已保存分布：0.75 中性 + 0.25 已保存，仅初始化一次。
    const hint = preferenceNotice.value?.hints.find(
      (entry) => entry.direction === grid.directionId && !entry.crossMode,
    );
    const record = savedPreferences.value.find(
      (entry) => entry.id === hint?.recordId && entry.revision === hint.revision,
    );
    const saved = record?.kind === "taste" && record.dimension === grid.directionId ? record.distribution : null;
    const state = createPreferenceState(grid, { saved });
    const runtime = { grid, state };
    directionRuntimes.set(grid.directionId, runtime);
    return runtime;
  }

  function attachModelRoundDirection(meta: NonNullable<ReturnType<typeof roundMeta.get>>): {
    directionId: string | null;
    grid: PreferenceGrid | null;
    pointByRef: Map<string, number>;
  } {
    const ready = meta.info.candidates.filter((candidate) => candidate.summary.status === "ready");
    if (ready.length < 1) return { directionId: null, grid: null, pointByRef: new Map() };
    const inferred = inferDirectionFromChanges(ready[0]!.summary.effectiveChanges);
    if (
      !inferred ||
      !ready.every((candidate) => inferDirectionFromChanges(candidate.summary.effectiveChanges) === inferred)
    ) {
      return { directionId: null, grid: null, pointByRef: new Map() };
    }
    const measurement = meta.info.clip.measurement;
    const grid = buildDirectionGrid(inferred as StudioDirectionId, { base: meta.info.base.params, measurement });
    const pointByRef = new Map<string, number>();
    for (const candidate of ready) {
      for (const point of grid.points) {
        const merged = mergeEffectiveChecked(meta.info.base.params, point.patch, deps.chain);
        if (merged.ok && paramsFingerprint(merged.state) === candidate.summary.paramsFingerprint) {
          pointByRef.set(candidate.summary.id, point.index);
          break;
        }
      }
    }
    if (pointByRef.size === 0) return { directionId: null, grid: null, pointByRef };
    return { directionId: inferred, grid, pointByRef };
  }

  function handleRound(info: StudioRoundInfo): void {
    const pendingLocal = task.localPending;
    task.localPending = null;
    task.roundSeq += 1;
    task.currentRoundNumber = task.roundSeq;
    // 旧卡失去生效权限，但保留回听。
    rounds.value = rounds.value.map((round) => ({ ...round, active: false, canCommit: false, stale: true }));
    let grid: PreferenceGrid | null = pendingLocal?.grid ?? null;
    let directionId: string | null = pendingLocal?.directionId ?? null;
    let pointByRef = new Map<string, number>();
    if (pendingLocal && pendingLocal.pointIndices.length > 0) {
      info.candidates.forEach((candidate, index) => {
        const point = pendingLocal.pointIndices[index];
        if (point !== undefined) pointByRef.set(candidate.summary.id, point);
      });
    }
    if (!pendingLocal || directionId === null) {
      const inferred = attachModelRoundDirection({
        info,
        grid: null,
        directionId: null,
        pointByRef: new Map(),
        expectation: expectationNow(),
        referenceBefore: null,
        preferenceUsed: [],
        singleReason: null,
      });
      if (inferred.grid) {
        grid = inferred.grid;
        directionId = inferred.directionId;
        pointByRef = inferred.pointByRef;
      }
    }
    const orderedIds = info.candidates.map((candidate) => candidate.summary.id);
    const preferenceUsed = pendingLocal?.preferenceUsed ?? [];
    const view = buildRoundView({
      info,
      messageId: "",
      roundNumber: task.currentRoundNumber,
      orderedIds,
      directionId,
      directionLabel: directionId ? directionLabel(directionId) : null,
      singleVersionReason: pendingLocal?.singleReason ?? null,
      preferenceUsed,
    });
    const runtime = directionId && grid ? directionRuntimes.get(directionId) : undefined;
    roundMeta.set(info.roundId, {
      info,
      grid,
      directionId,
      pointByRef,
      expectation: expectationNow(),
      referenceBefore: runtime?.state.reference ?? null,
      preferenceUsed,
      singleReason: pendingLocal?.singleReason ?? null,
    });
    rounds.value = [
      ...rounds.value,
      { ...view, active: true, canCommit: view.candidates.some((candidate) => candidate.status === "ready") },
    ];
  }

  function expectationNow(): CommitExpectation | null {
    try {
      const expected = deps.getCommitExpectation?.();
      if (expected) return expected;
      const identity = scope();
      if (!identity) return null;
      const parts = identity.split("/").map((entry) => Number(entry));
      if (parts.length < 3 || parts.some((entry) => !Number.isFinite(entry))) return null;
      return {
        sessionId: parts[0]!,
        paramsRevision: parts[1]!,
        resultId: parts[2]!,
        sourceVersion: identity,
      };
    } catch {
      return null;
    }
  }

  function createHostApproval(input: HostApprovalInput): { token: string } | null {
    const token = createApprovalToken(deps.randomToken);
    const approval: AgentApprovalRequest = {
      ...createApprovalRequest(input.tool, input.args, input.summary, Date.now(), token),
      stepId: input.stepId,
    };
    approvals.value = [...approvals.value, approval];
    task.approvalScopes.set(token, scope());
    addCard(input.tool, "pending", input.summary, "等待你确认", "AGENT_APPROVAL_REQUIRED", token);
    stage("awaiting_approval", "等待人工确认");
    return { token };
  }

  return { preferenceRuntimeFor, handleRound, expectationNow, createHostApproval };
}
export type AgentRounds = ReturnType<typeof createAgentRounds>;
