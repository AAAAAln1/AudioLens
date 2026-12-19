<script setup lang="ts">
/**
 * LED 指示灯：状态由邻近文字表达，自身对读屏隐藏。
 *
 * `busy` 以 1Hz 闪烁（reduced-motion 下常亮），其余状态为静态色。
 */
const props = withDefaults(
  defineProps<{
    /** 状态。 */
    state: "on" | "off" | "busy" | "error";
    /** 直径（像素）。 */
    size?: 6 | 8;
  }>(),
  { size: 6 },
);
</script>

<template>
  <span class="al-led" :class="[`al-led--${props.state}`, `al-led--${props.size}`]" aria-hidden="true"></span>
</template>
