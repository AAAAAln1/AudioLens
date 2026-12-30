<script lang="ts">
export function countPending(
  patchCount: number,
  approvals: readonly { readonly consumed: boolean; readonly expiresAt: number }[],
  nowMs: number,
) {
  return patchCount + approvals.filter((entry) => !entry.consumed && nowMs <= entry.expiresAt).length;
}
</script>
<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { primaryFinding } from "../display/diagnostic-band";
import { useConversation } from "./agent/useConversation";
import { useStudioChat, type ChatProps } from "./agent/useStudioChat";
import { agentDiff } from "../params/agent-diff";
import { AGENT_CONFIG } from "../../app/agent-config";
import { LAYOUT_LIMITS } from "../../app/layout";
import { t } from "../i18n/zh-CN";
import { liveText } from "../i18n/catalog/live";
import { studioAgent as s } from "../i18n/catalog/studioAgent";
import AppButton from "../primitives/AppButton.vue";
import IconButton from "../primitives/IconButton.vue";
import StatusPill from "../primitives/StatusPill.vue";
import ToggleSwitch from "../primitives/ToggleSwitch.vue";
import PanelSeparator from "./PanelSeparator.vue";
import AgentPlanCard from "./AgentPlan.vue";
import AgentApprovalCards from "./agent/AgentApprovalCards.vue";
import AgentClearDialog from "./agent/AgentClearDialog.vue";
import AgentContextChips from "./agent/AgentContextChips.vue";
import AgentMessageList from "./agent/AgentMessageList.vue";
import AgentPreferences from "./agent/AgentPreferences.vue";
import AgentRoundCard from "./agent/AgentRoundCard.vue";
import AgentScene from "./agent/AgentScene.vue";
import ModelPicker from "./agent/ModelPicker.vue";
import StudioCat from "./StudioCat.vue";
import PixelIcon from "../primitives/PixelIcon.vue";
import AgentToolCards from "./agent/AgentToolCards.vue";
import AgentTransactionCard from "./agent/AgentTransactionCard.vue";
const waitingStages = new Set(["understanding", "request", "retry", "repair"]);
const icons = { clear: "star", harsh: "single", quiet: "studio", noise: "note", explain: "keyboard" } as const;
const props = withDefaults(defineProps<ChatProps>(), {
  agentInputHeight: LAYOUT_LIMITS.agentInput.default,
  offlineBadge: liveText.conversation.offline,
  previewService: null,
  commitPort: null,
  panelVisible: true,
});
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
const clearOpen = ref(false);
const nowMs = ref(Date.now());
const queueNote = ref("");
const ready = computed(() => Boolean(props.diagnosis && props.measurement));
const offline = computed(() => props.offlineTarget !== undefined);
const canChat = computed(() =>
  offline.value ? !props.offlineBusy && !props.offlineDisabled : ready.value || AGENT_CONFIG.enabled,
);
const inputId = computed(() => (offline.value ? "live-agent-input" : "agent-input"));
const { agent, mainPlaying, pauseMain, bindRoundRef, stopAudition, audioFor, scopeLine, selectionText, chips } =
  useStudioChat(props as unknown as import("./agent/useStudioChat").ChatProps, clearSession);
const { session, busy, progress, mode, error, queue, activeRound, displayPrefs, approvals } = agent;
const messages = computed(() => session.value.messages);
const confirmMode = computed(() => agent.executionMode.value === "confirm");
const activeApprovals = computed(() => approvals.value.filter((entry) => !entry.consumed));
const { scrollHost, following, results, groups, trackScroll, showLatest, scrollToPending } = useConversation(agent);
const modeVariant = computed(() => (mode.value === "online" ? "info" : mode.value === "degraded" ? "warn" : "neutral"));
const privacyText = computed(() => t(AGENT_CONFIG.enabled ? "agent.privacy.text" : "agent.privacy.device"));
const finding = computed(() => primaryFinding(props.diagnosis ?? null)?.code);
// 仅在确认模式下向宿主展示已选方案，试听本身不产生待写入补丁。
const pendingCandidate = computed(() => {
  const round = activeRound.value;
  if (!confirmMode.value || !round?.canCommit || round.stale || round.appliedToWhole) return null;
  return round.candidates.find((item) => item.id === round.selectedId && item.status === "ready") ?? null;
});
const pendingChanges = computed(() => {
  // 片段差异仅在卡片内展示，不进入工作台全局补丁条。
  const patch = agent.pending.value?.patch;
  return agentDiff(props.params, patch ?? {}).rows;
});
const pendingCount = computed(() => countPending(pendingChanges.value.length, approvals.value, nowMs.value));
const awaitingApproval = computed(() => !!agent.pending.value || pendingCount.value > pendingChanges.value.length);
watch(pendingCount, (count) => emit("pending-change", count), { immediate: true });
watch(
  approvals,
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
watch(
  () => queue.value.length,
  (length) => {
    if (!length) queueNote.value = "";
  },
);
function onEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void send();
}
async function send() {
  const text = input.value.trim();
  if (!text || !canChat.value) return;
  if (offline.value) {
    input.value = "";
    emit("offline-intent", text);
    return;
  }
  await submitIntent(text, true);
}
async function submitIntent(text: string, fromInput = false) {
  if (!text || !canChat.value) return;
  if (busy.value) {
    if (agent.steer(text)) {
      if (fromInput) input.value = "";
      following.value = true;
    }
    return;
  }
  if (awaitingApproval.value) return;
  if (fromInput) input.value = "";
  requestIndex.value++;
  following.value = true;
  await agent.submit(text, !ready.value);
}
function queueNext() {
  const text = input.value.trim();
  if (!text) return;
  if (agent.followUp(text)) {
    input.value = "";
    queueNote.value = s.queued;
  } else queueNote.value = s.full;
}
function stop() {
  stopAudition();
  agent.stop();
}
function focusInput() {
  void nextTick(() => inputEl.value?.focus({ preventScroll: true }));
}
function fillInput(text: string) {
  input.value = text;
  focusInput();
}
function clearSession() {
  stopAudition();
  agent.clear();
  input.value = "";
  clearOpen.value = false;
  queueNote.value = "";
}
function resetInputHeight() {
  emit("agent-input-height", LAYOUT_LIMITS.agentInput.default);
  emit("agent-input-height-commit");
}
async function onContinue(action: "explore" | "lighter" | "stronger" | "half") {
  stopAudition();
  following.value = true;
  if (!(await agent.continueRound(action))) await agent.submit(s[action]);
}
async function commit(id: string) {
  if (busy.value || activeRound.value?.selectedId !== id || !activeRound.value.canCommit) return;
  stopAudition();
  await agent.commitCandidate(id);
}
defineExpose({
  pendingCount,
  pendingChanges,
  focusInput,
  fillInput,
  applyPending: scrollToPending,
  rejectPending: () => (pendingCandidate.value ? agent.rejectRound("none") : agent.reject()),
  scrollToPending,
  stopAudition,
});
</script>
<template>
  <div
    class="agent-zone"
    :class="{ 'agent-zone--intro': !messages.length && !busy, 'agent-zone--empty': !offline && !ready }"
    role="region"
    :aria-labelledby="offline ? 'live-agent-title' : 'agent-chat-title'"
    :data-mode="offline ? 'offline' : mode"
    data-tour="agent-zone"
  >
    <div class="agent-zone__header">
      <div class="agent-zone__header-main">
        <StudioCat
          v-if="!offline && (messages.length || busy)"
          :pose="error ? 'reset' : busy ? 'listen' : 'overwrite'"
        />
        <h2 :id="offline ? 'live-agent-title' : 'agent-chat-title'" class="agent-zone__title">
          {{ t("agent.title") }}
        </h2>
        <StatusPill :variant="offline ? 'neutral' : modeVariant">
          {{ offline ? offlineBadge : t(`agent.zone.mode.${mode}`) }}
        </StatusPill>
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
    </div>
    <slot v-if="offline" :fill-input="fillInput" :input="input" />
    <template v-else>
      <p
        v-if="!busy && (!activeRound || progress?.stage === 'readonly')"
        class="agent-zone__scope-line"
        data-testid="agent-scope-line"
      >
        {{ progress?.stage === "readonly" ? progress.label : scopeLine }}
      </p>
      <div v-if="!ready && messages.length" class="agent-zone__controls agent-zone__consult">
        <AppButton size="sm" variant="ghost" @click="emit('import-audio')">{{ t("models.import") }}</AppButton>
        <AppButton size="sm" variant="ghost" @click="emit('sample')">{{ t("agent.scene.sample") }}</AppButton>
        <AppButton size="sm" variant="ghost" @click="clearOpen = true">{{ t("agent.clear.action") }}</AppButton>
      </div>
      <div v-else-if="ready" class="agent-zone__controls">
        <span class="agent-zone__switch-label" aria-hidden="true">{{ t("agent.confirmMode") }}</span>
        <ToggleSwitch
          :model-value="confirmMode"
          :label="t('agent.confirmMode')"
          size="sm"
          @update:model-value="agent.setExecutionMode($event ? 'confirm' : 'auto')"
        />
        <AppButton v-if="messages.length || input" size="sm" variant="ghost" @click="clearOpen = true">
          {{ t("agent.clear.action") }}
        </AppButton>
        <span v-else class="agent-zone__policy">{{ t(confirmMode ? "agent.zone.confirm" : "agent.zone.auto") }}</span>
      </div>
      <AgentContextChips v-if="ready && (messages.length || busy || pendingCount || selectionText)" :chips="chips" />
      <div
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
          :loading="!!loading"
          :finding="finding ?? ''"
          :confirm="confirmMode"
          :file="fileName ?? ''"
          :measurement="measurement ?? null"
          @import-audio="emit('import-audio')"
          @sample="emit('sample')"
          @tune="submitIntent"
        />
        <AgentMessageList :messages="messages" :stage="session.stage" :busy="busy" :progress="progress">
          <template #after="{ message }">
            <li v-if="groups.has(message.turnIndex)" class="agent-zone__rounds" data-testid="agent-rounds">
              <AgentRoundCard
                v-for="round in groups.get(message.turnIndex)"
                :key="round.roundId"
                :ref="(element) => bindRoundRef(round.roundId, element)"
                :round="round"
                :busy="busy"
                :confirm="confirmMode"
                :detail="displayPrefs.detail"
                :blind-labels="displayPrefs.blindLabels"
                :is-active="activeRound?.roundId === round.roundId"
                :get-audio="(id) => audioFor(round, id)"
                :main-playing="mainPlaying"
                :pause-main="pauseMain"
                @claim="stopAudition(round.roundId)"
                @select="agent.chooseCandidate"
                @withdraw="agent.withdrawSelection()"
                @continue="onContinue"
                @reject="agent.rejectRound"
                @commit="commit"
                @listen="agent.recordListening"
                @actual="agent.setRoundActualLoudness"
              />
            </li>
            <li v-if="ready && results.has(message.turnIndex)" class="agent-txns">
              <h3 class="agent-zone__subtitle">{{ t("agent.transactions") }}</h3>
              <AgentTransactionCard
                v-for="transaction in results.get(message.turnIndex)"
                :key="transaction.transactionId"
                :transaction="transaction"
                :busy="busy"
                @undo="agent.undo"
              />
            </li>
          </template>
        </AgentMessageList>
        <AgentPreferences v-if="ready || agent.memoryCard.value" :agent="agent" />
        <div v-if="ready">
          <AgentPlanCard
            v-if="session.plan"
            :key="`plan-${requestIndex}`"
            :plan="session.plan"
            :traces="session.toolTrace"
          />
          <AgentToolCards :key="`tools-${requestIndex}`" :cards="agent.toolCards.value" />
          <AgentApprovalCards
            :approvals="activeApprovals"
            :now="nowMs"
            @confirm="agent.approveDestructive"
            @reject="agent.rejectDestructive"
          />
        </div>
        <p v-if="error" class="agent-zone__error" role="alert">
          <span class="agent-zone__error-title">{{ t(`error.${error}`, t("error.title")) }}</span
          ><code class="agent-zone__error-code">{{ error }}</code>
        </p>
      </div>
      <div v-if="queue.length" class="agent-queue" data-testid="agent-queue">
        <span>{{ s.later }}（{{ queue.length }}）</span>
        <span v-for="(item, index) in queue" :key="index" class="agent-queue__item"
          >{{ item
          }}<AppButton size="sm" variant="ghost" @click="agent.removeQueued(index)">{{ s.remove }}</AppButton></span
        >
      </div>
      <p v-if="queueNote" class="agent-zone__scope-line" role="status">{{ queueNote }}</p>
      <button v-if="!following && messages.length" class="agent-zone__latest" type="button" @click="showLatest">
        {{ t("agent.latest") }} ↓
      </button>
      <div v-if="ready && !busy && !pendingCount" class="agent-zone__templates" data-testid="agent-templates">
        <AppButton
          v-for="(icon, key) in icons"
          :key="key"
          :title="t(`agent.template.${key}`)"
          :aria-label="t(`agent.template.${key}`)"
          :aria-pressed="input === t(`agent.template.${key}`)"
          size="sm"
          variant="ghost"
          @click="fillInput(t(`agent.template.${key}`))"
        >
          <PixelIcon :name="icon" />{{ t(`agent.key.${key}`) }}
        </AppButton>
      </div>
    </template>
    <PanelSeparator
      v-show="offline || ready"
      orientation="horizontal"
      reverse
      :value="agentInputHeight ?? LAYOUT_LIMITS.agentInput.default"
      :min="LAYOUT_LIMITS.agentInput.min"
      :max="LAYOUT_LIMITS.agentInput.max"
      :default-value="LAYOUT_LIMITS.agentInput.default"
      :label="t('agent.resizeInput')"
      @update:value="emit('agent-input-height', $event)"
      @commit="emit('agent-input-height-commit')"
      @reset="resetInputHeight"
    />
    <div class="agent-zone__input" :style="{ minHeight: `${agentInputHeight}px` }">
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
        <template v-if="busy">
          <AppButton variant="primary" size="sm" data-testid="agent-supplement" :disabled="!input.trim()" @click="send">
            {{ s.supplement }}
          </AppButton>
          <AppButton
            variant="secondary"
            size="sm"
            data-testid="agent-followup"
            :disabled="!input.trim()"
            @click="queueNext"
          >
            {{ s.later }}
          </AppButton>
          <AppButton variant="danger" @click="stop">
            {{ t(waitingStages.has(progress?.stage ?? session.stage) ? "ink.stop" : "agent.stop") }}
          </AppButton>
        </template>
        <AppButton v-else variant="primary" :disabled="!canChat || !input.trim() || awaitingApproval" @click="send">
          <PixelIcon name="back" />{{ t("agent.send") }}
        </AppButton>
      </div>
    </div>
    <p class="agent-zone__privacy">
      <PixelIcon name="lock" /><slot name="privacy">{{ privacyText }}</slot>
    </p>
    <AgentClearDialog :open="clearOpen" @close="clearOpen = false" @confirm="clearSession" />
  </div>
</template>
<style scoped>
.agent-zone__scope-line {
  margin: 2px 0 4px;
  font-size: 12px;
}
.agent-zone__rounds {
  min-width: 0;
  list-style: none;
}
.agent-queue {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  padding: 4px 8px;
  font-size: 12px;
  overflow-wrap: anywhere;
}
</style>
<style>
@media (prefers-reduced-motion: no-preference) {
  .audition-deck {
    animation: deck-enter 180ms steps(4, end);
  }
  .agent-zone .audition-deck button {
    transition:
      transform 85ms,
      background-color 100ms,
      border-color 100ms;
  }
  .audition-deck .studio-cat[data-pose="listen"] {
    animation: deck-listen 800ms steps(2, end) infinite;
  }
  .native-trial__options > div[aria-busy="true"] .pixel-icon {
    animation: deck-wait 700ms steps(3) infinite alternate;
  }
}
@keyframes deck-enter {
  from {
    opacity: 0.5;
    transform: translateY(4px);
  }
}
@keyframes deck-listen {
  50% {
    transform: translateY(-3px);
  }
}
@keyframes deck-wait {
  to {
    transform: translateX(4px);
  }
}
@container assistant (min-height: 840px) {
  .agent-zone:not(.agent-zone--intro) .agent-zone__templates .al-button {
    min-height: 54px;
  }
  .agent-zone:not(.agent-zone--intro) .agent-zone__templates .pixel-icon {
    display: block;
  }
}
</style>
