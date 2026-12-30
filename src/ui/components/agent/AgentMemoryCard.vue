<script setup lang="ts">
/**
 * 偏好保存确认卡：展示人话摘要、适用范围、覆盖差异与本地边界，确认前不写入。
 */
import { computed } from "vue";
import { studioAgent as s } from "../../i18n/catalog/studioAgent";
import type { MemoryCardView, MemoryDraft } from "../../../app/agent-vnext/studio-views";
import { MEMORY_DIMENSIONS } from "../../../app/agent-vnext/studio-views";
import type { TasteDirection, TasteStrength } from "../../../core/agent/vnext/preference-records";
import AppButton from "../../primitives/AppButton.vue";

const props = defineProps<{
  card: MemoryCardView;
  saving?: boolean;
}>();

const emit = defineEmits<{
  update: [patch: Partial<MemoryDraft>];
  confirm: [];
  cancel: [];
}>();

const hasDevice = computed(() => Boolean(props.card.draft.deviceKey));
const hasPurpose = computed(() => Boolean(props.card.draft.purpose));
const scope = computed({
  get: () => props.card.draft.scope,
  set: (value: MemoryDraft["scope"]) => emit("update", { scope: value }),
});
const dimension = computed({
  get: () => props.card.draft.dimension,
  set: (value: string) => emit("update", { dimension: value }),
});
const direction = computed({
  get: () => props.card.draft.direction,
  set: (value: TasteDirection) => emit("update", { direction: value }),
});
const strength = computed({
  get: () => props.card.draft.strength,
  set: (value: TasteStrength) => emit("update", { strength: value }),
});
</script>

<template>
  <fieldset class="agent-memory" data-testid="agent-memory-card" :disabled="Boolean(saving)">
    <legend class="agent-memory__title">{{ s.memory }}</legend>
    <p class="agent-memory__summary" data-testid="agent-memory-summary">{{ props.card.summary }}</p>
    <div class="agent-memory__grid">
      <label class="agent-memory__field">
        <span>{{ s.dimension }}</span>
        <select v-model="dimension" data-testid="agent-memory-dimension">
          <option v-for="item in MEMORY_DIMENSIONS" :key="item.id" :value="item.id">{{ item.label }}</option>
        </select>
      </label>
      <label class="agent-memory__field">
        <span>{{ s.direction }}</span>
        <select v-model="direction" data-testid="agent-memory-direction">
          <option value="more">{{ s.more }}</option>
          <option value="less">{{ s.less }}</option>
        </select>
      </label>
      <label class="agent-memory__field">
        <span>{{ s.strength }}</span>
        <select v-model="strength" data-testid="agent-memory-strength">
          <option value="slight">{{ s.slight }}</option>
          <option value="moderate">{{ s.moderate }}</option>
          <option value="clear">{{ s.clear }}</option>
        </select>
      </label>
      <label class="agent-memory__field">
        <span>{{ s.scope }}</span>
        <select v-model="scope" data-testid="agent-memory-scope">
          <option value="purpose" :disabled="!hasPurpose">{{ s.purpose }}</option>
          <option value="device" :disabled="!hasDevice">{{ s.device }}</option>
          <option value="device-purpose" :disabled="!hasDevice || !hasPurpose">{{ s.devicePurpose }}</option>
          <option value="common">{{ s.common }}</option>
        </select>
      </label>
    </div>
    <p class="agent-memory__scope" data-testid="agent-memory-scope-text">{{ props.card.scopeText }}</p>
    <p class="agent-memory__source">{{ props.card.sourceText }} · {{ s.privacy }}</p>
    <p v-if="props.card.conflictNote" class="agent-memory__conflict" data-testid="agent-memory-conflict">
      {{ props.card.conflictNote }}
    </p>
    <p v-if="props.card.existingSummary" class="agent-memory__existing">
      {{ s.existing }}：{{ props.card.existingSummary }} · {{ s.revision }} {{ props.card.existingRevision }}
    </p>
    <p v-if="!props.card.canConfirm" class="agent-memory__error">{{ props.card.confirmDisabledReason }}</p>
    <div class="agent-memory__actions">
      <AppButton
        size="sm"
        variant="primary"
        data-testid="agent-memory-confirm"
        :disabled="!props.card.canConfirm"
        @click="emit('confirm')"
      >
        {{ s.confirm }}
      </AppButton>
      <AppButton size="sm" variant="secondary" data-testid="agent-memory-cancel" @click="emit('cancel')">
        {{ s.cancel }}
      </AppButton>
    </div>
  </fieldset>
</template>

<style scoped>
.agent-memory {
  border: 1px solid #2f6fed;
  border-radius: 10px;
  padding: 10px 12px;
  margin: 8px 0;
  display: grid;
  gap: 6px;
}
.agent-memory__title {
  margin: 0;
  font-size: 13px;
}
.agent-memory__summary {
  margin: 0;
  font-weight: 600;
}
.agent-memory__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 6px;
}
.agent-memory__field {
  display: grid;
  gap: 2px;
  font-size: 12px;
}
.agent-memory__field select {
  font: inherit;
  padding: 2px 4px;
}
.agent-memory__scope,
.agent-memory__source,
.agent-memory__existing {
  margin: 0;
  font-size: 12px;
  color: color-mix(in srgb, CanvasText 70%, transparent);
}
.agent-memory__conflict {
  margin: 0;
  font-size: 12px;
  color: #b45309;
}
.agent-memory__error {
  margin: 0;
  font-size: 12px;
  color: #b42318;
}
.agent-memory__actions {
  display: flex;
  gap: 6px;
}
</style>
