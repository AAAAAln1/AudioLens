<script setup lang="ts">
/**
 * 响度读数：LUFS-M / LUFS-S / LUFS-I / LRA / dBTP / 相关度。
 *
 * compact 时只渲染 LUFS-I 与 dBTP。
 */
import { computed } from "vue";
import { t } from "../i18n/zh-CN";

const props = withDefaults(
  defineProps<{
    /** 瞬时响度（LUFS）。 */
    lufsM: number;
    /** 短期响度（LUFS）。 */
    lufsS: number;
    /** 综合响度（LUFS）。 */
    lufsI: number;
    /** 响度范围（LU）。 */
    lra: number;
    /** 真峰值（dBTP）。 */
    truePeak: number;
    /** 立体声相关度（−1…1）。 */
    correlation: number;
    /** 目标综合响度（LUFS）；null 时不判低响度。 */
    targetLufs?: number | null;
    /** 目标真峰值（dBTP）；null 时按 −1 dBTP 判超限。 */
    targetTruePeak?: number | null;
    /** 紧凑模式：只显示 LUFS-I 与 dBTP。 */
    compact?: boolean;
  }>(),
  { targetLufs: null, targetTruePeak: null, compact: false },
);

/** 静音阈值：不大于该值的读数显示为 −∞。 */
const SILENCE_DB = -120;
/** LUFS-I 低于目标多少 LU（含）视为需注意。 */
const LUFS_WARN_MARGIN = 3;
/** 未指定目标真峰值时的超限阈值（dBTP）。 */
const DEFAULT_TRUE_PEAK_LIMIT = -1;
/** Unicode 减号（U+2212）。 */
const MINUS = "\u2212";
/** 无穷大符号（U+221E）。 */
const INFINITY = "\u221e";

/** 数值着色。 */
type Tone = "default" | "warn" | "error" | "muted";

/** 读数单元格。 */
interface Cell {
  /** 稳定键。 */
  readonly key: string;
  /** 标签。 */
  readonly label: string;
  /** 数值文本。 */
  readonly text: string;
  /** 单位；无单位时为空串。 */
  readonly unit: string;
  /** 数值着色类；默认着色时为空串。 */
  readonly toneClass: string;
}

/**
 * 判断读数是否为静音（非有限值或不大于 −120）。
 *
 * @param value 数值
 * @returns 是否静音
 */
function isSilent(value: number): boolean {
  return !Number.isFinite(value) || value <= SILENCE_DB;
}

/**
 * 格式化读数：固定小数位、Unicode 减号，−0.00 归一为 0.00。
 *
 * @param value 数值
 * @param digits 小数位
 * @returns 文本；静音时为 −∞
 */
function formatValue(value: number, digits: number): string {
  if (isSilent(value)) {
    return `${MINUS}${INFINITY}`;
  }
  const text = value.toFixed(digits);
  return (Number(text) === 0 ? text.replace("-", "") : text).replace("-", MINUS);
}

/**
 * 构造单元格。
 *
 * @param key 稳定键
 * @param label 标签
 * @param value 数值
 * @param unit 单位
 * @param digits 小数位
 * @param tone 着色（静音优先）
 * @returns 单元格
 */
function cell(key: string, label: string, value: number, unit: string, digits: number, tone: Tone = "default"): Cell {
  const resolved: Tone = isSilent(value) ? "muted" : tone;
  return {
    key,
    label,
    text: formatValue(value, digits),
    unit,
    toneClass: resolved === "default" ? "" : `al-loudness__value--${resolved}`,
  };
}

/** 单元格列表。 */
const cells = computed<readonly Cell[]>(() => {
  const lufsITone: Tone =
    props.targetLufs !== null && props.lufsI <= props.targetLufs - LUFS_WARN_MARGIN ? "warn" : "default";
  const peakTone: Tone = props.truePeak > (props.targetTruePeak ?? DEFAULT_TRUE_PEAK_LIMIT) ? "error" : "default";
  const lufsI = cell("lufsI", "LUFS-I", props.lufsI, "LUFS", 1, lufsITone);
  const truePeak = cell("truePeak", "dBTP", props.truePeak, "dBTP", 1, peakTone);
  if (props.compact) {
    return [lufsI, truePeak];
  }
  return [
    cell("lufsM", "LUFS-M", props.lufsM, "LUFS", 1),
    cell("lufsS", "LUFS-S", props.lufsS, "LUFS", 1),
    lufsI,
    cell("lra", "LRA", props.lra, "LU", 1),
    truePeak,
    cell("correlation", t("meter.correlation"), props.correlation, "", 2),
  ];
});
</script>

<template>
  <dl class="al-loudness" :class="{ 'al-loudness--compact': props.compact }">
    <div v-for="item in cells" :key="item.key" class="al-loudness__cell">
      <dt class="al-loudness__label">{{ item.label }}</dt>
      <dd class="al-loudness__reading">
        <span class="al-loudness__value" :class="item.toneClass">{{ item.text }}</span>
        <span v-if="item.unit" class="al-loudness__unit">{{ item.unit }}</span>
      </dd>
    </div>
  </dl>
</template>
