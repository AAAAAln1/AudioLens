<script setup lang="ts">
/**
 * 指标表：单值模式（诊断）与前后对比模式（验证）。
 */
import { computed } from "vue";
import GlossaryTerm from "../guide/GlossaryTerm.vue";
import { t } from "../i18n/zh-CN";
import type { MetricRow } from "../types";
import Panel from "../primitives/Panel.vue";
import StatusPill, { type StatusPillVariant } from "../primitives/StatusPill.vue";

const props = defineProps<{
  title: string;
  rows: readonly MetricRow[];
}>();

const hasComparison = computed<boolean>(() => props.rows.some((row) => row.after !== undefined));

/**
 * 数值格式化。
 *
 * @param value 数值
 * @param unit 单位
 * @returns 文本
 */
function formatValue(value: number, unit: string): string {
  if (!Number.isFinite(value)) {
    return "—";
  }
  if (unit === "Hz") {
    return value.toFixed(0);
  }
  if (unit === "ratio") {
    return value.toFixed(3);
  }
  if (unit === "LUFS" || unit === "LU" || unit === "dBTP") {
    return value.toFixed(1);
  }
  return value.toFixed(2);
}

/**
 * 变化量格式化。
 *
 * @param value 变化量
 * @param unit 单位
 * @returns 带符号文本
 */
function formatDelta(value: number, unit: string): string {
  const text = formatValue(value, unit);
  return value > 0 ? `+${text}` : text;
}

/**
 * 指标状态到状态胶囊变体。
 *
 * @param status 状态
 * @returns 变体
 */
function statusVariant(status: "pass" | "warn" | "fail" | undefined): StatusPillVariant {
  if (status === "fail") {
    return "error";
  }
  if (status === "warn") {
    return "warn";
  }
  return "ok";
}
</script>

<template>
  <Panel :title="props.title">
    <table class="metric-table__table">
      <caption class="visually-hidden">
        {{
          props.title
        }}
      </caption>
      <thead>
        <tr>
          <th scope="col">{{ t("table.metric") }}</th>
          <th v-if="!hasComparison" scope="col">{{ t("table.value") }}</th>
          <template v-else>
            <th scope="col">{{ t("table.before") }}</th>
            <th scope="col">{{ t("table.after") }}</th>
            <th scope="col">{{ t("table.delta") }}</th>
            <th scope="col">{{ t("table.status") }}</th>
          </template>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in props.rows" :key="row.key">
          <th scope="row">
            <GlossaryTerm v-if="row.key === 'lufs' && !hasComparison" term="lufs">{{ row.label }}</GlossaryTerm>
            <template v-else>{{ row.label }}</template>
          </th>
          <td v-if="!hasComparison" class="metric-table__value" :data-label="t('table.value')">
            {{ formatValue(row.before, row.unit) }} {{ row.unit }}
          </td>
          <template v-else>
            <td class="metric-table__value" :data-label="t('table.before')">
              {{ formatValue(row.before, row.unit) }} {{ row.unit }}
            </td>
            <td class="metric-table__value" :data-label="t('table.after')">
              {{ formatValue(row.after ?? 0, row.unit) }} {{ row.unit }}
            </td>
            <td class="metric-table__value" :data-label="t('table.delta')">
              {{ formatDelta(row.delta ?? 0, row.unit) }} {{ row.unit }}
            </td>
            <td :data-label="t('table.status')">
              <StatusPill :variant="statusVariant(row.status)">{{ t(`status.${row.status ?? "pass"}`) }}</StatusPill>
            </td>
          </template>
        </tr>
      </tbody>
    </table>
  </Panel>
</template>
