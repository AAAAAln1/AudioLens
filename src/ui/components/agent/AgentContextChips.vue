<script lang="ts">
import { studioAgent } from "../../i18n/catalog/studioAgent";
import type { DiagnosisReport } from "../../../core/diagnose/types";

export function diagnosisLabel(diagnosis?: DiagnosisReport | null) {
  if (!diagnosis) return t("agent.notDiagnosed");
  return t("agent.diagnosisSummary")
    .replace("{findings}", String(diagnosis.findings.length))
    .replace("{repairable}", String(diagnosis.repairableCount));
}

export function selectionLabel(
  selection?: { startSample: number; endSample: number } | null,
  sampleRate?: number | null,
) {
  if (!selection || selection.endSample <= selection.startSample) return null;
  if (sampleRate && Number.isFinite(sampleRate) && sampleRate > 0) {
    return studioAgent.clipSeconds(
      (selection.startSample / sampleRate).toFixed(2),
      (selection.endSample / sampleRate).toFixed(2),
    );
  }
  return t("agent.selectionSamples")
    .replace("{start}", String(selection.startSample))
    .replace("{end}", String(selection.endSample));
}
</script>

<script setup lang="ts">
/**
 * 上下文 chips：文件名、诊断摘要、已修改参数数、目标类型、最近评估、选区。
 */
import { t } from "../../i18n/zh-CN";
import StatusPill from "../../primitives/StatusPill.vue";
import type { StatusPillVariant } from "../../primitives/StatusPill.vue";

const props = defineProps<{
  /** 上下文项。 */
  chips: readonly { readonly key: string; readonly text: string; readonly variant: StatusPillVariant }[];
}>();
</script>

<template>
  <ul class="agent-chips" :aria-label="t('agent.context')">
    <li v-for="chip in props.chips" :key="chip.key" class="agent-chips__item">
      <StatusPill :variant="chip.variant">{{ chip.text }}</StatusPill>
    </li>
  </ul>
</template>
