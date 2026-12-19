<script setup lang="ts">
import { computed } from "vue";
import { catalog } from "../../../app/agent-models";
import { allowsEffort, CUSTOM_EFFORTS, type ModelDraft, type ReasoningEffort } from "../../../core/llm/models";
import { t } from "../../i18n/zh-CN";
const props = defineProps<{ id?: string; draft?: ModelDraft; value: ReasoningEffort | undefined }>();
const profile = computed(() => props.draft ?? catalog.models.find(({ id }) => id === props.id));
const emit = defineEmits<{ change: [effort: ReasoningEffort] }>();
</script>

<template>
  <div class="model-efforts" role="group" :aria-label="t('models.effort')">
    <button
      v-for="(label, effort, index) in CUSTOM_EFFORTS"
      :key="effort"
      type="button"
      :disabled="!allowsEffort(profile, effort)"
      :aria-pressed="value === effort"
      @click="emit('change', effort)"
    >
      <svg class="model-efforts__meter" viewBox="0 0 28 17" aria-hidden="true" shape-rendering="crispEdges">
        <path v-if="!index" d="M3 11h5V7h4V4h4v3h4v4h5" stroke="currentColor" fill="none" stroke-width="2" />
        <template v-else>
          <path
            v-for="n in 5"
            :key="n"
            :d="`M${5 * n - 1} 16v-${n * 3}`"
            :class="{ 'model-efforts__peak--lit': n <= index }"
            stroke="currentColor"
            stroke-width="3"
            stroke-dasharray="2 1"
            :style="{ animationDelay: `${n * 28}ms` }"
          />
        </template>
      </svg>
      {{ label }}
    </button>
  </div>
</template>
