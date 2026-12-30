<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { AGENT_CONFIG, localAgent } from "../../app/agent-config";
import { catalogError, currentModel } from "../../app/agent-models";
import { liveSample } from "../../app/live/model";
import { goals } from "../../app/live/modelGateway";
import { formatChange, nativeAssistant, type AssistantPort } from "../../app/live/nativeAssistant";
import { transaction, type NativeSnapshot } from "../../app/live/nativeProtocol";
import { LIVE_PREVIEW_TIMEOUT_MS } from "../../core/live/liveAuditionTypes";
import { parseNativeIntent } from "../../core/live/assistantRules";
import AgentClearDialog from "../components/agent/AgentClearDialog.vue";
import { nativeAssistantText as ui } from "../i18n/catalog/nativeControls";

import AgentStageBar from "../components/agent/AgentStageBar.vue";
import StudioCat from "../components/StudioCat.vue";
import PixelIcon from "../primitives/PixelIcon.vue";
import LiveAssistantDock from "./LiveAssistantDock.vue";
import "../styles/audition.css";
import LiveAgentScene from "./LiveAgentScene.vue";
import LiveOnlinePreview from "./LiveOnlinePreview.vue";

const props = defineProps<{
  port: AssistantPort;
  output: string;
  levels: NativeSnapshot["levels"];
  panel?: boolean;
  flushTuning?: () => boolean;
}>();
const emit = defineEmits<{ collapse: []; reset: [] }>();
const {
  ask,
  act,
  busy,
  reason,
  note,
  draft,
  preview,
  confirmedTrack,
  pendingTrack,
  expiresAt,
  receiptText,
  choices,
  actChoice,
  cancelDraft,
  waiting,
  targetLabel,
  transcript,
  pendingSave,
  warning,
  retry,
  retrySave,
  localDraft,
  extend,
  exit,
  online,
  onlineChoices,
  onlineModel,
  onlineNotice,
  onlineLoading,
  onlineSending,
  gatewayReady,
  loadOnlineModels,
  sendOnline,
  cancelOnline,
  confirmSave,
  cancelSave,
  previewOnline,
} = nativeAssistant(props.port, () => props.levels, {
  output: () => props.output,
  ...(props.flushTuning ? { persistConfirmed: () => props.flushTuning?.() ?? true } : {}),
});
const offlineText = ref("");
const chat = ref(false);
const clearOpen = ref(false);
const container = ref<HTMLElement>();
const onlineGoal = ref<string>(goals[0][0]);
const snapshot = computed(() => props.port.snapshot.value);
const pending = computed(() => !!(draft.value || preview.value || pendingSave.value || choices.value));
const sample = computed(() => snapshot.value && liveSample(snapshot.value, props.levels));
const original = computed(() => snapshot.value?.params.bypass === 1);
const selected = computed(() => (gatewayReady.value && !catalogError.value ? currentModel.value : undefined));
const badge = computed(() => (selected.value ? ui.online : ui.offline));
const working = computed(() => onlineSending.value || waiting.value || onlineLoading.value);
const secondsLeft = ref(0);
watch(expiresAt, (expiry, _, cleanup) => {
  if (!expiry) return;
  const tick = () => {
    secondsLeft.value = Math.max(0, Math.ceil((expiry - Date.now()) / 1000));
  };
  tick();
  const timer = window.setInterval(tick, 1000);
  cleanup(() => window.clearInterval(timer));
});
const startedAt = ref(0);
watch(
  working,
  (active) => {
    if (active) startedAt.value = Date.now();
  },
  { flush: "sync" },
);
const progress = computed(() => ({
  stage: waiting.value ? "executing" : "request",
  attempt: 1,
  startedAt: startedAt.value,
  label: waiting.value
    ? note.value || ui.confirming
    : onlineLoading.value
      ? ui.loading
      : onlineNotice.value.startsWith(ui.draftPrefix)
        ? ui.explaining
        : ui.waitingModel,
}));
const activity = computed(() => `${transcript.value.length}:${note.value}:${onlineNotice.value}:${working.value}`);
const currentLabel = computed(() =>
  confirmedTrack.value === "before"
    ? ui.before
    : choices.value
      ? `${ui.option} ${confirmedTrack.value?.slice(1)}`
      : ui.preview,
);
const levelBlocks = computed(() =>
  sample.value ? Math.max(0, Math.min(32, Math.round(((sample.value.rmsDb + 60) * 32) / 60))) : 0,
);
const visibleMessages = computed(() =>
  transcript.value.filter((item) => item.role !== "assistant" || !item.text.startsWith(ui.previewPrefix)),
);
const modelName = computed(() => onlineChoices.value.find((item) => item.id === onlineModel.value)?.label ?? "");
const onlineError = computed(() => onlineNotice.value.includes(ui.failure) || onlineNotice.value.includes(ui.timeout));
function discardOnline() {
  cancelOnline();
  online.value = undefined;
  onlineNotice.value = "";
}
async function send() {
  if (!online.value || !onlineModel.value || busy.value) return;
  await sendOnline();
}
function prepareChat(phrase: string) {
  chat.value = true;
  previewOnline(phrase, true);
}
function offlineContinue() {
  discardOnline();
  ask(offlineText.value);
  offlineText.value = "";
}

// 选择、编辑、验证启用或删除模型都走工作室目录。切换时不沿用上个目标的外发确认。
if (localAgent) {
  watch(
    [selected, () => AGENT_CONFIG.reasoningEffort],
    ([model], previous) => {
      const choice = model ? { id: model.id, label: model.name } : undefined;
      onlineChoices.value = choice ? [choice] : [];
      onlineModel.value = choice?.id ?? "";
      const prior = previous?.[0];
      if (
        prior?.id === model?.id &&
        prior?.url === model?.url &&
        prior?.modelId === model?.modelId &&
        previous?.[1] === AGENT_CONFIG.reasoningEffort
      )
        return;
      cancelOnline();
      online.value = undefined;
      onlineNotice.value = "";
    },
    { immediate: true },
  );
}

function request(text: string) {
  if (onlineSending.value) discardOnline();
  if (busy.value) return;
  // 仅对能明确映射为一个许可目标的指令生成预览，用户原文始终留在本地。
  chat.value = false;
  offlineText.value = "";
  if (selected.value && !reason.value && !pending.value && text.length <= 250) {
    const intent = parseNativeIntent(text);
    const exact = goals.find(([phrase]) => phrase === text.trim());
    const speech = intent.kind === "tone" && !intent.width ? intent.speech : undefined;
    const goal = exact ?? goals.find(([, param, sign]) => param === "speech" && sign === speech);
    if (goal) {
      onlineGoal.value = goal[0];
      transcript.value = [...transcript.value.slice(-19), { role: "user", text }];
      if (speech) offlineText.value = text;
      prepareChat(goal[0]);
      return;
    }
  }
  onlineNotice.value = "";
  ask(text);
}
const comparison = computed(() => {
  const s = snapshot.value;
  if (
    !s ||
    busy.value ||
    s.state !== "running" ||
    s.emergency ||
    s.outputSuppressed ||
    !s.outputId ||
    s.params.mute ||
    s.params.send0 === 0 ||
    s.params.bypass === undefined
  )
    return undefined;
  const patch = { bypass: original.value ? 0 : 1 };
  try {
    transaction(s, props.port.caps.value, patch, "equalizer");
    return patch;
  } catch {
    return undefined;
  }
});
function compare() {
  if (comparison.value) void props.port.edit(comparison.value);
}
function focusFine() {
  container.value?.querySelector("textarea")?.focus();
}
function toggle(event: Event) {
  if (!props.panel && !(event.target as HTMLDetailsElement).open) void exit();
}
async function close() {
  if (!(await exit())) return;
  if (props.panel) emit("collapse");
  else {
    container.value?.removeAttribute("open");
    container.value?.querySelector("summary")?.focus();
  }
}
async function clear() {
  clearOpen.value = false;
  if (await exit()) emit("reset");
}
</script>
<template>
  <component
    :is="panel ? 'section' : 'details'"
    ref="container"
    class="live-assistant"
    data-testid="native-assistant"
    @toggle.self="toggle"
  >
    <summary v-if="!panel">{{ ui.title }}</summary>
    <LiveAssistantDock
      :busy="busy && !onlineSending"
      :target="targetLabel"
      :badge="badge"
      :activity="activity"
      :privacy="selected ? ui.onlinePrivacy : ui.localPrivacy"
      @intent="request"
      @collapse="close"
    >
      <template #controls>
        <button v-if="localDraft && draft && !waiting && !reason" :disabled="busy" @click="act('preview')">
          {{ ui.direct }}
        </button>
        <span v-else class="agent-zone__switch-label">{{ ui.manual }}</span>
        <button
          v-if="transcript.length"
          :disabled="busy && !waiting && !onlineSending"
          class="live-dock__clear"
          @click="clearOpen = true"
        >
          {{ ui.clear }}
        </button>
        <span v-else class="agent-zone__policy">{{ ui.automatic }}</span>
      </template>
      <LiveAgentScene
        v-if="!transcript.length && !working"
        :target="targetLabel"
        :tip="original ? ui.listeningOriginal : reason ? ui.inspect : ui.tip"
        :caption="original ? ui.switchBack : ui.caption"
        :db="sample?.rmsDb ?? null"
        :levels="levels?.[0] ?? snapshot?.levels?.[0] ?? []"
        :action="reason ? ui.check : selected ? ui.suggest : ui.enhance"
        :compare="original ? ui.tuned : ui.original"
        :can-compare="!!comparison"
        :disabled="busy"
        @compare="compare"
        @tune="request(reason ? ui.noSound : ui.vocalRequest)"
      />
      <template v-else>
        <div class="live-dock__context">{{ targetLabel }}</div>
        <ol class="agent-messages" :aria-label="ui.history" aria-live="polite">
          <li
            v-for="(item, i) in visibleMessages"
            :key="i"
            class="agent-messages__item"
            :class="`agent-messages__item--${item.role === 'user' ? 'user' : 'agent'}`"
            :data-role="item.role"
          >
            <strong
              v-if="item.role === 'assistant' && visibleMessages[i - 1]?.role !== item.role"
              class="agent-messages__author"
              >{{ ui.title }}</strong
            >
            <span class="agent-messages__text">{{ item.text }}</span>
          </li>
          <li
            v-if="working && (!waiting || !pending || reason)"
            class="agent-messages__item agent-messages__item--agent"
          >
            <strong class="agent-messages__author">{{ ui.title }}</strong>
            <AgentStageBar stage="executing" :busy="working" :progress="progress" />
          </li>
        </ol>
      </template>
      <p v-if="reason" role="status">{{ reason }}</p>
      <button v-if="retry" :disabled="busy || pending" @click="retrySave">{{ ui.retry }}</button>
      <div v-if="!reason && !waiting && pendingSave" class="live-dock__buttons" data-testid="live-assistant-actions">
        <button class="lv-primary" :disabled="busy" @click="confirmSave">{{ ui.confirmSave }}</button>
        <button :disabled="busy" @click="cancelSave">{{ ui.cancel }}</button>
      </div>
      <section
        v-else-if="!reason && (draft || choices || preview)"
        :aria-busy="waiting"
        :data-trial="waiting ? 'waiting' : preview ? 'active' : 'draft'"
        class="audition-deck native-trial"
        data-testid="live-assistant-actions"
      >
        <header class="audition-deck__head">
          <StudioCat :pose="waiting ? 'replace' : preview ? 'listen' : 'overwrite'" />
          <div class="audition-deck__title">
            <strong>{{ ui.trialTitle }}</strong
            ><span :title="targetLabel">{{ output }}</span>
          </div>
          <div class="audition-deck__state" role="status">
            <b>{{
              waiting ? ui.changing : !preview ? ui.draftState : confirmedTrack === "before" ? ui.before : ui.trialState
            }}</b>
          </div>
        </header>
        <div class="audition-deck__meter">
          <span>{{ ui.inputLevel }}</span>
          <div aria-hidden="true"><i v-for="n in 32" :key="n" :class="{ lit: n <= levelBlocks }" /></div>
          <output aria-live="off">{{ sample ? `${sample.rmsDb.toFixed(1)} dBFS` : ui.noLevel }}</output>
        </div>
        <div v-if="choices" class="native-trial__options" data-testid="live-choice-labels">
          <div
            v-for="(option, index) in choices.options"
            :key="option.id"
            :class="{ active: !waiting && choices.activeId === option.id }"
            :aria-busy="pendingTrack === option.id"
          >
            <span>{{ ui.option }} {{ index + 1 }}：{{ option.label }}</span>
            <button
              :aria-pressed="choices.activeId === option.id"
              :disabled="busy && !waiting"
              :title="waiting ? ui.queueSwitch : option.label"
              :data-testid="`live-${preview ? 'switch' : 'choice'}-${index + 1}`"
              @click="actChoice(option.id)"
            >
              <PixelIcon :name="choices.activeId === option.id ? 'headphones' : 'play'" />{{
                !waiting && confirmedTrack === option.id ? ui.previewing : index ? ui.previewTwo : ui.previewOne
              }}
            </button>
            <b v-if="preview && !waiting && confirmedTrack === option.id" class="native-trial__receipt" role="status">
              {{
                option.label === ui.blind ? currentLabel : formatChange(preview.before, preview.after) || receiptText
              }}
            </b>
            <b
              v-else-if="
                option.label !== ui.blind && option.label !== formatChange(option.change.before, option.change.after)
              "
              >{{ formatChange(option.change.before, option.change.after) }}</b
            >
          </div>
        </div>
        <div v-if="preview || !choices" class="audition-deck__keys">
          <button
            v-if="preview"
            :aria-pressed="confirmedTrack === 'before'"
            :disabled="busy"
            @click="actChoice('before')"
          >
            <PixelIcon name="headphones" />{{ ui.before }}
          </button>
          <button
            v-if="!choices"
            :disabled="busy"
            :aria-pressed="!draft && confirmedTrack === 'c1'"
            @click="act('preview')"
          >
            <PixelIcon name="play" />{{ ui.preview }}
          </button>
        </div>
        <AgentStageBar v-if="waiting" stage="executing" :busy="waiting" :progress="progress" />
        <template v-if="preview && !waiting">
          <div v-if="!choices || confirmedTrack === 'before'" class="native-trial__receipt" role="status">
            {{ receiptText }}
          </div>
          <div class="native-trial__deadline" aria-hidden="true" :class="{ 'native-trial__warning': warning }">
            <i :style="{ transform: `scaleX(${Math.min(1, (secondsLeft * 1000) / LIVE_PREVIEW_TIMEOUT_MS)})` }" />
          </div>
          <div class="native-trial__footer" :class="{ 'native-trial__warning': warning }">
            <span aria-live="off">{{
              confirmedTrack === "before" ? ui.trialRemaining(secondsLeft) : ui.autoRestore(secondsLeft)
            }}</span>
            <button v-if="warning" :disabled="busy" @click="extend">{{ ui.extend }}</button>
            <button v-else class="al-button--ghost" :disabled="busy" data-testid="live-fine-tune" @click="focusFine">
              {{ ui.fineTune }}
            </button>
          </div>
          <div class="audition-deck__commit">
            <button :disabled="busy" data-testid="live-restore" @click="act('restore')">
              <PixelIcon name="reset" />{{ ui.restore }}
            </button>
            <button
              class="lv-primary"
              :disabled="busy || confirmedTrack === 'before'"
              data-testid="live-keep"
              @click="act('keep')"
            >
              {{ ui.keep }}
            </button>
          </div>
        </template>
        <div v-else-if="!waiting" class="native-trial__footer">
          <span>{{ ui.trialHint }}</span
          ><button class="al-button--ghost" :disabled="busy" data-testid="live-cancel" @click="cancelDraft">
            {{ ui.cancel }}
          </button>
        </div>
      </section>
      <p v-if="chat && online">{{ ui.chat }}</p>
      <button v-if="offlineText && !pending && !onlineSending" @click="offlineContinue">
        {{ ui.offlineContinue }}
      </button>
      <LiveOnlinePreview
        v-if="online && !pending"
        :fields="online.fields"
        :param="online.param"
        :model="modelName"
        :sending="onlineSending"
        :disabled="busy || !!reason"
        :error="onlineError ? onlineNotice : ''"
        @send="send"
        @cancel="discardOnline"
      />
      <p
        v-if="
          onlineNotice &&
          !pending &&
          (!onlineError || !online) &&
          (!onlineSending || onlineNotice.startsWith(ui.draftPrefix))
        "
        :role="onlineError ? 'alert' : 'status'"
      >
        {{ onlineNotice }}
      </p>
      <details v-if="!pending" class="live-dock__online">
        <summary>
          {{ ui.online }}<span v-if="selected">{{ selected.name }}</span>
        </summary>
        <p v-if="!gatewayReady">{{ ui.unconfigured }}</p>
        <p v-else-if="!localAgent">{{ ui.configured }}</p>
        <p v-else-if="!selected">{{ ui.selectModel }}</p>
        <div v-if="gatewayReady && !localAgent" class="live-dock__buttons">
          <button :disabled="busy || onlineLoading" @click="loadOnlineModels">{{ ui.loadModels }}</button>
          <select v-if="onlineChoices.length" v-model="onlineModel" :aria-label="ui.model" :disabled="busy">
            <option v-for="item in onlineChoices" :key="item.id" :value="item.id">{{ item.label }}</option>
          </select>
        </div>
        <div class="live-dock__buttons">
          <select v-model="onlineGoal" :aria-label="ui.goal" :disabled="busy" @change="online = undefined">
            <option v-for="[phrase] in goals" :key="phrase" :value="phrase">{{ phrase }}</option>
          </select>
          <button
            :disabled="busy || !!reason"
            @click="
              chat = false;
              previewOnline(onlineGoal);
            "
          >
            {{ ui.generate }}
          </button>
          <button v-if="gatewayReady" :disabled="busy || !!reason" @click="prepareChat(onlineGoal)">
            {{ ui.chatPreview }}
          </button>
        </div>
      </details>
      <template #help="{ fillInput }">
        <div class="live-dock__buttons">
          <button :disabled="busy" @click="request(ui.redo)">{{ ui.redo }}</button>
          <button v-for="text in [ui.noChange, ui.noSound, ui.saveRequest]" :key="text" @click="fillInput(text)">
            {{ text }}
          </button>
        </div>
      </template>
    </LiveAssistantDock>
    <AgentClearDialog :open="clearOpen" @close="clearOpen = false" @confirm="clear" />
  </component>
</template>
