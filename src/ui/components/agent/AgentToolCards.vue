<script setup lang="ts">
/**
 * 工具卡：LED + 工具名 + 摘要，只显示最近 6 条。
 */
import { computed } from "vue";
import type { AgentToolCard } from "../../../app/agent-types";
import { t } from "../../i18n/zh-CN";
import LedIndicator from "../../primitives/LedIndicator.vue";

const props = defineProps<{
  /** 工具卡（按时间正序）。 */
  cards: readonly AgentToolCard[];
}>();

/** 只保留最近 6 条。 */
const recent = computed<readonly AgentToolCard[]>(() => props.cards.slice(-6));

/**
 * 工具状态 → LED 状态。
 *
 * @param status 工具状态
 * @returns LED 状态
 */
function ledOf(status: AgentToolCard["status"]): "on" | "error" | "busy" {
  if (status === "ok") {
    return "on";
  }
  return status === "failed" ? "error" : "busy";
}

/**
 * 工具状态 → 文案。
 *
 * @param status 工具状态
 * @returns 文案
 */
function statusText(status: AgentToolCard["status"]): string {
  if (status === "ok") {
    return t("agent.toolOk");
  }
  return status === "failed" ? t("agent.toolFailed") : t("agent.toolPending");
}

function timing(card: AgentToolCard): string {
  return card.durationMs === undefined || card.status === "pending" ? "" : ` · ${card.durationMs} ms`;
}
</script>

<template>
  <details v-if="recent.length > 0" class="agent-tools" :aria-label="t('agent.toolCards')">
    <summary class="agent-zone__subtitle">
      {{ t("agent.toolCards") }} · {{ recent.length }}
      <span v-if="recent.some((card) => card.status === 'failed')" class="agent-tools__error">{{
        t("agent.toolFailed")
      }}</span>
    </summary>
    <ul class="agent-tools__list">
      <li
        v-for="card in recent"
        :key="card.id"
        class="agent-tools__item"
        :class="`agent-tools__item--${card.status}`"
        :data-testid="`agent-tool-${card.tool}`"
      >
        <LedIndicator :state="ledOf(card.status)" :size="8" />
        <span class="agent-tools__name" :title="card.stepId ?? card.tool">{{ card.tool }}</span>
        <span class="agent-tools__status">{{ statusText(card.status) }}{{ timing(card) }}</span>
        <div v-if="card.argsSummary" class="agent-tools__summary">
          {{ t("agent.arguments") }} · {{ card.argsSummary }}
        </div>
        <div v-if="card.resultSummary" class="agent-tools__summary">
          {{ t("agent.output") }} · {{ card.resultSummary }}
        </div>
        <code v-if="card.errorCode" class="agent-tools__error">{{ card.errorCode }}</code>
      </li>
    </ul>
  </details>
</template>
