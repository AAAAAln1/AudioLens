<script setup lang="ts">
/**
 * 按钮：主 / 次 / 幽灵 / 危险四种变体，sm / md / lg 三档尺寸。
 *
 * 根元素是真实 `<button>`；loading 时用 12px 环形进度替代图标，并等价禁用。
 */
import { computed } from "vue";
import Icon, { type IconName } from "./Icon.vue";

/** 按钮变体。 */
export type AppButtonVariant = "primary" | "secondary" | "ghost" | "danger";

/** 按钮尺寸。 */
export type AppButtonSize = "sm" | "md" | "lg";

const props = withDefaults(
  defineProps<{
    /** 变体。 */
    variant?: AppButtonVariant;
    /** 尺寸。 */
    size?: AppButtonSize;
    /** 图标；loading 时被环形进度替代。 */
    icon?: IconName;
    /** 图标位置。 */
    iconPosition?: "start" | "end";
    /** 加载中：等价禁用。 */
    loading?: boolean;
    /** 禁用。 */
    disabled?: boolean;
    /** 占满父容器宽度。 */
    block?: boolean;
    /** 原生类型。 */
    type?: "button" | "submit";
  }>(),
  { variant: "secondary", size: "md", iconPosition: "start", type: "button" },
);

const emit = defineEmits<{ click: [event: MouseEvent] }>();

/** 图标尺寸随按钮尺寸变化。 */
const iconSize = computed<14 | 16 | 20>(() => (props.size === "sm" ? 14 : props.size === "lg" ? 20 : 16));

/** loading 等价禁用。 */
const inert = computed<boolean>(() => props.disabled === true || props.loading === true);

/** 无障碍属性：只放已定义的键。 */
const ariaAttrs = computed<Record<string, string>>(() => {
  const attrs: Record<string, string> = {};
  if (inert.value) {
    attrs["aria-disabled"] = "true";
    attrs.tabindex = "-1";
  }
  if (props.loading === true) {
    attrs["aria-busy"] = "true";
  }
  return attrs;
});

/**
 * 派发点击；loading / disabled 时不派发，并阻止默认行为（防止表单提交）。
 *
 * @param event 鼠标事件
 */
function onClick(event: MouseEvent): void {
  if (inert.value) {
    event.preventDefault();
    return;
  }
  emit("click", event);
}
</script>

<template>
  <button
    class="al-button"
    :class="[
      `al-button--${props.variant}`,
      `al-button--${props.size}`,
      { 'al-button--block': props.block, 'al-button--loading': props.loading },
    ]"
    :type="props.type"
    :disabled="props.disabled === true"
    v-bind="ariaAttrs"
    @click="onClick"
  >
    <template v-if="props.iconPosition === 'start'">
      <span v-if="props.loading" class="al-button__spinner" aria-hidden="true"></span>
      <Icon v-else-if="props.icon" class="al-button__icon" :name="props.icon" :size="iconSize" />
    </template>
    <span class="al-button__label"><slot /></span>
    <template v-if="props.iconPosition === 'end'">
      <span v-if="props.loading" class="al-button__spinner" aria-hidden="true"></span>
      <Icon v-else-if="props.icon" class="al-button__icon" :name="props.icon" :size="iconSize" />
    </template>
  </button>
</template>
