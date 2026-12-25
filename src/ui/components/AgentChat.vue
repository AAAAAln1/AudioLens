<script lang="ts">
export function countPending(
  patchCount: number,
  approvals: readonly { readonly consumed: boolean; readonly expiresAt: number }[],
  nowMs: number,
): number {
  const activeApprovals = approvals.filter((entry) => !entry.consumed && nowMs <= entry.expiresAt).length;
  return patchCount + activeApprovals;
}
</script>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { currentModel } from "../../app/agent-models";
import { primaryFinding } from "../display/diagnostic-band";
import type { DiagnosisReport } from "../../core/diagnose/types";
import type { MeasurementResult } from "../../core/measure/types";
import type { ParamState } from "../../core/params/types";
import type { ProcessChain } from "../../core/process/chain-profile";
import type { ProcessResult } from "../../core/process/types";
import type { AgentEvaluation, AgentPlan } from "../../core/agent/types";
import { useConversation } from "./agent/useConversation";
import type { AgentApprovalRequest } from "../../app/agent-approval";
import { agentDiff } from "../params/agent-diff";
import { useAgent } from "../../app/useAgent";
import { AGENT_CONFIG, agentTelemetry } from "../../app/agent-config";
import { LAYOUT_LIMITS } from "../../app/layout";
import { t } from "../i18n/zh-CN";
import { liveText } from "../i18n/catalog/live";
import AppButton from "../primitives/AppButton.vue";
import IconButton from "../primitives/IconButton.vue";
import StatusPill from "../primitives/StatusPill.vue";
import ToggleSwitch from "../primitives/ToggleSwitch.vue";
import type { StatusPillVariant } from "../primitives/StatusPill.vue";
import PanelSeparator from "./PanelSeparator.vue";
import AgentPlanCard from "./AgentPlan.vue";
import AgentApprovalCards from "./agent/AgentApprovalCards.vue";
import AgentClearDialog from "./agent/AgentClearDialog.vue";
import AgentContextChips, { diagnosisLabel, selectionLabel } from "./agent/AgentContextChips.vue";
import AgentMessageList from "./agent/AgentMessageList.vue";
import AgentStageBar from "./agent/AgentStageBar.vue";
import AgentScene from "./agent/AgentScene.vue";
import ModelPicker from "./agent/ModelPicker.vue";
import StudioCat from "./StudioCat.vue";
import PixelIcon from "../primitives/PixelIcon.vue";
import AgentToolCards from "./agent/AgentToolCards.vue";
import AgentTransactionCard from "./agent/AgentTransactionCard.vue";
const waitingStages = new Set(["understanding", "request", "retry", "repair"]);
const TEMPLATE_KEYS = ["clear", "harsh", "quiet", "noise", "explain"] as const;
const TEMPLATE_ICONS = { clear: "star", harsh: "single", quiet: "studio", noise: "note", explain: "keyboard" } as const;
const props = withDefaults(
  defineProps<{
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
  }>(),
  { agentInputHeight: LAYOUT_LIMITS.agentInput.default, offlineBadge: liveText.conversation.offline },
);
const emit = defineEmits<{
  "agent-input-height": [height: number];
  "agent-input-height-commit": [];
  collapse: [];
  "open-settings": [start?: string];
  "import-audio": [];
  sample: [];
  "pending-change": [count: number];
  "offline-intent": [text: string];
}>();
const input = ref("");
const requestIndex = ref(0);
const inputEl = ref<HTMLTextAreaElement | null>(null);
const pendingEl = ref<HTMLElement | null>(null);
const clearOpen = ref(false);
const nowMs = ref(Date.now());
const ready = computed<boolean>(() => Boolean(props.diagnosis && props.measurement));
const offline = computed(() => props.offlineTarget !== undefined);
const canChat = computed(() =>
  offline.value ? !props.offlineBusy && !props.offlineDisabled : ready.value || AGENT_CONFIG.enabled,
);
const inputId = computed(() => (offline.value ? "live-agent-input" : "agent-input"));
const identity = inject<import("../../app/pipeline-types").UsePipelineReturn["identity"] | null>(
  "audioLensIdentity",
  null,
);
const agent = useAgent({
  getModelScope: () => JSON.stringify(currentModel.value ?? null),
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
});

if (identity)
  watch(
    identity.sessionId,
    () => {
      agent.clear();
      input.value = "";
      clearOpen.value = false;
    },
    { flush: "sync" },
  );
onBeforeUnmount(() => agent.clear());
const messages = computed(() => agent.session.value.messages);
const plan = computed<AgentPlan | null>(() => agent.session.value.plan);
const stage = computed(() => agent.session.value.stage);
const latestEvaluation = computed<AgentEvaluation | null>(() => agent.lastEvaluation.value);
const busy = computed<boolean>(() => agent.busy.value);
const progress = agent.progress;
const confirmMode = computed<boolean>(() => agent.executionMode.value === "confirm");
const activeApprovals = computed<readonly AgentApprovalRequest[]>(() =>
  agent.approvals.value.filter((entry) => !entry.consumed),
);
const { scrollHost, following, results, trackScroll, showLatest, scrollToPending } = useConversation(agent, pendingEl);
const modeLabel = computed<string>(() => t(`agent.zone.mode.${agent.mode.value}`));
const modeVariant = computed<StatusPillVariant>(() => {
  if (agent.mode.value === "online") {
    return "info";
  }
  return agent.mode.value === "degraded" ? "warn" : "neutral";
});
const privacyText = computed(() => t(AGENT_CONFIG.enabled ? "agent.privacy.text" : "agent.privacy.device"));
const modifiedCount = computed(() =>
  Object.values(props.params).reduce((n, p) => n + Number(p.source !== "default"), 0),
);
const diagnosisSummary = computed(() => diagnosisLabel(props.diagnosis));
const selectionText = computed(() => selectionLabel(props.selection));
const finding = computed(() => primaryFinding(props.diagnosis ?? null)?.code);
const chips = computed<readonly { key: string; text: string; variant: StatusPillVariant }[]>(() => {
  const items: { key: string; text: string; variant: StatusPillVariant }[] = [
    {
      key: "file",
      text:
        props.fileName && props.fileName.length > 22
          ? props.fileName.slice(0, 10) + "…" + props.fileName.slice(-10)
          : (props.fileName ?? t("workbench.noFile")),
      variant: "neutral",
    },
    { key: "diagnosis", text: diagnosisSummary.value, variant: "neutral" },
    {
      key: "modified",
      text: t("agent.paramsModified").replace("{count}", String(modifiedCount.value)),
      variant: "neutral",
    },
  ];
  const goal = agent.goal.value;
  if (goal) {
    items.push({
      key: "goal",
      text: `${t("agent.goalChip")} · ${t(`goal.${goal.type}`, goal.type)}`,
      variant: "neutral",
    });
  }
  const evaluation = latestEvaluation.value;
  if (evaluation) {
    const variant: StatusPillVariant =
      evaluation.success === "met" ? "ok" : evaluation.success === "partial" ? "warn" : "error";
    const text = `${t("agent.zone.evaluation")}：${evaluation.success === "met" ? t("agent.evalMet") : evaluation.success === "partial" ? t("agent.evalPartial") : t("agent.evalNotMet")}`;
    items.push({ key: "evaluation", text, variant });
  }
  if (selectionText.value) {
    items.push({ key: "selection", text: `${t("agent.selection")}：${selectionText.value}`, variant: "neutral" });
  }
  return items;
});

/** 待确认的参数差异（与补丁建议条同源）。 */
const delta = computed(() => agentDiff(props.params, agent.pending.value?.patch ?? {}));
const pendingChanges = computed(() => delta.value.rows);
const pendingCount = computed<number>(() =>
  countPending(pendingChanges.value.length, agent.approvals.value, nowMs.value),
);
watch(pendingCount, (count) => emit("pending-change", count), { immediate: true });
watch(
  agent.approvals,
  (entries, _, onCleanup) => {
    nowMs.value = Date.now();
    if (!entries.some((entry) => !entry.consumed && entry.expiresAt >= nowMs.value)) return;
    const timer = setInterval(() => {
      nowMs.value = Date.now();
      if (entries.every((entry) => entry.consumed || entry.expiresAt < nowMs.value)) clearInterval(timer);
    }, 1000);
    onCleanup(() => clearInterval(timer));
  },
  { flush: "sync", immediate: true },
);

function errorTitle(code: string): string {
  return t(`error.${code}`, t("error.title"));
}
function onEnter(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  void send();
}
async function send(): Promise<void> {
  if (offline.value) {
    const text = input.value.trim();
    if (!text || !canChat.value) return;
    input.value = "";
    emit("offline-intent", text);
    return;
  }
  await submitIntent(input.value.trim(), true);
}
async function submitIntent(text: string, fromInput = false): Promise<void> {
  if (text.length === 0 || busy.value || !canChat.value || agent.pending.value || pendingCount.value > 0) {
    return;
  }
  if (fromInput) input.value = "";
  requestIndex.value += 1;
  following.value = true;
  await agent.submit(text, !ready.value);
}
function stop(): void {
  agent.stop();
}
function toggleConfirm(value: boolean): void {
  agent.setExecutionMode(value ? "confirm" : "auto");
}
async function applyPending(): Promise<void> {
  following.value = true;
  await agent.approve();
}
function rejectPending(): void {
  following.value = true;
  agent.reject();
}
function focusInput(): void {
  void nextTick(() => {
    inputEl.value?.focus({ preventScroll: true });
  });
}
function fillInput(text: string): void {
  input.value = text;
  focusInput();
}
function useTemplate(key: (typeof TEMPLATE_KEYS)[number]): void {
  fillInput(t(`agent.template.${key}`));
}
function clearSession(): void {
  agent.clear();
  input.value = "";
  clearOpen.value = false;
}
function resetInputHeight(): void {
  emit("agent-input-height", LAYOUT_LIMITS.agentInput.default);
  emit("agent-input-height-commit");
}
async function confirmApproval(token: string): Promise<void> {
  await agent.approveDestructive(token);
}
function rejectApproval(token: string): void {
  agent.rejectDestructive(token);
}

defineExpose({
  get pendingCount(): number {
    return pendingCount.value;
  },
  get pendingChanges(): readonly { key: string; label: string; from: string; to: string }[] {
    return pendingChanges.value;
  },
  focusInput,
  fillInput,
  applyPending,
  rejectPending,
  scrollToPending,
});
</script>

<template>
  <div
    class="agent-zone"
    :class="{ 'agent-zone--intro': !messages.length && !busy, 'agent-zone--empty': !offline && !ready }"
    role="region"
    :aria-labelledby="offline ? 'live-agent-title' : 'agent-chat-title'"
    :data-mode="offline ? 'offline' : agent.mode.value"
    data-tour="agent-zone"
  >
    <div class="agent-zone__header">
      <StudioCat v-if="!offline && (messages.length || busy)" :pose="agent.error.value ? 'reset' : busy ? 'listen' : 'overwrite'" />
      <h2 :id="offline ? 'live-agent-title' : 'agent-chat-title'" class="agent-zone__title">{{ t("agent.title") }}</h2>
      <StatusPill :variant="offline ? 'neutral' : modeVariant">{{ offline ? offlineBadge : modeLabel }}</StatusPill>
      <button
        type="button"
        class="agent-gear"
        :disabled="offline && !!offlineBusy"
        :aria-label="t('agent.settings.title')"
        :title="t('agent.settings.title')"
        @click="emit('open-settings')"
      >
        <PixelIcon name="settings" />
      </button>
      <IconButton icon="close" :size="24" :label="t('console.agentToggle.hide')" @click="emit('collapse')" />
    </div>
    <slot v-if="offline" :fill-input="fillInput" :input="input" />
    <div v-else-if="!ready && messages.length" class="agent-zone__controls agent-zone__consult">
      <AppButton size="sm" variant="ghost" @click="emit('import-audio')">{{ t("models.import") }}</AppButton>
      <AppButton size="sm" variant="ghost" @click="emit('sample')">{{ t("agent.scene.sample") }}</AppButton>
      <AppButton size="sm" variant="ghost" @click="clearOpen = true">{{ t("agent.clear.action") }}</AppButton>
    </div>
    <div v-else-if="!offline" v-show="ready" class="agent-zone__controls">
      <span class="agent-zone__switch-label" aria-hidden="true">{{ t("agent.confirmMode") }}</span>
      <ToggleSwitch
        :model-value="confirmMode"
        :label="t('agent.confirmMode')"
        size="sm"
        @update:model-value="toggleConfirm"
      />
      <AppButton v-if="messages.length || input" size="sm" variant="ghost" @click="clearOpen = true">
        {{ t("agent.clear.action") }}
      </AppButton>
      <span v-else class="agent-zone__policy">{{ t(confirmMode ? "agent.zone.confirm" : "agent.zone.auto") }}</span>
    </div>

    <AgentContextChips v-if="ready && (messages.length || busy || pendingCount || selectionText)" :chips="chips" />

    <div
      v-if="!offline"
      ref="scrollHost"
      class="agent-zone__scroll"
      tabindex="0"
      role="region"
      :aria-label="t('ink.records')"
      @scroll="trackScroll"
      @toggle.capture="trackScroll"
    >
      <AgentScene
        v-if="!messages.length && !busy"
        :ready="ready"
        :loading="!!props.loading"
        :finding="finding ?? ''"
        :confirm="confirmMode"
        :file="props.fileName ?? ''"
        :measurement="props.measurement ?? null"
        @import-audio="emit('import-audio')"
        @sample="emit('sample')"
        @tune="submitIntent"
      />
      <AgentMessageList :messages="messages">
        <template #after="{ message }">
          <li v-if="ready && results.has(message.turnIndex)" class="agent-txns">
            <h3 class="agent-zone__subtitle">{{ t("agent.transactions") }}</h3>
            <AgentTransactionCard
              v-for="transaction in results.get(message.turnIndex)"
              :key="transaction.transactionId"
              :transaction="transaction"
              :busy="busy"
              @undo="(id) => agent.undo(id)"
            />
          </li>
        </template>
      </AgentMessageList>
      <template v-if="ready">
        <AgentPlanCard v-if="plan" :key="`plan-${requestIndex}`" :plan="plan" :traces="agent.session.value.toolTrace" />
        <AgentToolCards :key="`tools-${requestIndex}`" :cards="agent.toolCards.value" />
        <AgentApprovalCards
          :approvals="activeApprovals"
          :now="nowMs"
          @confirm="confirmApproval"
          @reject="rejectApproval"
        />
        <section
          v-if="agent.pending.value"
          ref="pendingEl"
          class="agent-pending"
          tabindex="-1"
          data-testid="agent-pending"
        >
          <h3 class="agent-zone__subtitle">{{ t("agent.pendingTitle") }} · {{ props.fileName }}</h3>
          <p class="agent-pending__note">
            {{ t("agent.pendingNote").replace("{count}", String(pendingChanges.length)) }}
          </p>
          <p class="agent-pending__note">{{ [...messages].reverse().find((m) => m.role === "user")?.text }}</p>
          <ul class="agent-pending__diff">
            <li v-for="change in pendingChanges" :key="change.key" class="agent-pending__row">
              <span class="agent-pending__label">{{ change.label }}</span>
              <span class="agent-pending__old">{{ change.from }}</span>
              <span class="agent-pending__arrow" aria-hidden="true">→</span>
              <span class="agent-pending__new">{{ change.to }}</span>
            </li>
          </ul>
          <p v-if="delta.same.length" class="agent-pending__note">
            {{ t("ink.sourceOnly") }} · {{ delta.same.join("、") }}
          </p>
          <div class="agent-zone__actions">
            <AppButton size="sm" variant="primary" data-testid="agent-pending-apply" @click="applyPending">
              {{ t("agent.approve") }}
            </AppButton>
            <AppButton size="sm" variant="secondary" data-testid="agent-pending-reject" @click="rejectPending">
              {{ t("agent.reject") }}
            </AppButton>
          </div>
        </section>
      </template>
      <p v-if="agent.error.value" class="agent-zone__error" role="alert">
        <span class="agent-zone__error-title">{{ errorTitle(agent.error.value) }}</span>
        <code class="agent-zone__error-code">{{ agent.error.value }}</code>
      </p>
    </div>

    <button v-if="!following && messages.length" class="agent-zone__latest" type="button" @click="showLatest">
      {{ t("agent.latest") }} ↓
    </button>
    <AgentStageBar v-if="!offline" :stage="stage" :busy="busy" :progress="progress" />

    <div v-if="ready && !busy && !pendingCount" class="agent-zone__templates" data-testid="agent-templates">
      <AppButton
        v-for="templateKey in TEMPLATE_KEYS"
        :key="templateKey"
        :title="t(`agent.template.${templateKey}`)"
        :aria-label="t(`agent.template.${templateKey}`)"
        :aria-pressed="input === t(`agent.template.${templateKey}`)"
        size="sm"
        variant="ghost"
        @click="useTemplate(templateKey)"
      >
        <PixelIcon :name="TEMPLATE_ICONS[templateKey]" />{{ t(`agent.key.${templateKey}`) }}
      </AppButton>
    </div>

    <PanelSeparator
      v-show="offline || ready"
      orientation="horizontal"
      reverse
      :value="props.agentInputHeight"
      :min="LAYOUT_LIMITS.agentInput.min"
      :max="LAYOUT_LIMITS.agentInput.max"
      :default-value="LAYOUT_LIMITS.agentInput.default"
      :label="t('agent.resizeInput')"
      @update:value="(value) => emit('agent-input-height', value)"
      @commit="emit('agent-input-height-commit')"
      @reset="resetInputHeight"
    />
    <div class="agent-zone__input" :style="{ minHeight: `${props.agentInputHeight}px` }">
      <label class="agent-zone__input-label" :for="inputId">{{ t("agent.zone.inputLabel") }}</label>
      <textarea
        :id="inputId"
        ref="inputEl"
        v-model="input"
        class="agent-zone__textarea"
        rows="2"
        v-bind="offline ? { maxlength: 250 } : {}"
        :placeholder="t(offline || ready ? 'agent.zone.example' : canChat ? 'models.ask' : 'models.selectBefore')"
        :disabled="!canChat"
        @keydown.enter.exact="onEnter"
      />
      <ModelPicker :disabled="offline ? !!offlineBusy : busy" @open="emit('open-settings', $event)" />
      <div class="agent-zone__actions">
        <AppButton
          v-show="!busy"
          variant="primary"
          :disabled="!canChat || !input.trim() || busy || !!agent.pending.value || pendingCount > 0"
          @click="send"
        >
          <PixelIcon name="back" />{{ t("agent.send") }}
        </AppButton>
        <AppButton v-show="busy" variant="danger" :disabled="!busy" @click="stop">
          {{ t(waitingStages.has(progress?.stage ?? stage) ? "ink.stop" : "agent.stop") }}
        </AppButton>
      </div>
    </div>

    <p class="agent-zone__privacy"><PixelIcon name="lock" /><slot name="privacy">{{ privacyText }}</slot></p>
    <AgentClearDialog :open="clearOpen" @close="clearOpen = false" @confirm="clearSession" />
  </div>
</template>
