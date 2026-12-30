import { type StudioDirectionId } from "../../core/agent/vnext/preference-directions";
import {
  applyPreferenceEvent,
  explicitChallenger,
  isValidPairVote,
  selectNextChallenger,
  suggestWiderSpacing,
} from "../../core/agent/vnext/preferences";
import type { AgentRounds } from "./agent-rounds";
import type { AgentRuntime } from "./agent-runtime";
import type { AgentState } from "./agent-state";
import { type StudioRoundView } from "./studio-views";

export function createAgentSelection(
  {
    error,
    listened,
    roundMeta,
    directionRuntimes,
    actualLoudnessRounds,
    setAssistantText,
    say,
    updateRound,
    getRound,
    activeRound,
    captureTarget,
    task,
  }: AgentState,
  { preferenceRuntimeFor }: AgentRounds,
  { dispatch, toolPort }: AgentRuntime,
) {
  function slotOf(round: StudioRoundView, candidateId: string | null): number | null {
    if (!candidateId) return null;
    const index = round.orderedIds.indexOf(candidateId);
    return index >= 0 ? index + 1 : null;
  }

  function selectCandidateInternal(roundId: string, candidateId: string): void {
    const view = getRound(roundId);
    const meta = roundMeta.get(roundId);
    if (!view || !meta) return;
    if (!view.active || view.stale || view.rejected) return;
    const candidate = view.candidates.find((entry) => entry.id === candidateId && entry.status === "ready");
    if (!candidate) return;
    const previousSelected = view.selectedId;
    if (previousSelected === candidateId && view.voteId !== null) return;
    let voteId: string | null = null;
    if (meta.directionId && meta.grid && meta.pointByRef.size > 0) {
      const runtime = preferenceRuntimeFor(meta.grid);
      let state = runtime.state;
      const winnerPoint = meta.pointByRef.get(candidateId);
      const other = view.candidates.find((entry) => entry.id !== candidateId && entry.status === "ready");
      const loserPoint = other ? meta.pointByRef.get(other.id) : undefined;
      if (view.voteId !== null) {
        // 改选先撤旧票。
        state = applyPreferenceEvent(state, meta.grid, { type: "withdraw", roundId });
      }
      if (winnerPoint !== undefined) {
        state = applyPreferenceEvent(state, meta.grid, { type: "reference", point: winnerPoint });
        if (loserPoint !== undefined && other && winnerPoint !== loserPoint) {
          const audibleSeconds = view.clipSeconds;
          const listenedRight = listened.get(candidateId) ?? 0;
          const listenedLeft = listened.get(other.id) ?? 0;
          const valid =
            view.comparison &&
            view.equalLoudnessGroup &&
            !actualLoudnessRounds.has(roundId) &&
            isValidPairVote({
              audibleSeconds,
              leftSeconds: listenedLeft,
              rightSeconds: listenedRight,
              matchedGroup: true,
              sameClip: true,
              sameAxis: true,
            });
          if (valid) {
            const id = `${roundId}:${candidateId}`;
            state = applyPreferenceEvent(state, meta.grid, {
              type: "vote",
              vote: { id, roundId, winner: winnerPoint, loser: loserPoint, at: Date.now() },
            });
            voteId = id;
          }
        }
      }
      runtime.state = state;
      directionRuntimes.set(meta.grid.directionId, runtime);
    }
    updateRound(roundId, { selectedId: candidateId, voteId });
  }

  function withdrawSelectionInternal(roundId: string): void {
    const view = getRound(roundId);
    const meta = roundMeta.get(roundId);
    if (!view || !meta) return;
    if (meta.directionId && meta.grid) {
      const runtime = preferenceRuntimeFor(meta.grid);
      let state = runtime.state;
      state = applyPreferenceEvent(state, meta.grid, { type: "withdraw", roundId });
      const before = meta.referenceBefore;
      if (before !== null) {
        state = applyPreferenceEvent(state, meta.grid, { type: "reference", point: before });
      }
      runtime.state = state;
      directionRuntimes.set(meta.grid.directionId, runtime);
    }
    updateRound(roundId, { selectedId: null, voteId: null });
  }

  function currentRoundPoint(
    meta: NonNullable<ReturnType<typeof roundMeta.get>>,
    view: StudioRoundView,
  ): number | null {
    if (meta.pointByRef.size === 0) return null;
    const preferred = view.selectedId ?? task.lastPlayedId;
    if (preferred && meta.pointByRef.has(preferred)) return meta.pointByRef.get(preferred)!;
    for (const id of view.orderedIds) {
      if (meta.pointByRef.has(id)) return meta.pointByRef.get(id)!;
    }
    return null;
  }

  async function continueRound(requested: "explore" | "lighter" | "stronger" | "half"): Promise<boolean> {
    const view = activeRound.value;
    if (!view) return false;
    const meta = roundMeta.get(view.roundId);
    if (!meta || !meta.directionId || !meta.grid) return false;
    const grid = meta.grid;
    const runtime = preferenceRuntimeFor(grid);
    let state = runtime.state;
    const refPoint = currentRoundPoint(meta, view);
    if (refPoint === null) return false;
    // 若未显式选中，把正在听的版本作为当前参照。
    if (state.reference === null) {
      state = applyPreferenceEvent(state, grid, { type: "reference", point: refPoint });
    }
    let challenger: number | null;
    if (requested === "explore") {
      // 若刚选了其中一版，该版本已是参照。
      challenger = selectNextChallenger(grid, state);
    } else {
      challenger = explicitChallenger(grid, refPoint, requested, {
        baseValue: grid.points[0]?.value ?? 0,
        rejected: state.rejected,
      });
    }
    runtime.state = state;
    directionRuntimes.set(grid.directionId, runtime);
    if (challenger === null || challenger === refPoint) {
      say(
        requested === "explore"
          ? "当前方向没有新的可比点了；可以换个方向，或选择“就用这版”。"
          : "按当前步长已经到边界，没有更合适的下一档了。",
      );
      return true;
    }
    const refPatch = { ...grid.points[refPoint]!.patch } as Record<string, unknown>;
    const challengerPatch = { ...grid.points[challenger]!.patch } as Record<string, unknown>;
    const pointIndices = [refPoint, challenger];
    const modeLabel =
      requested === "lighter"
        ? "更轻一点"
        : requested === "stronger"
          ? "更强一点"
          : requested === "half"
            ? "把改动减半"
            : "继续细调";
    const reply = `保留上一版作参照，按「${grid.label}」${modeLabel}再试一版。`;
    task.localPending = {
      directionId: grid.directionId as StudioDirectionId,
      grid,
      pointIndices,
      preferenceUsed: [],
      singleReason: null,
    };
    const previousAssistant = task.activeAssistantTurn;
    task.assistantText = "";
    setAssistantText(previousAssistant, reply);
    if (captureTarget(undefined)) {
      toolPort.reset();
      dispatch.touchFacts();
    }
    const outcome = await dispatch.submit(reply, {
      local: {
        reply,
        steps: [
          {
            tool: "render_preview",
            args: { variants: [{ params: refPatch }, { params: challengerPatch }], present: true },
          },
        ],
      },
    });
    task.localPending = null;
    if (outcome.terminal === "failed" && outcome.errorCode) {
      error.value = outcome.errorCode;
      setAssistantText(previousAssistant, "下一轮试听没有生成成功，已保留当前版本。");
    }
    return true;
  }

  async function rejectRoundInternal(roundId: string, reason: "none" | "inaudible" | "original_better"): Promise<void> {
    const view = getRound(roundId);
    const meta = roundMeta.get(roundId);
    if (!view || !meta) {
      say("当前没有可评价的试听版本。");
      return;
    }
    // 撤回本轮的投票/选择。
    if (meta.directionId && meta.grid) {
      const runtime = preferenceRuntimeFor(meta.grid);
      let state = runtime.state;
      if (view.voteId !== null) state = applyPreferenceEvent(state, meta.grid, { type: "withdraw", roundId });
      const points = [...meta.pointByRef.values()];
      if (reason === "none" || reason === "original_better") {
        const rejectPoints = points.filter((point) => point !== meta.referenceBefore);
        if (rejectPoints.length > 0) {
          state = applyPreferenceEvent(state, meta.grid, {
            type: "reject",
            roundId: `${roundId}:reject`,
            points: rejectPoints,
          });
        }
        if (meta.referenceBefore !== null) {
          state = applyPreferenceEvent(state, meta.grid, { type: "reference", point: meta.referenceBefore });
        }
      }
      runtime.state = state;
      directionRuntimes.set(meta.grid.directionId, runtime);
    }
    updateRound(roundId, {
      selectedId: reason === "original_better" ? null : view.selectedId,
      voteId: null,
      rejected: reason !== "inaudible",
      inaudible: reason === "inaudible",
      canCommit: false,
      active: false,
      stale: true,
    });
    if (reason === "none") {
      task.consecutiveInaudible = 0;
      say("已保留进入本轮前最后认可的版本，本轮挑战不再作为最终方案。想怎么调？可以轻一点、重一点或换方向。");
      return;
    }
    if (reason === "inaudible") {
      task.consecutiveInaudible += 1;
      const meta2 = roundMeta.get(roundId);
      const grid = meta2?.grid ?? null;
      if (grid && task.consecutiveInaudible === 1 && meta2 && meta2.directionId) {
        const runtime = preferenceRuntimeFor(grid);
        const refPoint = currentRoundPoint(meta2, view) ?? runtime.state.reference;
        if (refPoint !== null) {
          if (runtime.state.reference !== refPoint) {
            runtime.state = applyPreferenceEvent(runtime.state, grid, { type: "reference", point: refPoint });
          }
          const otherPoints = [...meta2.pointByRef.values()].filter((point) => point !== refPoint);
          const gap =
            otherPoints.length > 0
              ? Math.abs((grid.points[refPoint]?.u ?? 0) - (grid.points[otherPoints[0]!]?.u ?? 0))
              : 0.5;
          const wider = suggestWiderSpacing(grid, runtime.state, gap);
          if (wider !== null) {
            runtime.state = runtime.state;
            directionRuntimes.set(grid.directionId, runtime);
            const reply = "两版差别较小，我把同一方向的间隔拉大一点再试；如果仍听不出，我再停下来和你确认。";
            task.localPending = {
              directionId: grid.directionId as StudioDirectionId,
              grid,
              pointIndices: [refPoint, wider],
              preferenceUsed: [],
              singleReason: null,
            };
            setAssistantText(task.activeAssistantTurn, reply);
            await dispatch.submit(reply, {
              local: {
                reply,
                steps: [
                  {
                    tool: "render_preview",
                    args: {
                      variants: [
                        { params: { ...grid.points[refPoint]!.patch } },
                        { params: { ...grid.points[wider]!.patch } },
                      ],
                      present: true,
                    },
                  },
                ],
              },
            });
            task.localPending = null;
            return;
          }
        }
      }
      task.consecutiveInaudible = 0;
      say("听不出区别时不推断你喜欢哪版。已暂停在这组对比：可以换一段、换个方向，或点“听实际音量”确认是否是响度差异。");
      return;
    }
    task.consecutiveInaudible = 0;
    say("已保留原来的版本。说明：原声是未处理的输入，“本轮调前”是当前设置的起点；可以结束，或换个方向继续。");
  }

  const recordListening = (id: string, seconds: number): void => {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    listened.set(id, Math.min(600, (listened.get(id) ?? 0) + seconds));
    if (id !== "original") task.lastPlayedId = id;
  };

  const chooseCandidate = (candidateId: string): void => {
    const round = activeRound.value;
    if (!round) return;
    selectCandidateInternal(round.roundId, candidateId);
  };

  const withdrawSelection = (): void => {
    const round = activeRound.value;
    if (!round) return;
    withdrawSelectionInternal(round.roundId);
  };

  const rejectRound = async (reason: "none" | "inaudible" | "original_better"): Promise<void> => {
    const round = activeRound.value;
    if (!round) return;
    await rejectRoundInternal(round.roundId, reason);
  };

  return {
    slotOf,
    selectCandidateInternal,
    withdrawSelectionInternal,
    continueRound,
    rejectRoundInternal,
    recordListening,
    chooseCandidate,
    withdrawSelection,
    rejectRound,
  };
}
export type AgentSelection = ReturnType<typeof createAgentSelection>;
