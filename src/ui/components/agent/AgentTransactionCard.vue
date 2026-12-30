<script setup lang="ts">
/**
 * 事务卡：评估结论 + 轮次 + 置信度、变更集、指标前后、安全约束与撤销入口。
 */
import { computed } from "vue";
import type { AgentTransaction } from "../../../core/agent/types";
import { agentDiff } from "../../params/agent-diff";
import { hasMessage, t } from "../../i18n/zh-CN";
import AppButton from "../../primitives/AppButton.vue";
import StatusPill from "../../primitives/StatusPill.vue";

const props = defineProps<{
  /** 事务。 */
  transaction: AgentTransaction;
  busy?: boolean;
}>();

const emit = defineEmits<{
  undo: [transactionId: string];
}>();

// 以执行前快照为准，避免后续调参改变历史差异。
const changes = computed(() => {
  const { beforeParams, changeSet } = props.transaction;
  const patch = Object.fromEntries(changeSet.map(({ key, to }) => [key, to]));
  const rows = new Map(agentDiff(beforeParams, patch).rows.map((row) => [row.key, row]));
  return changeSet.map(({ key, from, to }) => rows.get(key) ?? { key, label: key, from: String(from), to: String(to) });
});
const evaluation = computed(() => props.transaction.evaluation);
const failures = computed(() => evaluation.value?.guardrails.filter((entry) => !entry.passed) ?? []);

/**
 * 评估结论 → 胶囊变体。
 *
 * @returns 变体
 */
function pillVariant(): "ok" | "warn" | "error" | "neutral" {
  const success = props.transaction.evaluation?.success;
  if (success === "met") {
    return "ok";
  }
  if (success === "partial") {
    return "warn";
  }
  return success === "not_met" ? "error" : "neutral";
}

/**
 * 评估结论 → 文案。
 *
 * @returns 文案
 */
function statusText(): string {
  const success = props.transaction.evaluation?.success;
  if (success === "met") {
    return t("agent.evalMet");
  }
  if (success === "partial") {
    return t("agent.evalPartial");
  }
  return success === "not_met" ? t("agent.evalNotMet") : t("agent.evalExecuted");
}
</script>

<template>
  <article class="agent-txn" :data-testid="`agent-transaction-${props.transaction.transactionId}`">
    <header class="agent-txn__header">
      <StatusPill :variant="pillVariant()">{{ statusText() }}</StatusPill>
      <span class="agent-txn__meta">
        {{ t("agent.zone.turn").replace("{turn}", String(props.transaction.iteration + 1)) }}
        <template v-if="props.transaction.evaluation">
          · {{ t("agent.confidence") }} {{ (props.transaction.evaluation.confidence * 100).toFixed(0) }}%
        </template>
      </span>
    </header>
    <p v-for="entry in failures" :key="entry.name" class="agent-txn__fail">{{ entry.detail }}</p>
    <details class="agent-txn__details">
      <summary>
        {{ t("agent.changes") }}{{ t("agent.changeCount").replace("{count}", String(changes.length))
        }}<template v-if="evaluation"> · {{ t("agent.remeasure") }}</template>
      </summary>
      <ul class="agent-txn__diff">
        <li v-for="change in changes" :key="change.key" class="agent-txn__diff-row">
          <div class="agent-txn__key">
            {{ change.label }}
            <code v-if="change.label !== change.key">{{ change.key }}</code>
          </div>
          <span class="agent-txn__old">{{ change.from }}</span>
          <span class="agent-txn__arrow" aria-hidden="true">→</span>
          <span class="agent-txn__new">{{ change.to }}</span>
        </li>
      </ul>
      <ul v-if="evaluation?.metrics.length" class="agent-txn__metrics">
        <li v-for="metric in evaluation.metrics" :key="metric.metric" class="agent-txn__metric">
          <div class="agent-txn__metric-name">
            {{ t(`agent.metric.${metric.metric}`, metric.metric) }}
            <code v-if="hasMessage(`agent.metric.${metric.metric}`)">{{ metric.metric }}</code>
          </div>
          <span class="agent-txn__old">{{ metric.before.toFixed(2) }}</span>
          <span class="agent-txn__arrow" aria-hidden="true">→</span>
          <span class="agent-txn__new">{{ metric.after.toFixed(2) }}</span>
          <span v-if="metric.warning" class="agent-txn__warn">{{ t("status.warn") }}</span>
          <span v-else :class="metric.passed ? 'agent-txn__ok' : 'agent-txn__fail'">
            {{ metric.passed ? t("status.pass") : t("status.fail") }}
          </span>
        </li>
      </ul>
      <ul v-if="evaluation?.guardrails.length" class="agent-txn__guardrails">
        <li
          v-for="entry in evaluation.guardrails"
          :key="entry.name"
          :class="entry.passed ? 'agent-txn__ok' : 'agent-txn__fail'"
        >
          {{ t(`agent.guard.${entry.name}`, entry.name) }} · {{ t(entry.passed ? "status.pass" : "status.fail") }}
        </li>
      </ul>
    </details>
    <footer v-if="props.transaction.undoAvailable" class="agent-zone__actions">
      <AppButton
        variant="secondary"
        size="sm"
        :disabled="!!busy"
        @click="emit('undo', props.transaction.transactionId)"
      >
        {{ t("agent.undo") }}
      </AppButton>
    </footer>
  </article>
</template>
