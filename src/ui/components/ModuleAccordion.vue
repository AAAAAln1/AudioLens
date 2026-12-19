<script setup lang="ts">
/**
 * 折叠模块。
 */
import { ref, useId } from "vue";
import { t } from "../i18n/zh-CN";

const props = withDefaults(
  defineProps<{
    title: string;
    defaultOpen?: boolean;
  }>(),
  { defaultOpen: false },
);

const open = ref<boolean>(props.defaultOpen);
const headerId = `accordion-header-${useId()}`;
const panelId = `accordion-panel-${useId()}`;

/**
 * 切换展开状态。
 */
function toggle(): void {
  open.value = !open.value;
}
</script>

<template>
  <div class="module-accordion">
    <button
      :id="headerId"
      type="button"
      class="module-accordion__header"
      :aria-expanded="open"
      :aria-controls="panelId"
      @click="toggle"
    >
      <span>{{ props.title }}</span>
      <span class="module-accordion__indicator">{{ open ? t("accordion.collapse") : t("accordion.expand") }}</span>
    </button>
    <div v-show="open" :id="panelId" class="module-accordion__panel" role="region" :aria-labelledby="headerId">
      <slot />
    </div>
  </div>
</template>
