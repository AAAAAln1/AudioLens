<script setup lang="ts">
import { ref } from "vue";
import { AGENT_CONFIG, AGENT_CONFIG_LOAD, runtimeParameters, saveRuntimeParameters } from "../../../app/agent-config";
import { AGENT_CONFIG_LIMITS } from "../../../core/llm/gateway";
import { t } from "../../i18n/zh-CN";
import AppButton from "../../primitives/AppButton.vue";

const draft = ref(runtimeParameters(AGENT_CONFIG));
const notice = ref("");
const failed = ref(false);

function save() {
  try {
    saveRuntimeParameters(draft.value);
    failed.value = false;
    notice.value = t("agent.settings.saved");
  } catch (error) {
    failed.value = true;
    notice.value = error instanceof Error ? error.message : t("agent.settings.saveFailed");
  }
}
</script>

<template>
  <form class="agent-settings" data-testid="agent-status" @submit.prevent="save" @input="notice = ''">
    <div class="agent-settings__limits">
      <label v-for="(limits, field) in AGENT_CONFIG_LIMITS" :key="field">
        {{ t(`agent.settings.${field}`) }}
        <input v-model.number="draft[field]" type="number" :name="field" v-bind="limits" step="1" required />
        <small>
          {{ limits.min }} – {{ limits.max }}
          <template v-if="field === 'maxTurns'"> · {{ t("agent.settings.unlimitedTurns") }}</template>
        </small>
      </label>
    </div>
    <div class="agent-settings__actions">
      <span role="status" :class="{ 'settings-dialog__error': notice ? failed : AGENT_CONFIG_LOAD.errors.length }">
        {{ notice || AGENT_CONFIG_LOAD.errors[0] }}
      </span>
      <AppButton type="submit" variant="primary">{{ t("agent.settings.save") }}</AppButton>
    </div>
  </form>
</template>

<style scoped>
.agent-settings {
  display: grid;
  gap: 18px;
  font-size: 13px;
  color: var(--color-text);
}
.agent-settings__limits {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(96px, 1fr));
  gap: 12px;
}
label {
  display: grid;
  gap: 6px;
  min-width: 0;
}
input {
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
  min-height: 36px;
  padding: 6px;
  font: inherit;
  color: inherit;
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-sm);
  background: var(--color-inset);
}
input:focus-visible {
  outline: 2px solid var(--color-accent);
}
small {
  color: var(--color-text-muted);
}
.agent-settings__actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  color: var(--color-status-ok);
}
</style>
