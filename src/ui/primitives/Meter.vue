<script setup lang="ts">
/**
 * 电平表：线性 dB 映射、2px 分段渐变、峰值保持线、目标线与削波 LED。
 *
 * 量程默认 −48…0 dBFS。
 * bridge 变体只渲染轨道（刻度行由调用方渲染），detail 变体含标签、刻度与读数。
 */
import { computed } from "vue";
import { t } from "../i18n/zh-CN";

const props = withDefaults(
  defineProps<{
    /** 当前电平（dBFS）。 */
    value: number;
    /** 量程下限（dBFS）。 */
    min?: number;
    /** 量程上限（dBFS）。 */
    max?: number;
    /** 峰值保持（dBFS）；缺省时不渲染保持线。 */
    peakHold?: number;
    /** 目标电平（dBFS）；null 时不渲染目标线。 */
    target?: number | null;
    /** 是否削波。 */
    clip?: boolean;
    /** 方向。 */
    orientation?: "horizontal" | "vertical";
    /** 变体：bridge 仅轨道，detail 含标签、刻度与读数。 */
    variant?: "bridge" | "detail";
    /** 标签（L / R 等），同时用于无障碍名。 */
    label: string;
  }>(),
  { min: -48, max: 0, target: null, orientation: "horizontal", variant: "detail" },
);

/** Unicode 减号（U+2212），读数与刻度统一使用。 */
const MINUS = "\u2212";

/** detail 变体刻度（dBFS）。 */
const SCALE_DBS: readonly number[] = [-48, -36, -24, -18, -12, -6, -3, 0];

/** 刻度项。 */
interface ScaleTick {
  /** 稳定键。 */
  readonly key: number;
  /** 刻度文本。 */
  readonly text: string;
  /** 定位样式。 */
  readonly style: Record<string, string>;
  /** 首尾对齐修饰类。 */
  readonly modifier: Record<string, boolean>;
}

const isVertical = computed<boolean>(() => props.orientation === "vertical");
const isDetail = computed<boolean>(() => props.variant === "detail");

/** 当前电平；非有限值按量程下限（静音）处理。 */
const level = computed<number>(() => (Number.isFinite(props.value) ? props.value : props.min));

/**
 * 把 dBFS 换算成量程内的线性比例。
 *
 * @param db dBFS
 * @returns 0–1 比例；非有限值或量程非法时为 0
 */
function ratioOf(db: number): number {
  const span = props.max - props.min;
  if (!Number.isFinite(db) || !Number.isFinite(span) || span <= 0) {
    return 0;
  }
  return Math.min(1, Math.max(0, (db - props.min) / span));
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

/**
 * 按方向生成定位样式：水平用 left，垂直用 bottom。
 *
 * @param ratio 0–1 比例
 * @returns 样式表
 */
function place(ratio: number): Record<string, string> {
  const percent = percentOf(ratio);
  return isVertical.value ? { bottom: percent } : { left: percent };
}

/**
 * 格式化 dB 读数：1 位小数、Unicode 减号，−0.0 归一为 0.0。
 *
 * @param db dBFS
 * @returns 文本
 */
function formatDb(db: number): string {
  const text = db.toFixed(1);
  return (Number(text) === 0 ? text.replace("-", "") : text).replace("-", MINUS);
}

/** 根节点修饰类。 */
const rootClasses = computed<Record<string, boolean>>(() => ({
  "al-meter--detail": isDetail.value,
  "al-meter--bridge": !isDetail.value,
  "al-meter--horizontal": !isVertical.value,
  "al-meter--vertical": isVertical.value,
}));

/** 未点亮覆盖层：从当前电平盖到轨道末端。 */
const offStyle = computed<Record<string, string>>(() => {
  const percent = percentOf(ratioOf(level.value));
  return isVertical.value ? { top: "0", bottom: percent } : { left: percent, right: "0" };
});

/** 是否渲染峰值保持线。 */
const hasPeak = computed<boolean>(() => props.peakHold !== undefined && Number.isFinite(props.peakHold));
const peakStyle = computed<Record<string, string>>(() => place(ratioOf(props.peakHold ?? props.min)));

/** 是否渲染目标线。 */
const hasTarget = computed<boolean>(() => props.target !== null && Number.isFinite(props.target));
const targetStyle = computed<Record<string, string>>(() => place(ratioOf(props.target ?? props.min)));

/** 右侧读数。 */
const readout = computed<string>(() => `${formatDb(level.value)} dB`);

/** 轨道无障碍名。 */
const trackLabel = computed<string>(() => t("primitives.meterPeakLabel").replace("{label}", props.label));

/** 刻度：只保留量程内的标签，按 dB 线性定位。 */
const ticks = computed<readonly ScaleTick[]>(() =>
  SCALE_DBS.filter((db) => db >= props.min && db <= props.max).map((db) => {
    const ratio = ratioOf(db);
    return {
      key: db,
      text: db === 0 ? "0" : `${MINUS}${Math.abs(db)}`,
      style: { left: percentOf(ratio) },
      modifier: { "al-meter__tick--start": ratio === 0, "al-meter__tick--end": ratio === 1 },
    };
  }),
);
</script>

<template>
  <div class="al-meter" :class="rootClasses">
    <span v-if="isDetail" class="al-meter__label">{{ props.label }}</span>
    <div class="al-meter__body">
      <div class="al-meter__bar">
        <div class="al-meter__track-wrap">
          <div
            class="al-meter__track"
            role="meter"
            :aria-label="trackLabel"
            :aria-valuenow="level"
            :aria-valuemin="props.min"
            :aria-valuemax="props.max"
          >
            <div class="al-meter__segments">
              <div class="al-meter__fill"></div>
              <div class="al-meter__off" :style="offStyle"></div>
            </div>
            <span v-if="hasPeak" class="al-meter__peak" :style="peakStyle"></span>
          </div>
          <span v-if="hasTarget" class="al-meter__target" :style="targetStyle"></span>
        </div>
        <span class="al-meter__led" :class="{ 'al-meter__led--clip': props.clip === true }"></span>
      </div>
      <div v-if="isDetail && !isVertical" class="al-meter__scale" aria-hidden="true">
        <span v-for="tick in ticks" :key="tick.key" class="al-meter__tick" :class="tick.modifier" :style="tick.style">
          {{ tick.text }}
        </span>
      </div>
    </div>
    <span v-if="isDetail" class="al-meter__readout">{{ readout }}</span>
    <span v-if="props.clip === true" class="al-meter__clip-status" role="status">{{ t("primitives.meterClip") }}</span>
  </div>
</template>
