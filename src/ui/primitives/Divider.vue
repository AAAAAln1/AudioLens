<script setup lang="ts">
/**
 * 分隔线：水平 1px 或垂直 1px×16px。
 */
const props = withDefaults(
  defineProps<{
    /** 方向。 */
    orientation?: "horizontal" | "vertical";
  }>(),
  { orientation: "horizontal" },
);
</script>

<template>
  <div
    class="al-divider"
    :class="`al-divider--${props.orientation}`"
    role="separator"
    :aria-orientation="props.orientation"
  ></div>
</template>
