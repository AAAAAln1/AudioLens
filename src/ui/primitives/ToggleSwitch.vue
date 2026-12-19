<script setup lang="ts">
/**
 * 开关：替换原生 checkbox。
 *
 * 根元素是 `button[role="switch"]`；点击与 Space / Enter 都切换，并同时派发提交。
 */
import { computed } from "vue";

const props = withDefaults(
  defineProps<{
    /** 当前值。 */
    modelValue: boolean;
    /** 可访问名。 */
    label: string;
    /** 禁用。 */
    disabled?: boolean;
    /** 尺寸。 */
    size?: "sm" | "md";
  }>(),
  { size: "md" },
);

const emit = defineEmits<{
  "update:modelValue": [value: boolean];
  commit: [value: boolean];
}>();

/** 无障碍属性：只放已定义的键。 */
const ariaAttrs = computed<Record<string, string>>(() => {
  const attrs: Record<string, string> = {
    "aria-label": props.label,
    "aria-checked": String(props.modelValue),
  };
  if (props.disabled === true) {
    attrs["aria-disabled"] = "true";
    attrs.tabindex = "-1";
  }
  return attrs;
});

/** 切换并派发更新与提交。 */
function toggle(): void {
  if (props.disabled === true) {
    return;
  }
  const next = !props.modelValue;
  emit("update:modelValue", next);
  emit("commit", next);
}

/**
 * 键盘切换：Space / Enter。
 *
 * 阻止默认行为，避免浏览器随后补发一次 click 造成重复切换。
 *
 * @param event 键盘事件
 */
function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== " " && event.key !== "Enter") {
    return;
  }
  event.preventDefault();
  toggle();
}
</script>

<template>
  <button
    class="al-switch"
    :class="[`al-switch--${props.size}`, props.modelValue ? 'al-switch--on' : 'al-switch--off']"
    type="button"
    role="switch"
    :disabled="props.disabled === true"
    v-bind="ariaAttrs"
    @click="toggle"
    @keydown="onKeyDown"
  >
    <span class="al-switch__thumb" aria-hidden="true"></span>
  </button>
</template>
