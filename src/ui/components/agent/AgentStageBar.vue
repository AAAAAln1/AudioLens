<script lang="ts">
export interface ChatProgress {
  stage: string;
  label: string;
  attempt: number;
  startedAt: number;
}
/**
 * 阶段映射（纯函数，导出便于单测）：13 态状态机 → 界面 5 段进度。
 *
 * 只映射最后一次合法阶段，不推断、不插值。
 */

/** 阶段 → 段序号（1–5）；等待确认与异常没有进度段。 */
const STAGE_SEGMENT: Readonly<Record<string, number>> = {
  idle: 1,
  understanding: 1,
  request: 2,
  retry: 2,
  repair: 2,
  reasoning: 2,
  answering: 4,
  preview: 3,
  tool: 3,
  planning: 2,
  proposing: 2,
  executing: 3,
  applying_destructive: 3,
  measuring: 4,
  evaluating: 4,
  iterating: 4,
  verifying_destructive: 4,
  done: 5,
  awaiting_approval: 0,
  error: 0,
};

/** 阶段 → 文案键。 */
const STAGE_LABEL_KEY: Readonly<Record<string, string>> = {
  idle: "agent.stage.understanding",
  understanding: "agent.stage.understanding",
  planning: "agent.stage.planning",
  proposing: "agent.stage.planning",
  executing: "agent.stage.executing",
  applying_destructive: "agent.stage.executing",
  measuring: "agent.stage.evaluating",
  evaluating: "agent.stage.evaluating",
  iterating: "agent.stage.evaluating",
  verifying_destructive: "agent.stage.evaluating",
  done: "agent.stage.done",
  awaiting_approval: "agent.stage.awaiting",
  error: "agent.stage.error",
};

/**
 * 读取阶段对应的段序号。
 *
 * @param stage 阶段
 * @returns 1–5；0 表示无进度段
 */
export function stageSegment(stage: string): number {
  return STAGE_SEGMENT[stage] ?? 0;
}

/**
 * 读取阶段对应的文案键。
 *
 * @param stage 阶段
 * @returns 文案键
 */
export function stageLabelKey(stage: string): string {
  return STAGE_LABEL_KEY[stage] ?? "agent.stage.understanding";
}
</script>

<script setup lang="ts">
/**
 * 阶段进度条：5 段 InlineProgress + 阶段文案。
 *
 * 只在运行时显示，计时独立于阶段变化，不重复播报每秒读数。
 */
import { computed, ref, watch } from "vue";
import type { AgentStage } from "../../../core/agent/types";
import { t } from "../../i18n/zh-CN";

const props = defineProps<{
  /** 当前阶段。 */
  stage: AgentStage;
  /** 是否执行中。 */
  busy: boolean;
  progress?: ChatProgress | null;
}>();

const current = computed(() => props.progress?.stage || props.stage);
const segment = computed(() => stageSegment(current.value));
const label = computed(() => props.progress?.label.trim() || t(stageLabelKey(current.value)));
const attemptLabel = computed(() => {
  const attempt = props.progress?.attempt ?? 0;
  return attempt > 1 ? t("agent.attempt").replace("{n}", String(attempt)) : "";
});
const started = ref(0);
const now = ref(0);
watch(
  () => props.busy,
  (busy, _, onCleanup) => {
    if (!busy) return;
    started.value = now.value = Date.now();
    const timer = setInterval(() => {
      now.value = Date.now();
    }, 1000);
    onCleanup(() => clearInterval(timer));
  },
  { immediate: true },
);

// 使用实际时间差，避免后台标签页的定时器节流导致计时落后。
const elapsed = computed(() => {
  const seconds = Math.max(0, Math.floor((now.value - (props.progress?.startedAt ?? started.value)) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
});
</script>

<template>
  <div v-if="props.busy" class="agent-stage" role="status" :data-stage="current">
    <div class="stage-dots" aria-hidden="true" :data-segment="segment">
      <i v-for="i in 5" :key="i" :class="{ current: i === segment }"></i>
    </div>
    <div class="agent-stage__label">
      {{ label }}
      <small v-if="attemptLabel">· {{ attemptLabel }}</small>
    </div>
    <time class="agent-stage__time" aria-live="off">{{ elapsed }}</time>
  </div>
</template>
