<script setup lang="ts">
/**
 * 空状态：图标 + 标题 + 说明 + 可选操作区（默认插槽）。
 */
import Icon, { type IconName } from "./Icon.vue";

const props = defineProps<{
  /** 图标名；缺省时不渲染图标。 */
  icon?: IconName;
  /** 标题。 */
  title: string;
  /** 说明；缺省时不渲染。 */
  description?: string;
}>();
</script>

<template>
  <div class="al-empty">
    <Icon v-if="props.icon" class="al-empty__icon" :name="props.icon" :size="20" />
    <p class="al-empty__title">{{ props.title }}</p>
    <p v-if="props.description" class="al-empty__description">{{ props.description }}</p>
    <div class="al-empty__actions"><slot /></div>
  </div>
</template>
