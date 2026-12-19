<script setup lang="ts">
/**
 * 分段控件：选项 ≤ 5 个时替换原生 `<select>`。
 *
 * Roving tabindex：只有选中段可被 Tab 聚焦；方向键在可用段之间循环移动并选中，Home / End 到首尾可用段。
 */
import { computed, ref } from "vue";
import Icon, { type IconName } from "./Icon.vue";

/** 分段选项。 */
export interface SegmentedOption {
  /** 取值。 */
  value: string;
  /** 文字。 */
  label: string;
  /** 前缀图标。 */
  icon?: IconName;
  /** 禁用：不可选、不可聚焦。 */
  disabled?: boolean;
}

const props = withDefaults(
  defineProps<{
    /** 当前值。 */
    modelValue: string;
    /** 选项。 */
    options: readonly SegmentedOption[];
    /** 尺寸。 */
    size?: "sm" | "md";
    /** 分组可访问名。 */
    ariaLabel: string;
  }>(),
  { size: "md" },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
  commit: [value: string];
}>();

const root = ref<HTMLElement | null>(null);

/** 图标尺寸随控件尺寸变化。 */
const iconSize = computed<14 | 16>(() => (props.size === "sm" ? 14 : 16));

/** 选中段下标；未命中为 -1。 */
const selectedIndex = computed<number>(() => props.options.findIndex((option) => option.value === props.modelValue));

/** 可被 Tab 聚焦的段：选中段优先，否则第一个可用段。 */
const tabStop = computed<number>(() => {
  const selected = props.options[selectedIndex.value];
  if (selected && selected.disabled !== true) {
    return selectedIndex.value;
  }
  return props.options.findIndex((option) => option.disabled !== true);
});

/**
 * 判断段是否可选。
 *
 * @param index 下标
 * @returns 是否可选
 */
function isEnabled(index: number): boolean {
  const option = props.options[index];
  return option !== undefined && option.disabled !== true;
}

/**
 * 从起点按方向寻找下一个可用段，跳过禁用项并首尾循环。
 *
 * @param from 起点下标
 * @param step 方向
 * @returns 下标；全部禁用时为 -1
 */
function findEnabled(from: number, step: 1 | -1): number {
  const total = props.options.length;
  for (let offset = 1; offset <= total; offset += 1) {
    const index = (((from + step * offset) % total) + total) % total;
    if (isEnabled(index)) {
      return index;
    }
  }
  return -1;
}

/**
 * 寻找首 / 尾可用段。
 *
 * @param fromEnd 是否从尾部开始
 * @returns 下标；全部禁用时为 -1
 */
function edgeEnabled(fromEnd: boolean): number {
  const total = props.options.length;
  for (let offset = 0; offset < total; offset += 1) {
    const index = fromEnd ? total - 1 - offset : offset;
    if (isEnabled(index)) {
      return index;
    }
  }
  return -1;
}

/**
 * 把焦点移到指定段。
 *
 * @param index 下标
 */
function focusSegment(index: number): void {
  const segment = root.value?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index];
  segment?.focus();
}

/**
 * 选中指定段：派发更新与提交，并把焦点移过去。
 *
 * @param index 下标
 */
function select(index: number): void {
  const option = props.options[index];
  if (!option || option.disabled === true) {
    return;
  }
  focusSegment(index);
  if (option.value === props.modelValue) {
    return;
  }
  emit("update:modelValue", option.value);
  emit("commit", option.value);
}

/**
 * 键盘导航：方向键循环移动并选中，Home / End 到首尾可用段。
 *
 * @param event 键盘事件
 * @param index 触发段下标
 */
function onKeyDown(event: KeyboardEvent, index: number): void {
  let target: number;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
    target = findEnabled(index, 1);
  } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
    target = findEnabled(index, -1);
  } else if (event.key === "Home") {
    target = edgeEnabled(false);
  } else if (event.key === "End") {
    target = edgeEnabled(true);
  } else {
    return;
  }
  event.preventDefault();
  if (target >= 0) {
    select(target);
  }
}
</script>

<template>
  <div
    ref="root"
    class="al-segmented"
    :class="`al-segmented--${props.size}`"
    role="radiogroup"
    :aria-label="props.ariaLabel"
  >
    <button
      v-for="(option, index) in props.options"
      :key="option.value"
      class="al-segmented__item"
      :class="{ 'al-segmented__item--selected': option.value === props.modelValue }"
      type="button"
      role="radio"
      :aria-checked="option.value === props.modelValue ? 'true' : 'false'"
      :aria-disabled="option.disabled === true ? 'true' : 'false'"
      :tabindex="index === tabStop ? 0 : -1"
      :disabled="option.disabled === true"
      @click="select(index)"
      @keydown="onKeyDown($event, index)"
    >
      <Icon v-if="option.icon" class="al-segmented__icon" :name="option.icon" :size="iconSize" />
      <span class="al-segmented__label">{{ option.label }}</span>
    </button>
  </div>
</template>
