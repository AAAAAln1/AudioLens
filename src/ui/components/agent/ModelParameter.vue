<script setup lang="ts">
import { computed, useId } from "vue";
import { MODEL_LIMITS } from "../../../core/llm/models";
import { t } from "../../i18n/zh-CN";

const props = defineProps<{ field: keyof typeof MODEL_LIMITS; value: number | undefined }>();
const emit = defineEmits<{ change: [value: number | undefined]; invalid: [] }>();
const inputId = useId();
const limits = computed(() => MODEL_LIMITS[props.field]);
const name = computed(() => t(`models.${props.field}`));
const hint = computed(() => t(`models.${props.field}Hint`));

// 推子留出第零格表示不传参数。Token 用常用档位，数字框仍可录入范围内的任意整数。
const steps = computed(() => {
  const { min, max, step } = limits.value;
  if (props.field === "maxTokens") return [min, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, max];
  return Array.from({ length: Math.round((max - min) / step) + 1 }, (_, i) => Number((min + i * step).toFixed(2)));
});
const index = computed(() => {
  const value = props.value;
  if (value === undefined) return 0;
  const next = steps.value.findIndex((n) => n >= value);
  return next < 0 ? steps.value.length : next + 1;
});
const number = computed({
  get: () => props.value ?? "",
  set: (value: string | number) => emit("change", typeof value === "number" ? value : undefined),
});
function slide(event: Event) {
  const position = (event.target as HTMLInputElement).valueAsNumber;
  emit("change", steps.value[position - 1]);
}
</script>

<template>
  <div class="model-parameter" :class="{ 'model-parameter--set': index > 0 }" :title="hint">
    <label :for="inputId">{{ name }}</label>
    <input
      :id="inputId"
      v-model.number="number"
      type="number"
      :name="field"
      v-bind="limits"
      :placeholder="t('models.automatic')"
      :title="`${hint} · ${limits.min} – ${limits.max}`"
      :aria-description="hint"
      @invalid="emit('invalid')"
    />
    <input
      type="range"
      min="0"
      :max="steps.length"
      :value="index"
      :style="{ '--position': `${(index * 100) / steps.length}%` }"
      :aria-label="`${t('models.adjust')} ${name}`"
      :aria-valuetext="value === undefined ? t('models.default') : String(value)"
      :title="`${hint} · ${t('models.slideHint')}`"
      @input="slide"
      @dblclick="emit('change', undefined)"
    />
  </div>
</template>
