import { computed, inject, onBeforeUnmount, onMounted, watch } from "vue";
import type { DiagnosisReport } from "../../../core/diagnose/types";
import type { MeasurementResult } from "../../../core/measure/types";
import type { ParamState } from "../../../core/params/types";
import type { ProcessChain } from "../../../core/process/chain-profile";
import type { ProcessResult } from "../../../core/process/types";
import { currentModel } from "../../../app/agent-models";
import { useAgent } from "../../../app/useAgent";
import { AGENT_CONFIG, agentTelemetry } from "../../../app/agent-config";
import { monitorKey } from "../../../app/monitor";
import type { StudioPreviewService } from "../../../app/studio-preview";
import type { CommitExpectation, StudioCommitPort } from "../../../app/studio-commit";
import type { StudioRoundView } from "../../../app/agent-vnext/studio-views";
import type { StatusPillVariant } from "../../primitives/StatusPill.vue";
import { diagnosisLabel, selectionLabel } from "./AgentContextChips.vue";
import { t } from "../../i18n/zh-CN";
import { studioAgent as s } from "../../i18n/catalog/studioAgent";

export interface ChatProps {
  diagnosis?: DiagnosisReport | null;
  measurement?: MeasurementResult | null;
  params: ParamState;
  fileName?: string | null;
  selection?: { readonly startSample: number; readonly endSample: number } | null;
  chain?: ProcessChain;
  preview?: (patch: Record<string, unknown>) => Promise<{ before: MeasurementResult; after: MeasurementResult }>;
  applyParams: (params: ParamState, signal?: AbortSignal) => Promise<ProcessResult>;
  restoreParams: (params: ParamState) => void;
  getResultFingerprint: () => string | null;
  exportAudio?: () => void;
  agentInputHeight?: number;
  loading?: boolean;
  offlineTarget?: string;
  offlineBusy?: boolean;
  offlineDisabled?: boolean;
  offlineBadge?: string;
  offlineActivity?: string;
  previewService?: StudioPreviewService | null;
  commitPort?: StudioCommitPort | null;
  getCommitExpectation?: () => CommitExpectation | null;
  getSourceVersion?: () => string;
  getPurpose?: () => string | null;
  getDeviceKey?: () => string | null;
  canExportResult?: () => boolean;
  panelVisible?: boolean;
}

export function useStudioChat(props: ChatProps, reset: () => void) {
  const identity = inject<import("../../../app/pipeline-types").UsePipelineReturn["identity"] | null>(
    "audioLensIdentity",
    null,
  );
  const monitor = inject(monitorKey, null);
  const mainPlaying = computed(() => Boolean(monitor?.value?.transport.value.playing));
  function pauseMain() {
    const current = monitor?.value;
    if (!current) return false;
    current.controller.pause();
    return !current.transport.value.playing;
  }
  const agent = useAgent({
    getModelScope: () => JSON.stringify(currentModel.value ?? null),
    getConversationScope: () => (identity ? String(identity.sessionId.value) : ""),
    getParamScope: () => (identity ? `${identity.sessionId.value}/${identity.paramsRevision.value}` : ""),
    getScope: () =>
      identity ? [identity.sessionId.value, identity.paramsRevision.value, identity.resultId.value].join("/") : "",
    getParams: () => props.params,
    applyParams: (params, signal) => props.applyParams(params, signal),
    restoreParams: (params) => props.restoreParams(params),
    getResultFingerprint: () => props.getResultFingerprint(),
    getDiagnosis: () => props.diagnosis ?? null,
    getMeasurement: () => props.measurement ?? null,
    getFileName: () => props.fileName ?? null,
    getSelection: () => props.selection ?? null,
    chain: props.chain ?? "product",
    gateway: AGENT_CONFIG,
    onTelemetry: (entry) => agentTelemetry.record(entry),
    ...(props.exportAudio ? { exportAudio: () => props.exportAudio?.() } : {}),
    ...(props.previewService ? { studioPreview: props.previewService } : {}),
    ...(props.commitPort ? { studioCommit: props.commitPort } : {}),
    ...(props.getCommitExpectation ? { getCommitExpectation: props.getCommitExpectation } : {}),
    ...(props.getSourceVersion ? { getSourceVersion: props.getSourceVersion } : {}),
    ...(props.getPurpose ? { getPurpose: props.getPurpose } : {}),
    ...(props.getDeviceKey ? { getDeviceKey: props.getDeviceKey } : {}),
    ...(props.canExportResult ? { canExport: props.canExportResult } : {}),
  });
  const roundRefs = new Map<string, { pauseAudition(): void }>();
  function bindRoundRef(id: string, element: unknown) {
    if (element) roundRefs.set(id, element as { pauseAudition(): void });
    else roundRefs.delete(id);
  }
  function stopAudition(except?: string) {
    for (const [id, handle] of roundRefs) if (id !== except) handle.pauseAudition();
  }
  function audioFor(round: StudioRoundView, id: string) {
    if (id === "original") return props.previewService?.getClipDryPcm(round.clipId) ?? null;
    const handle = props.previewService?.getCandidate(id);
    return handle?.pcm ?? null;
  }
  if (identity) {
    watch(identity.sessionId, reset, { flush: "sync" });
    watch([identity.paramsRevision, identity.resultId], () => stopAudition(), { flush: "sync" });
  }
  watch(
    () => props.panelVisible,
    (visible) => {
      if (!visible) stopAudition();
    },
    { flush: "sync" },
  );
  function hidden() {
    if (document.visibilityState !== "visible") stopAudition();
  }
  onMounted(() => document.addEventListener("visibilitychange", hidden));
  onBeforeUnmount(() => {
    document.removeEventListener("visibilitychange", hidden);
    stopAudition();
    agent.clear();
  });
  const scopeLine = computed(() => {
    const active = agent.activeRound.value;
    const status = active
      ? active.selectedId
        ? s.selected
        : s.audition
      : agent.rounds.value.some((r) => r.appliedToWhole)
        ? s.applied
        : s.idle;
    return [s.studio, status, ...(agent.mode.value === "offline" ? [s.offline] : [])].join(" · ");
  });
  const selectionText = computed(() => selectionLabel(props.selection, props.measurement?.sampleRate));
  const chips = computed(() => {
    const file = props.fileName ?? t("workbench.noFile");
    const count = Object.values(props.params).filter((p) => p.source !== "default").length;
    const items: { key: string; text: string; variant: StatusPillVariant }[] = [
      { key: "file", text: file.length > 22 ? file.slice(0, 10) + "…" + file.slice(-10) : file, variant: "neutral" },
      { key: "diagnosis", text: diagnosisLabel(props.diagnosis), variant: "neutral" },
      { key: "modified", text: t("agent.paramsModified").replace("{count}", String(count)), variant: "neutral" },
    ];
    if (selectionText.value)
      items.push({ key: "selection", text: `${t("agent.selection")}：${selectionText.value}`, variant: "neutral" });
    return items;
  });
  return { agent, mainPlaying, pauseMain, bindRoundRef, stopAudition, audioFor, scopeLine, selectionText, chips };
}
