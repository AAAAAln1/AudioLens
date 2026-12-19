<script setup lang="ts">
/**
 * 图标按钮：正方形、只含图标。
 *
 * `label` 同时写入 `aria-label` 与原生 `title`（浏览器自带悬停提示）。
 */
import { computed } from "vue";
import Icon, { type IconName } from "./Icon.vue";

const props = withDefaults(
  defineProps<{
    /** 图标。 */
    icon: IconName;
    /** 边长（像素）。 */
    size?: 24 | 28 | 32;
    /** 可访问名，同时作为悬停提示。 */
    label: string;
    /** 禁用。 */
    disabled?: boolean;
  }>(),
  { size: 28 },
);

const emit = defineEmits<{ click: [event: MouseEvent] }>();

/** 图标尺寸随按钮边长变化。 */
const iconSize = computed<14 | 16 | 20>(() => (props.size === 24 ? 14 : props.size === 32 ? 20 : 16));

/** 无障碍属性：只放已定义的键。 */
const ariaAttrs = computed<Record<string, string>>(() => {
  const attrs: Record<string, string> = { "aria-label": props.label, title: props.label };
  if (props.disabled === true) {
    attrs["aria-disabled"] = "true";
    attrs.tabindex = "-1";
  }
  return attrs;
});

/**
 * 派发点击；disabled 时不派发，并阻止默认行为。
 *
 * @param event 鼠标事件
 */
function onClick(event: MouseEvent): void {
  if (props.disabled === true) {
    event.preventDefault();
    return;
  }
  emit("click", event);
}
</script>

<template>
  <button
    class="al-icon-button"
    :class="`al-icon-button--${props.size}`"
    type="button"
    :disabled="props.disabled === true"
    v-bind="ariaAttrs"
    @click="onClick"
  >
    <Icon :name="props.icon" :size="iconSize" />
  </button>
</template>
