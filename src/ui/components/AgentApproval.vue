<script setup lang="ts">
/**
 * 参数变更确认卡：默认焦点落在拒绝，确认按钮需显式点击。
 *
 * Agent 区主流程使用「待确认卡」；本组件保留给独立确认场景与既有测试。
 */
import { onMounted, ref } from "vue";
import type { EvaluationReport } from "../../core/agent/types";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";

const props = defineProps<{
  /** 变更数量。 */
  changeCount: number;
  /** 变更明细。 */
  changes: readonly { paramKey: string; from: unknown; to: unknown }[];
  /** 评审报告。 */
  evaluation?: EvaluationReport | null;
}>();

const emit = defineEmits<{
  approve: [];
  reject: [];
}>();

const rejectButton = ref<InstanceType<typeof AppButton> | null>(null);

onMounted(() => {
  const element = rejectButton.value?.$el;
  if (element instanceof HTMLElement) {
    element.focus();
  }
});

/**
 * 格式化值。
 *
 * @param value 值
 * @returns 文本
 */
function formatValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.length}]`;
  }
  return String(value);
}
</script>

<template>
  <section class="agent-approval" aria-labelledby="agent-approval-title" data-testid="agent-approval">
    <h3 id="agent-approval-title" class="agent-zone__subtitle">
      {{ t("agent.changes") }}{{ t("agent.changeCount").replace("{count}", String(props.changeCount)) }}
    </h3>
    <table class="agent-approval__table">
      <thead>
        <tr>
          <th>{{ t("table.metric") }}</th>
          <th>{{ t("table.before") }}</th>
          <th>{{ t("table.after") }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="change in props.changes" :key="change.paramKey">
          <td>{{ change.paramKey }}</td>
          <td>{{ formatValue(change.from) }}</td>
          <td>{{ formatValue(change.to) }}</td>
        </tr>
      </tbody>
    </table>
    <p v-if="props.evaluation" class="agent-approval__evaluation">
      {{
        t("agent.review")
          .replace("{status}", props.evaluation.pass ? t("agent.reviewPass") : t("agent.reviewWarn"))
          .replace("{score}", props.evaluation.score.toFixed(2))
      }}
    </p>
    <div class="agent-zone__actions">
      <AppButton ref="rejectButton" variant="secondary" @click="emit('reject')">{{ t("agent.reject") }}</AppButton>
      <AppButton variant="primary" @click="emit('approve')">{{ t("agent.approve") }}</AppButton>
    </div>
  </section>
</template>
