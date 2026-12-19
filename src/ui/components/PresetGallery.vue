<script setup lang="ts">
/**
 * 预设和强度只在本地暂选，确认增强时一起提交，避免浏览预设触发音频处理。
 */
import { computed, ref } from "vue";
import type { BuiltInPreset, PresetIntensity } from "../../core/params/builtin-presets";
import { PRESET_INTENSITIES } from "../../core/params/builtin-presets";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";
import Icon from "../primitives/Icon.vue";
import SegmentedControl, { type SegmentedOption } from "../primitives/SegmentedControl.vue";

const props = defineProps<{
  presets: readonly BuiltInPreset[];
  intensity: PresetIntensity;
  activeId: string | null;
  busy: boolean;
  resultSummary: string | null;
  undoAvailable: boolean;
}>();

const emit = defineEmits<{
  apply: [id: string, intensity: PresetIntensity];
  undo: [];
}>();

const selectedId = ref(props.activeId ?? "general-enhance");
const intensity = ref(props.intensity);
const selected = computed(() => props.presets.find((preset) => preset.id === selectedId.value) ?? props.presets[0]);

/** 强度选项：处理中全部禁用。 */
const intensityOptions = computed<readonly SegmentedOption[]>(() =>
  PRESET_INTENSITIES.map((entry) => ({
    value: entry.id,
    label: entry.label,
    ...(props.busy ? { disabled: true } : {}),
  })),
);

/**
 * 分类文案。
 *
 * @param category 分类
 * @returns 文案
 */
function categoryLabel(category: BuiltInPreset["category"]): string {
  return t(`preset.category.${category}`, category);
}

/**
 * 只接受预设库定义的强度。
 *
 * @param value 分段控件取值
 */
function onIntensityCommit(value: string): void {
  const entry = PRESET_INTENSITIES.find((item) => item.id === value);
  if (entry && !props.busy) intensity.value = entry.id;
}
</script>

<template>
  <section v-if="selected" class="preset-gallery" data-testid="preset-gallery" :aria-label="t('preset.galleryTitle')">
    <div class="preset-gallery__bank">
      <h3 class="preset-gallery__heading"><span aria-hidden="true">01</span>{{ t("preset.bank") }}</h3>
      <div class="preset-gallery__grid" role="group" :aria-label="t('preset.bank')">
        <button
          v-for="preset in props.presets"
          :key="preset.id"
          type="button"
          class="preset-gallery__card"
          :data-testid="`preset-card-${preset.id}`"
          :aria-label="preset.name"
          :aria-pressed="selected.id === preset.id"
          :disabled="props.busy"
          :title="preset.description"
          @click="selectedId = preset.id"
        >
          <span class="preset-gallery__category">{{ categoryLabel(preset.category) }}</span>
          <span class="preset-gallery__name">{{ preset.name }}</span>
          <Icon v-if="selected.id === preset.id" name="check" :size="16" />
        </button>
      </div>
      <p class="preset-gallery__description" aria-live="polite">{{ selected.description }}</p>
    </div>
    <div class="preset-gallery__intensity">
      <h3 class="preset-gallery__heading"><span aria-hidden="true">02</span>{{ t("preset.strength") }}</h3>
      <SegmentedControl
        :model-value="intensity"
        :options="intensityOptions"
        v-bind="{ ariaLabel: t('preset.intensity') }"
        @commit="onIntensityCommit"
      />
      <p class="preset-gallery__choice" aria-live="polite">
        {{ selected.name }} · {{ t(`preset.intensity.${intensity}`) }}{{ t("preset.intensitySuffix") }}
      </p>
      <AppButton
        size="lg"
        variant="primary"
        icon="agent"
        block
        :loading="props.busy"
        data-testid="preset-apply-general-enhance"
        @click="emit('apply', selected.id, intensity)"
      >
        {{ t("preset.oneClick") }}
      </AppButton>
    </div>

    <div
      v-if="props.resultSummary"
      class="preset-gallery__result"
      data-testid="preset-result"
      role="status"
      aria-live="polite"
    >
      <p class="preset-gallery__result-text">{{ props.resultSummary }}</p>
      <AppButton
        v-if="props.undoAvailable"
        :disabled="props.busy"
        size="sm"
        variant="secondary"
        data-testid="preset-undo"
        @click="emit('undo')"
      >
        {{ t("preset.undo") }}
      </AppButton>
    </div>
  </section>
</template>
