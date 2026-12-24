<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { AGENT_CONFIG, localAgent } from "../../app/agent-config";
import { catalogError, currentModel } from "../../app/agent-models";
import { liveSample } from "../../app/live/model";
import { goals } from "../../app/live/modelGateway";
import { nativeAssistant, type AssistantPort } from "../../app/live/nativeAssistant";
import { transaction, type NativeSnapshot } from "../../app/live/nativeProtocol";
import { parseNativeIntent } from "../../core/live/assistantRules";
import AgentClearDialog from "../components/agent/AgentClearDialog.vue";
import ToggleSwitch from "../primitives/ToggleSwitch.vue";
import LiveAssistantDock from "./LiveAssistantDock.vue";
import LiveAgentScene from "./LiveAgentScene.vue";
import LiveOnlinePreview from "./LiveOnlinePreview.vue";

const props = defineProps<{ port: AssistantPort; output: string; levels: NativeSnapshot["levels"]; panel?: boolean }>();
const emit = defineEmits<{ collapse: []; reset: [] }>();
const {
  ask, act, busy, reason, note, draft, preview, waiting, targetLabel, transcript, pendingSave,
  online, onlineChoices, onlineModel, onlineNotice, onlineLoading, onlineSending, gatewayReady,
  loadOnlineModels, sendOnline, cancelOnline, confirmSave, cancelSave, previewOnline,
} = nativeAssistant(props.port, () => props.levels, { output: () => props.output });
const confirm = ref(true);
const clearOpen = ref(false);
const container = ref<HTMLElement>();
const onlineGoal = ref<string>(goals[0][0]);
const snapshot = computed(() => props.port.snapshot.value);
const pending = computed(() => !!(draft.value || preview.value || pendingSave.value));
const sample = computed(() => snapshot.value && liveSample(snapshot.value, props.levels));
const original = computed(() => snapshot.value?.params.bypass === 1);
const selected = computed(() => gatewayReady.value && !catalogError.value ? currentModel.value : undefined);
const badge = computed(() => preview.value ? "试听中" : selected.value ? "在线建议" : "离线模板");
const activity = computed(() => `${transcript.value.length}:${note.value}:${onlineNotice.value}`);
const visibleMessages = computed(() => transcript.value.filter((item) =>
  item.role !== 'assistant' || !item.text.startsWith('在线建议预览（待确认，未发送）'),
));
const modelName = computed(() => onlineChoices.value.find((item) => item.id === onlineModel.value)?.label ?? '');
const onlineError = computed(() => onlineNotice.value.includes('失败') || onlineNotice.value.includes('超时'));
function discardOnline() {
  cancelOnline();
  online.value = undefined;
  onlineNotice.value = '';
}
async function send() {
  if (!online.value || !onlineModel.value || busy.value) return;
  await sendOnline();
  // 每张确认卡只对应一次发送；失败可以手动重试，成功不保留旧的发送入口。
  if (!onlineError.value) online.value = undefined;
}

// 选择、编辑、验证启用或删除模型都走工作室目录。切换时不沿用上个目标的外发确认。
if (localAgent) {
  watch([selected, () => AGENT_CONFIG.reasoningEffort], ([model], previous) => {
    const choice = model ? { id: model.id, label: model.name } : undefined;
    onlineChoices.value = choice ? [choice] : [];
    onlineModel.value = choice?.id ?? "";
    const prior = previous?.[0];
    if (prior?.id === model?.id && prior?.url === model?.url && prior?.modelId === model?.modelId &&
        previous?.[1] === AGENT_CONFIG.reasoningEffort) return;
    cancelOnline();
    online.value = undefined;
    onlineNotice.value = "";
  }, { immediate: true });
}

function request(text: string) {
  if (busy.value) return;
  // 仅对能明确映射为一个许可目标的指令生成预览，用户原文始终留在本地。
  if (selected.value && !reason.value && !pending.value) {
    const intent = parseNativeIntent(text);
    const exact = goals.find(([phrase]) => phrase === text.trim());
    const speech = intent.kind === "tone" && !intent.width ? intent.speech : undefined;
    const goal = exact ?? goals.find(([, param, sign]) => param === "speech" && sign === speech);
    if (goal) {
      onlineGoal.value = goal[0];
      transcript.value = [...transcript.value.slice(-19), { role: "user", text }];
      previewOnline(goal[0]);
      return;
    }
  }
  const before = draft.value;
  onlineNotice.value = "";
  ask(text);
  // 关闭确认只允许新的本地建议进入试听。联网、保留和另存仍由用户决定。
  if (!confirm.value && draft.value && draft.value !== before && !online.value) act("preview");
}
const comparison = computed(() => {
  const s = snapshot.value;
  if (!s || busy.value || s.state !== "running" || s.emergency || s.outputSuppressed || !s.outputId ||
      s.params.mute || s.params.send0 === 0 || s.params.bypass === undefined) return undefined;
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
function close() {
  if (props.panel) emit("collapse");
  else {
    container.value?.removeAttribute("open");
    container.value?.querySelector("summary")?.focus();
  }
}
function clear() {
  clearOpen.value = false;
  if (!busy.value && !pending.value) emit("reset");
}
</script>
<template>
  <component :is="panel ? 'section' : 'details'" ref="container" class="live-assistant" data-testid="native-assistant">
    <summary v-if="!panel">调音助手</summary>
    <LiveAssistantDock
      :busy="busy"
      :target="targetLabel"
      :badge="badge"
      :activity="activity"
      :privacy="selected ? '在线建议逐次确认 · 音频不上传' : '本地处理 · 音频不上传'"
      @intent="request"
      @collapse="close"
    >
      <template #controls>
        <span class="agent-zone__switch-label">执行前确认</span>
        <ToggleSwitch v-model="confirm" size="sm" label="执行前确认" :disabled="busy || pending" />
        <button v-if="transcript.length && !pending" :disabled="busy" class="live-dock__clear" @click="clearOpen = true">
          清空会话
        </button>
        <span v-else class="agent-zone__policy">{{ confirm ? '确认后试听' : '本地自动试听，可还原' }}</span>
      </template>
      <LiveAgentScene
        v-if="!transcript.length"
        :target="targetLabel"
        :tip="original ? '正在听原声' : reason ? '查看当前声音' : '想让歌声更清晰？'"
        :caption="original ? '切回调音后再调整' : '只调人声，保留低音'"
        :db="sample?.rmsDb ?? null"
        :levels="levels?.[0] ?? snapshot?.levels?.[0] ?? []"
        :action="reason ? '检查声音状态' : selected ? '预览人声调整建议' : '让人声更突出'"
        :compare="original ? '切回调音' : '试听原声'"
        :can-compare="!!comparison"
        :disabled="busy"
        @compare="compare"
        @tune="request(reason ? '怎么没声音' : '歌声靠前一点，低音别动')"
      />
      <template v-else>
        <div class="live-dock__context">{{ targetLabel }}</div>
        <ol class="agent-messages" aria-label="实时助手历史" aria-live="polite">
          <li
v-for="(item, i) in visibleMessages" :key="i" class="agent-messages__item"
            :class="`agent-messages__item--${item.role === 'user' ? 'user' : 'agent'}`" :data-role="item.role">
            {{ item.text }}
          </li>
        </ol>
      </template>
      <p v-if="reason || waiting" role="status">{{ reason || note }}</p>
      <div v-if="!reason && !waiting && pending" class="live-dock__buttons">
        <template v-if="pendingSave">
          <button class="lv-primary" :disabled="busy" @click="confirmSave">确认另存</button>
          <button :disabled="busy" @click="cancelSave">取消</button>
        </template>
        <template v-else-if="preview">
          <button class="lv-primary" :disabled="busy" @click="act('keep')">保留</button>
          <button :disabled="busy" @click="act('restore')">还原</button>
        </template>
        <template v-else-if="draft">
          <button class="lv-primary" :disabled="busy" @click="act('preview')">试听</button>
          <button :disabled="busy" @click="request('还原')">取消</button>
        </template>
      </div>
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
      <p v-if="onlineNotice && !pending && !onlineError" role="status">{{ onlineNotice }}</p>
      <details v-if="!pending" class="live-dock__online">
        <summary>在线建议<span v-if="selected">{{ selected.name }}</span></summary>
        <p v-if="!gatewayReady">在线模型未配置 · 仅预览不发送</p>
        <p v-else-if="!localAgent">本机在线模型已配置 · 逐次确认后发送</p>
        <p v-else-if="!selected">在输入框下方选择或添加模型。</p>
        <div v-if="gatewayReady && !localAgent" class="live-dock__buttons">
          <button :disabled="busy || onlineLoading" @click="loadOnlineModels">读取本机模型列表</button>
          <select v-if="onlineChoices.length" v-model="onlineModel" aria-label="在线模型" :disabled="busy">
            <option v-for="item in onlineChoices" :key="item.id" :value="item.id">{{ item.label }}</option>
          </select>
        </div>
        <div class="live-dock__buttons">
          <select v-model="onlineGoal" aria-label="在线建议短句" :disabled="busy" @change="online = undefined">
            <option v-for="[phrase] in goals" :key="phrase" :value="phrase">{{ phrase }}</option>
          </select>
          <button :disabled="busy || !!reason" @click="previewOnline(onlineGoal)">生成待确认预览</button>
        </div>
        <p v-if="onlineLoading" role="status">正在读取本机模型列表…</p>
        <p v-if="onlineError && !online" role="status">{{ onlineNotice }}</p>
      </details>
      <template #help="{ fillInput }">
        <div class="live-dock__buttons">
          <button :disabled="busy" @click="request('重做')">重做</button>
          <button v-for="text in ['怎么没区别', '怎么没声音', '保存成晚上听歌']" :key="text" @click="fillInput(text)">
            {{ text }}
          </button>
        </div>
      </template>
    </LiveAssistantDock>
    <AgentClearDialog :open="clearOpen" @close="clearOpen = false" @confirm="clear" />
  </component>
</template>
