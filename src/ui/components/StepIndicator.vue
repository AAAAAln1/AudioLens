<script setup lang="ts">
/**
 * 四步指示器。
 */
import { t } from "../i18n/zh-CN";

const props = defineProps<{
  current: number;
}>();

const steps: readonly { index: number; label: string }[] = [
  { index: 1, label: t("step.import") },
  { index: 2, label: t("step.diagnosis") },
  { index: 3, label: t("step.parameter") },
  { index: 4, label: t("step.verify") },
];

/**
 * 计算步骤样式。
 *
 * @param index 步骤序号
 * @returns 类名
 */
function itemClass(index: number): string {
  if (index === props.current) {
    return "step-indicator__item step-indicator__item--current";
  }
  if (index < props.current) {
    return "step-indicator__item step-indicator__item--completed";
  }
  return "step-indicator__item";
}

/**
 * 当前步骤的无障碍属性。
 *
 * @param index 步骤序号
 * @returns 属性对象
 */
function currentAttrs(index: number): Record<string, string> {
  return index === props.current ? { "aria-current": "step" } : {};
}
</script>

<template>
  <nav class="step-indicator" :aria-label="t('step.nav')">
    <ol class="step-indicator__list">
      <li v-for="step in steps" :key="step.index" :class="itemClass(step.index)" v-bind="currentAttrs(step.index)">
        <span class="step-indicator__index">{{ step.index }}</span>
        <span>{{ step.label }}</span>
      </li>
    </ol>
  </nav>
</template>
