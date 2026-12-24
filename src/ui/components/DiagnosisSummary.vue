<script setup lang="ts">
/**
 * 诊断摘要卡：整体状态与三类问题计数。
 */
import { computed } from "vue";
import type { DiagnosisReport } from "../../core/diagnose/types";
import { primaryFinding } from "../display/diagnostic-band";
import { t } from "../i18n/zh-CN";
import StatusPill, { type StatusPillVariant } from "../primitives/StatusPill.vue";

const props = defineProps<{
  diagnosis: DiagnosisReport;
}>();

const statusText = computed<string>(() => t(`summary.${props.diagnosis.summaryCode}`));
// 汇总只统计诊断引擎归类的问题，剔除「动态正常」等纯提示项。
const total = computed(() => {
  const { repairableCount, irreversibleCount, unrepairableCount } = props.diagnosis;
  return repairableCount + irreversibleCount + unrepairableCount;
});
const lead = computed(() => {
  const first = primaryFinding(props.diagnosis);
  if (!first) return t("diagnosis.healthy");
  return t(`studio.${first.code}.title`, t(`diagnosis.${first.code}.title`));
});
const parts = computed(() => lead.value.split("，"));

/**
 * 摘要码到状态胶囊变体。
 *
 * @param code 摘要码
 * @returns 变体
 */
function variantOf(code: DiagnosisReport["summaryCode"]): StatusPillVariant {
  if (code === "HEALTHY") {
    return "ok";
  }
  if (code === "UNREPAIRABLE_PRESENT") {
    return "error";
  }
  return "warn";
}

const statusVariant = computed<StatusPillVariant>(() => variantOf(props.diagnosis.summaryCode));
</script>

<template>
  <section class="card diagnosis-summary" aria-labelledby="diagnosis-summary-title">
    <div class="diagnosis-stage__label">
      <span aria-hidden="true">STAGE 02</span>
      <span aria-hidden="true">{{ t("diagnosis.title") }}</span>
      <slot />
    </div>
    <div class="diagnosis-summary__head">
      <h2 id="diagnosis-summary-title" class="view__card-title" tabindex="-1">
        <span class="visually-hidden">{{ t("diagnosis.title") }}</span>
        {{ parts[0]
        }}<span v-if="parts.length > 1" class="diagnosis-summary__effect">，{{ parts.slice(1).join("，") }}</span>
      </h2>
    </div>
    <div class="diagnosis-summary__counts">
      <span v-if="total" class="diagnosis-summary__total">{{
        t("studio.total").replace("{count}", String(total))
      }}</span>
      <span class="diagnosis-summary__count">{{ t("group.repairable") }} {{ props.diagnosis.repairableCount }}</span>
      <span class="diagnosis-summary__count">
        {{ t("group.irreversible") }} {{ props.diagnosis.irreversibleCount }}
      </span>
      <span class="diagnosis-summary__count">
        {{ t("group.unrepairable") }} {{ props.diagnosis.unrepairableCount }}
      </span>
    </div>
    <div v-if="total" class="diagnosis-summary__distribution" aria-hidden="true">
      <i :style="{ flexGrow: diagnosis.repairableCount }"></i>
      <i :style="{ flexGrow: diagnosis.irreversibleCount }"></i>
      <i :style="{ flexGrow: diagnosis.unrepairableCount }"></i>
    </div>
    <StatusPill class="diagnosis-summary__status" :variant="statusVariant">{{ statusText }}</StatusPill>
  </section>
</template>
