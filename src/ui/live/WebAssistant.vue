<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import type { LiveSession } from "../../app/live/session";
import AgentClearDialog from "../components/agent/AgentClearDialog.vue";
import { liveText as l } from "../i18n/catalog/live";
import { nativeAssistantText as ui } from "../i18n/catalog/nativeControls";
import LiveAssistantDock from "./LiveAssistantDock.vue";
import type { useWebAudition } from "./webAudition";
import WebOnline from "./WebOnline.vue";

const props = defineProps<{
  session: LiveSession;
  audition: ReturnType<typeof useWebAudition>;
  disabled: boolean;
  visible: boolean;
}>();
const {
  query,
  card,
  state,
  note,
  rejected,
  labels,
  temporary,
  uncertain,
  confirmSnapshot,
  closing,
  canKeep,
  ask,
  play,
  keep,
  restore,
  discard,
  extend,
  clear,
  transcript,
} = props.audition;
const a = l.webTrial;
const panel = ref<HTMLDetailsElement>();
const open = ref(true);
const clearOpen = ref(false);
const busy = computed(() => closing.value || !!state.value?.flight);
const target = computed(() => props.session.current?.name || l.channels[props.session.selected] || l.source);
const latest = computed(() => transcript.value.at(-1)?.id);
const activity = computed(() => `${latest.value}-${state.value?.phase}-${state.value?.warning}-${!!card.value}`);
watch(
  latest,
  async () => {
    if (!rejected.value || !open.value || !props.visible) return;
    await nextTick();
    panel.value?.querySelector('[role="alert"]')?.scrollIntoView?.({ block: "center" });
  },
  { flush: "post" },
);
function toggle() {
  open.value = !!panel.value?.open;
  if (!open.value) void restore();
}
function collapse() {
  if (!panel.value) return;
  panel.value.open = false;
  toggle();
  panel.value.querySelector("summary")?.focus();
}
function request(text: string) {
  query.value = text;
  ask();
  query.value = "";
}
async function clearSession(fillInput: (text: string) => void) {
  clearOpen.value = false;
  if (await clear()) fillInput("");
}
</script>
<template>
  <details ref="panel" open class="live-assistant" data-testid="web-agent-panel" @toggle.self="toggle">
    <summary>
      <i class="lv-cat" aria-hidden="true" /><span class="lv-kicker">03</span>{{ ui.title }}
      <small>{{ target }}</small>
    </summary>
    <LiveAssistantDock
      web
      :target="target"
      :busy="busy"
      :disabled="disabled || uncertain"
      :badge="card?.online ? a.onlineBadge : l.conversation.offline"
      :activity="activity"
      :privacy="card?.online ? a.onlineSource : ui.localPrivacy"
      @intent="request"
      @collapse="collapse"
    >
      <template #controls="{ input, fillInput }">
        <span class="agent-zone__switch-label">{{ ui.manual }}</span>
        <button
          v-if="transcript.length || input"
          class="live-dock__clear"
          data-testid="web-agent-clear"
          :disabled="closing || uncertain"
          @click="clearOpen = true"
        >
          {{ ui.clear }}
        </button>
        <span v-else class="agent-zone__policy">{{ ui.automatic }}</span>
        <AgentClearDialog :open="clearOpen" @close="clearOpen = false" @confirm="clearSession(fillInput)" />
      </template>
      <template #default="{ input }">
        <p v-if="!transcript.length">{{ session.current ? a.prompt : l.navigation.welcome }}</p>
        <ol v-else class="agent-messages" :aria-label="ui.history" aria-live="polite">
          <li
            v-for="item in transcript"
            :key="item.id"
            class="agent-messages__item"
            :class="`agent-messages__item--${item.role}`"
            :data-role="item.role"
            :role="item.id === latest && rejected && note ? 'alert' : 'listitem'"
          >
            {{ item.text }}
          </li>
        </ol>
        <p v-if="busy || note" class="live-dock__agent-status" role="status">
          {{ busy ? ui.processingTrial : note }}
        </p>
        <div v-if="card" data-testid="web-audition">
          <p v-if="temporary" role="status">
            {{ state?.phase === "preview" ? a.live : "" }} {{ state?.warning ? a.warning : state?.message }}
          </p>
          <div class="live-dock__buttons">
            <button data-testid="web-before" :disabled="disabled || closing" @click="play('0')">{{ a.before }}</button>
            <button
              v-for="(_, i) in labels"
              :key="i"
              :data-testid="`web-audition-${i + 1}`"
              :disabled="disabled || closing"
              :aria-pressed="state?.phase === 'preview' && state.activeId === String(i + 1)"
              @click="play(String(i + 1))"
            >
              {{ a.listen }} {{ i + 1 }}
            </button>
            <button v-if="state?.warning" data-testid="web-extend" :disabled="disabled || busy" @click="extend">
              {{ ui.extend }}
            </button>
            <button class="lv-primary" data-testid="web-keep" :disabled="disabled || !canKeep" @click="keep">
              {{ a.keep }}
            </button>
            <button :disabled="closing" data-testid="web-restore" @click="discard()">
              {{ temporary ? a.restore : l.reject }}
            </button>
            <button :disabled="disabled || busy" @click="panel?.querySelector('textarea')?.focus()">
              {{ a.refine }}
            </button>
          </div>
        </div>
        <button
          v-if="uncertain"
          data-testid="web-confirm-snapshot"
          :disabled="
            disabled ||
            session.transactionPending ||
            session.emergency ||
            !!session.params.bypass ||
            !!session.params.mute
          "
          @click="confirmSnapshot"
        >
          {{ a.confirmSnapshot }}
        </button>
        <!-- 直接使用聊天框草稿，编辑、快捷填入和发送清空都会撤销旧的单次授权。 -->
        <WebOnline
          v-if="visible && open && !disabled && !card && !uncertain && !clearOpen"
          class="live-dock__online"
          :session="session"
          :query="input"
          @proposal="audition.present($event, true)"
        />
      </template>
      <template #help="{ fillInput }">
        <div class="live-dock__buttons">
          <button v-for="q in [...l.conversation.examples, l.noSound]" :key="q" @click="fillInput(q)">{{ q }}</button>
        </div>
      </template>
    </LiveAssistantDock>
  </details>
</template>
