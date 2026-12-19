<script setup lang="ts">
/**
 * 内联进度：单段轨道或 N 段等宽轨道。
 *
 * 单段时填充色由 state 决定；分段时已完成段为通过色、当前段为强调色、未到段为边框色。
 */
import { computed } from "vue";

const props = withDefaults(
  defineProps<{
    /** 进度（0–100）。 */
    value: number;
    /** 无障碍名。 */
    label?: string;
    /** 段数；大于 1 时渲染等宽分段。 */
    segments?: number;
    /** 状态。 */
    state?: "running" | "done" | "error";
  }>(),
  { segments: 1, state: "running" },
);

/** 分段状态。 */
type SegmentStatus = "complete" | "current" | "pending" | "done" | "error";

/** 分段。 */
interface Segment {
  /** 稳定键。 */
  readonly key: number;
  /** 状态。 */
  readonly status: SegmentStatus;
  /** 填充宽度（百分比）。 */
  readonly width: string;
}

/**
 * 把比例换算成百分比文本（保留 1 位小数）。
 *
 * @param ratio 0–1 比例
 * @returns 百分比
 */
function percentOf(ratio: number): string {
  return `${Math.round(ratio * 1000) / 10}%`;
}

/** 限制到 0–100 的进度；非有限值按 0 处理。 */
const progress = computed<number>(() => (Number.isFinite(props.value) ? Math.min(100, Math.max(0, props.value)) : 0));

/** 实际段数。 */
const count = computed<number>(() => (props.segments > 1 ? Math.floor(props.segments) : 1));

/** 根节点修饰类。 */
const rootClasses = computed<Record<string, boolean>>(() => ({
  [`al-progress--${props.state}`]: true,
  "al-progress--segmented": count.value > 1,
}));

/** 无障碍属性：有 label 时才挂 aria-label。 */
const ariaAttrs = computed<Record<string, string>>(() => (props.label ? { "aria-label": props.label } : {}));

/** 分段列表。 */
const segmentList = computed<readonly Segment[]>(() => {
  const total = count.value;
  if (props.state === "done") {
    return Array.from({ length: total }, (_, index): Segment => ({ key: index, status: "done", width: "100%" }));
  }
  const head = (progress.value / 100) * total;
  const activeStatus: SegmentStatus = props.state === "error" ? "error" : "current";
  if (total === 1) {
    return [{ key: 0, status: activeStatus, width: percentOf(head) }];
  }
  const currentIndex = progress.value >= 100 ? total : Math.min(Math.floor(head), total - 1);
  return Array.from({ length: total }, (_, index): Segment => {
    if (index < currentIndex) {
      return { key: index, status: "complete", width: "100%" };
    }
    if (index > currentIndex) {
      return { key: index, status: "pending", width: "0%" };
    }
    return { key: index, status: activeStatus, width: percentOf(head - index) };
  });
});
</script>

<template>
  <div
    class="al-progress"
    :class="rootClasses"
    role="progressbar"
    :aria-valuenow="progress"
    aria-valuemin="0"
    aria-valuemax="100"
    v-bind="ariaAttrs"
  >
    <div
      v-for="segment in segmentList"
      :key="segment.key"
      class="al-progress__segment"
      :class="`al-progress__segment--${segment.status}`"
    >
      <div class="al-progress__fill" :style="{ width: segment.width }"></div>
    </div>
  </div>
</template>
