<script setup lang="ts">
/**
 * 机架单元：模块标题条（LED、名称、讲解、Agent 求助、启用开关）与可折叠主体。
 *
 * 当前没有每模块增益衰减数据源，因此不渲染 GR 读数。
 */
import { computed, ref, useId, watch } from "vue";
import { t } from "../i18n/zh-CN";
import Icon from "./Icon.vue";
import IconButton from "./IconButton.vue";
import LedIndicator from "./LedIndicator.vue";
import ToggleSwitch from "./ToggleSwitch.vue";

const props = withDefaults(
  defineProps<{
    /** 模块标题。 */
    title: string;
    /** 模块是否启用。 */
    enabled: boolean;
    /** 是否展开。 */
    open?: boolean;
    /** 是否选中。 */
    selected?: boolean;
    /** 是否有总开关；常开模块为 false。 */
    hasToggle?: boolean;
    /** 主体内参数数量；缺省时不显示。 */
    paramCount?: number;
    /** 是否显示「讲解」入口。 */
    showExplain?: boolean;
    /** 是否显示「让 Agent 帮我调」入口。 */
    showAskAgent?: boolean;
  }>(),
  { open: true, selected: false, hasToggle: true, paramCount: 0, showExplain: true, showAskAgent: true },
);

const emit = defineEmits<{
  toggle: [];
  "open-change": [open: boolean];
  explain: [];
  "ask-agent": [];
}>();

const titleId = useId();
const bodyId = useId();
const isOpen = ref<boolean>(props.open);

watch(
  () => props.open,
  (value) => {
    isOpen.value = value;
  },
);

const countText = computed<string>(() =>
  props.paramCount > 0 ? t("primitives.paramCount").replace("{count}", String(props.paramCount)) : "",
);

/**
 * 展开或折叠主体。
 */
function toggleOpen(): void {
  isOpen.value = !isOpen.value;
  emit("open-change", isOpen.value);
}
</script>

<template>
  <section
    class="al-unit module-unit module-accordion"
    role="group"
    :class="{ 'al-unit--selected': props.selected }"
    :aria-labelledby="titleId"
  >
    <div class="al-unit__head">
      <button
        :id="titleId"
        type="button"
        class="al-unit__toggle module-accordion__header"
        :aria-expanded="isOpen"
        :aria-controls="bodyId"
        @click="toggleOpen"
      >
        <LedIndicator :state="props.enabled ? 'on' : 'off'" :size="8" />
        <span class="al-unit__title">{{ props.title }}</span>
        <span v-if="countText" class="al-unit__count">{{ countText }}</span>
        <Icon :name="isOpen ? 'chevron-up' : 'chevron-down'" :size="14" />
      </button>
      <div class="al-unit__actions">
        <IconButton
          v-if="props.showExplain"
          icon="help"
          :size="24"
          :label="t('primitives.explain').replace('{label}', props.title)"
          @click="emit('explain')"
        />
        <IconButton
          v-if="props.showAskAgent"
          icon="agent"
          :size="24"
          :label="t('primitives.askAgent').replace('{label}', props.title)"
          @click="emit('ask-agent')"
        />
        <ToggleSwitch
          v-if="props.hasToggle"
          :model-value="props.enabled"
          :label="props.enabled ? t('primitives.moduleEnabled') : t('primitives.moduleBypassed')"
          size="sm"
          @update:model-value="emit('toggle')"
        />
        <span v-else class="al-unit__always" :title="t('primitives.moduleAlwaysOn')">
          {{ t("primitives.moduleAlwaysOn") }}
        </span>
      </div>
    </div>
    <div
      v-show="isOpen"
      :id="bodyId"
      class="al-unit__body module-accordion__panel"
      role="region"
      :aria-labelledby="titleId"
    >
      <slot />
    </div>
  </section>
</template>
