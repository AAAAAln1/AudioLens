<script setup lang="ts">
import AppButton from "../primitives/AppButton.vue";
/**
 * 窄屏底部导航：每项命中区不小于 44px。
 */
import type { AppView } from "../types";
import { t } from "../i18n/zh-CN";

const props = defineProps<{
  mobileFinish?: boolean;
  items: readonly { view: AppView; label: string }[];
  active: AppView;
}>();

const emit = defineEmits<{ library: []; agent: []; navigate: [view: AppView] }>();
</script>

<template>
  <nav class="workbench__mobile-nav" role="navigation" :aria-label="t('workbench.nav')">
    <button
      v-for="item in props.mobileFinish ? items.filter((step) => step.view !== 'workspace') : items"
      :key="item.view"
      type="button"
      class="workbench__mobile-nav-item"
      :class="{ 'workbench__mobile-nav-item--active': active === item.view }"
      :aria-current="active === item.view ? 'page' : false"
      @click="emit('navigate', item.view)"
    >
      {{ item.label }}
    </button>
  </nav>
  <AppButton
    class="library-toggle"
    variant="ghost"
    icon="wave"
    :aria-label="t('ink.library')"
    @click="emit('library')"
  /><AppButton
    class="console__agent-fab"
    variant="ghost"
    icon="agent"
    data-testid="agent-fab"
    :aria-label="t('console.agentToggle.show')"
    @click="emit('agent')"
  />
</template>
