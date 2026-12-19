<script setup lang="ts">
/**
 * 面板：带 24px 标题条与可选右侧动作区的 section。
 */
import { computed, useId, useSlots } from "vue";

const props = defineProps<{
  /** 面板标题。 */
  title: string;
}>();

const slots = useSlots();
const titleId = useId();
const hasActions = computed<boolean>(() => slots.actions !== undefined);
</script>

<template>
  <section class="al-panel" :aria-labelledby="titleId">
    <header class="al-panel__header">
      <h3 :id="titleId" class="al-panel__title">{{ props.title }}</h3>
      <div v-if="hasActions" class="al-panel__actions">
        <slot name="actions" />
      </div>
    </header>
    <div class="al-panel__body">
      <slot />
    </div>
  </section>
</template>
