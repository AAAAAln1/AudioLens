<script setup lang="ts">
/**
 * 清空会话二次确认对话框。
 *
 * 从 AgentChat 抽出（保证单文件 ≤500 行）；确认后由父组件调用 `useAgent().clear()`。
 */
import { t } from "../../i18n/zh-CN";
import AppButton from "../../primitives/AppButton.vue";
import Dialog from "../../primitives/Dialog.vue";

defineProps<{
  /** 是否打开。 */
  open: boolean;
}>();

const emit = defineEmits<{
  close: [];
  confirm: [];
}>();
</script>

<template>
  <Dialog :open="open" :title="t('agent.clear.title')" size="sm" @close="emit('close')">
    <p class="agent-zone__dialog-text">{{ t("agent.clear.note") }}</p>
    <template #footer>
      <div class="agent-zone__dialog-actions">
        <AppButton variant="secondary" @click="emit('close')">{{ t("agent.clear.cancel") }}</AppButton>
        <AppButton variant="primary" data-testid="agent-clear-confirm" @click="emit('confirm')">
          {{ t("agent.clear.confirm") }}
        </AppButton>
      </div>
    </template>
  </Dialog>
</template>
