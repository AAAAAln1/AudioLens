<script setup lang="ts">
import { nextTick, provide, ref, watch } from "vue";
import AgentChat from "../components/AgentChat.vue";
import SettingsDialog from "../components/SettingsDialog.vue";
import AppButton from "../primitives/AppButton.vue";
import PixelIcon from "../primitives/PixelIcon.vue";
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
const shortcuts = [
  { icon: "star", label: "更清晰", text: "歌声靠前一点，低音别动" },
  { icon: "single", label: "收空间", text: "有点空，空间感收一点" },
  { icon: "studio", label: "轻一半", text: "再轻一半" },
  { icon: "reset", label: "撤销", text: "撤销刚才那步" },
] as const;

// 实时页面只借用工作室的对话界面，不允许触发文件处理。
function unavailable(): never {
  throw Error("STUDIO_UNAVAILABLE");
}
function submit(text: string) {
  help.value = false;
  emit("intent", text);
}
watch(() => props.activity, async () => {
  help.value = false;
  await nextTick();
  if (scroll.value) scroll.value.scrollTop = scroll.value.scrollHeight;
});
</script>

<template>
  <div class="live-dock dawn-theme" :class="{ 'live-dock--web': web }">
    <AgentChat
      :offline-target="target"
      :offline-busy="busy"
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
        <div class="agent-zone__controls"><slot name="controls" /></div>
        <div ref="scroll" class="agent-zone__scroll" role="region" aria-label="调音会话" tabindex="0">
          <slot />
        </div>
        <div v-show="help" class="live-dock__help" @click="help = false">
          <button type="button" aria-label="关闭说明" @click="help = false">×</button>
          <strong>试试这样说</strong>
          <p>点快捷键填入示例，按 Enter 发送，Shift + Enter 换行。</p>
          <slot name="help" :fill-input="fillInput" />
        </div>
        <div class="agent-zone__templates" data-testid="agent-templates">
          <AppButton
            v-for="key in shortcuts"
            :key="key.icon"
            size="sm"
            variant="ghost"
            :title="key.text"
            :aria-pressed="input === key.text"
            :disabled="busy"
            @click="help = false; fillInput(key.text)"
          >
            <PixelIcon :name="key.icon" />{{ key.label }}
          </AppButton>
          <AppButton size="sm" variant="ghost" :aria-expanded="help" @click="help = !help">
            <PixelIcon name="keyboard" />看说明
          </AppButton>
        </div>
      </template>
      <template #privacy>{{ privacy }}</template>
    </AgentChat>
    <Teleport to="body">
      <SettingsDialog :open="settings !== undefined" :start="settings ?? ''" theme="dark" @close="settings = undefined" />
    </Teleport>
  </div>
</template>
