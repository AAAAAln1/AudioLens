<script setup lang="ts">
/**
 * 状态胶囊：通过 / 需注意 / 未通过 / 提示 / 中性。
 *
 * 旧类名 `.badge--pass / --warn / --fail` 一并输出，兼容既有测试与未迁移的样式。
 */
import { computed } from "vue";

/** 胶囊变体。 */
export type StatusPillVariant = "ok" | "warn" | "error" | "info" | "neutral";

const props = withDefaults(
  defineProps<{
    /** 变体。 */
    variant?: StatusPillVariant;
    /** 悬停提示。 */
    title?: string;
  }>(),
  { variant: "neutral" },
);

/** 旧类名映射；info / neutral 没有对应旧类。 */
const LEGACY_CLASSES: Readonly<Partial<Record<StatusPillVariant, string>>> = {
  ok: "badge badge--pass",
  warn: "badge badge--warn",
  error: "badge badge--fail",
};

/** 兼容类名。 */
const legacyClass = computed<string>(() => LEGACY_CLASSES[props.variant] ?? "");

/** 悬停提示：只放已定义的键。 */
const titleAttrs = computed<Record<string, string>>(() => (props.title ? { title: props.title } : {}));
</script>

<template>
  <span class="al-pill" :class="[`al-pill--${props.variant}`, legacyClass]" v-bind="titleAttrs">
    <slot />
  </span>
</template>
