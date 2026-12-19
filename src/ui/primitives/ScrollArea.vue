<script setup lang="ts">
/**
 * 滚动区：可聚焦的 region，细滚动条。
 *
 * min-height: 0 让它在 flex / grid 容器中正确收缩。
 */
const props = defineProps<{
  /** 区域的可访问名。 */
  label: string;
}>();
</script>

<template>
  <div class="al-scroll" role="region" tabindex="0" :aria-label="props.label">
    <slot />
  </div>
</template>
