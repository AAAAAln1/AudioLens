<script setup lang="ts">
import { nextTick, provide, ref, watch } from "vue";
import AgentChat from "../components/AgentChat.vue";
import SettingsDialog from "../components/SettingsDialog.vue";
import AppButton from "../primitives/AppButton.vue";
import PixelIcon from "../primitives/PixelIcon.vue";
import { liveText } from "../i18n/catalog/live";
import "./live-assistant.css";

const props = defineProps<{
  target: string;
  busy: boolean;
  badge: string;
  privacy: string;
  activity: string;
  web?: boolean;
  disabled?: boolean;
}>();
const emit = defineEmits<{ intent: [text: string]; collapse: [] }>();
// 主题只在这个助手的组件树内传递，弹出到 body 的菜单和弹窗也沿用它。
provide("liveAssistant", true);
const settings = ref<string>();
const scroll = ref<HTMLElement>();
const help = ref(false);
const inputHeight = ref(108);
const copy = liveText.conversation;

// 实时页面只借用工作室的对话界面，不允许触发文件处理。
function unavailable(): never {
  throw Error("STUDIO_UNAVAILABLE");
}
function submit(text: string) {
  help.value = false;
  emit("intent", text);
}
watch(
  () => props.activity,
  async () => {
    help.value = false;
    await nextTick();
    if (scroll.value) scroll.value.scrollTop = scroll.value.scrollHeight;
  },
);
</script>

<template>
  <div class="live-dock dawn-theme" :class="{ 'live-dock--web': web }">
    <AgentChat
      :offline-target="target"
      :offline-busy="busy"
      :offline-activity="activity"
      :offline-disabled="!!disabled"
      :agent-input-height="inputHeight"
      :offline-badge="badge"
      :params="{}"
      :apply-params="unavailable"
      :restore-params="unavailable"
      :get-result-fingerprint="() => null"
      @agent-input-height="inputHeight = $event"
      @open-settings="settings = $event ?? ''"
      @offline-intent="submit"
      @collapse="emit('collapse')"
    >
      <template #default="{ input, fillInput }">
        <div class="agent-zone__controls"><slot name="controls" :input="input" :fill-input="fillInput" /></div>
        <div ref="scroll" class="agent-zone__scroll" role="region" :aria-label="copy.label" tabindex="0">
          <slot :input="input" />
        </div>
        <div v-show="help" class="live-dock__help" @click="help = false">
          <button type="button" :aria-label="copy.closeHelp" @click="help = false">×</button>
          <strong>{{ copy.examplesTitle }}</strong>
          <p>{{ copy.help }}</p>
          <slot name="help" :fill-input="fillInput" />
        </div>
        <div class="agent-zone__templates" data-testid="agent-templates">
          <AppButton
            v-for="key in copy.shortcuts"
            :key="key.icon"
            size="sm"
            variant="ghost"
            :title="key.text"
            :aria-pressed="input === key.text"
            :disabled="busy"
            @click="
              help = false;
              fillInput(key.text);
            "
          >
            <PixelIcon :name="key.icon" />{{ key.label }}
          </AppButton>
          <AppButton size="sm" variant="ghost" :aria-expanded="help" @click="help = !help">
            <PixelIcon name="keyboard" />{{ copy.showHelp }}
          </AppButton>
        </div>
      </template>
      <template #privacy>{{ privacy }}</template>
    </AgentChat>
    <Teleport to="body">
      <SettingsDialog
        :open="settings !== undefined"
        :start="settings ?? ''"
        theme="dark"
        @close="settings = undefined"
      />
    </Teleport>
  </div>
</template>
