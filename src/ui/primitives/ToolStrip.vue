<script setup lang="ts">
/**
 * 工具条：role="toolbar" 的横向容器，溢出时换行而不是出现横向滚动条。
 *
 * 调用方可用 .al-toolstrip__group 组织按钮组、用 .al-toolstrip__sep 做组间分隔。
 */
const props = defineProps<{
  /** 工具条的可访问名。 */
  ariaLabel: string;
}>();
</script>

<template>
  <div class="al-toolstrip" role="toolbar" :aria-label="props.ariaLabel">
    <slot />
  </div>
</template>
