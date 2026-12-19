<script setup lang="ts">
/**
 * 时间码：播放位置 / 总时长，有选区时追加选区长度。
 *
 * 格式沿用 core/visual/types 的 formatTime；根元素保留 .transport__time 类名（e2e 解析其文本）。
 */
import { computed } from "vue";
import { formatTime, hasSelection } from "../../core/visual/types";
import { t } from "../i18n/zh-CN";

const props = defineProps<{
  /** 播放位置（采样）。 */
  positionSample: number;
  /** 总时长（采样）。 */
  durationSample: number;
  /** 采样率。 */
  sampleRate: number;
  /** 选区（采样）；缺省或长度为零时不显示。 */
  selection?: { start: number; end: number } | null;
}>();

/** 位置文本。 */
const position = computed<string>(() => formatTime(props.positionSample, props.sampleRate));

/** 总时长文本。 */
const duration = computed<string>(() => formatTime(props.durationSample, props.sampleRate));

/** 选区长度文本；无有效选区时为 null。 */
const selectionLength = computed<string | null>(() => {
  const selection = props.selection;
  if (!selection || !hasSelection(selection.start, selection.end)) {
    return null;
  }
  return formatTime(selection.end - selection.start, props.sampleRate);
});

/** 容器无障碍名：播放位置与总时长。 */
const ariaLabel = computed<string>(() =>
  t("primitives.timecodeAria").replace("{position}", position.value).replace("{duration}", duration.value),
);
</script>

<template>
  <span class="al-timecode transport__time" role="timer" :aria-label="ariaLabel" aria-live="off">
    <span class="al-timecode__position">{{ position }}</span>
    <span class="al-timecode__separator"> / </span>
    <span class="al-timecode__duration">{{ duration }}</span>
    <span v-if="selectionLength !== null" class="al-timecode__selection">
      · {{ t("agent.selection") }} {{ selectionLength }}
    </span>
  </span>
</template>
