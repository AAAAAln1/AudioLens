<script setup lang="ts">
/**
 * 诊断发现分组：按可修性聚合并展示实测值与阈值。
 */
import { computed, inject, ref, watch, type Ref } from "vue";
import type { DiagnosisFinding } from "../../core/diagnose/types";
import { t } from "../i18n/zh-CN";
import type { FindingKind } from "../types";
import StatusPill, { type StatusPillVariant } from "../primitives/StatusPill.vue";

const props = defineProps<{
  kind: FindingKind;
  title: string;
  findings: readonly DiagnosisFinding[];
  spotlight?: { code: string; label: string } | null;
}>();

const focused = inject<Ref<boolean> | null>("focusedDiagnosis", null);
const expanded = ref(false);
const compact = computed(() => focused?.value && props.findings.length > 2);
const visible = computed(() => (compact.value && !expanded.value ? props.findings.slice(0, 2) : props.findings));
watch(
  () => props.findings,
  () => {
    expanded.value = false;
  },
);

/**
 * 数值格式化。
 *
 * @param value 数值
 * @returns 文本
 */
function formatValue(value: number): string {
  const absolute = Math.abs(value);
  if (absolute >= 100) {
    return value.toFixed(0);
  }
  if (absolute >= 1) {
    return value.toFixed(2);
  }
  return value.toFixed(3);
}

function metric(value: number, unit: string): string {
  if (unit === "samples") return `${value.toFixed(0)} ${t("diagnosis.samplesUnit")}`;
  return `${formatValue(value)} ${unit}`.trimEnd();
}

/**
 * 严重程度到状态胶囊变体。
 *
 * @param severity 严重程度
 * @returns 变体
 */
function severityVariant(severity: DiagnosisFinding["severity"]): StatusPillVariant {
  if (severity === "critical") {
    return "error";
  }
  if (severity === "warning") {
    return "warn";
  }
  return "info";
}
</script>

<template>
  <section class="card finding-group" :aria-labelledby="`finding-group-${props.kind}`">
    <header class="finding-group__bar">
      <h2 :id="`finding-group-${props.kind}`" class="finding-group__title view__card-title">
        <span>{{ props.title }}</span>
        <StatusPill variant="neutral">{{ props.findings.length }}</StatusPill>
      </h2>
      <button
        v-if="compact"
        type="button"
        class="finding-group__expand"
        :aria-expanded="expanded"
        @click="expanded = !expanded"
      >
        {{ expanded ? t("finding.less") : t("finding.more").replace("{count}", String(findings.length - 2)) }}
      </button>
    </header>
    <p v-if="props.findings.length === 0" class="finding-group__empty">
      {{ t("group.empty") }}
    </p>
    <ul v-else class="finding-group__list">
      <li v-for="finding in visible" :key="finding.code" class="finding-group__item">
        <div class="finding-group__head">
          <span class="finding-group__name">{{ t(`diagnosis.${finding.code}.title`) }}</span>
          <span v-if="spotlight?.code === finding.code" class="spectrum-chart__band">{{ spotlight.label }}</span>
          <StatusPill :variant="severityVariant(finding.severity)">{{ t(`severity.${finding.severity}`) }}</StatusPill>
        </div>
        <p class="finding-group__detail">
          {{ t(`studio.${finding.code}.detail`, t(`diagnosis.${finding.code}.detail`)) }}
        </p>
        <div class="finding-group__metrics">
          <span class="finding-group__metric">
            {{ t("finding.measured") }} <strong>{{ metric(finding.measuredValue, finding.unit) }}</strong>
          </span>
          <span class="finding-group__metric">
            {{ t("finding.threshold") }} {{ metric(finding.threshold, finding.unit) }}
          </span>
        </div>
      </li>
    </ul>
  </section>
</template>
