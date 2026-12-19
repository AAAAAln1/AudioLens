<script setup lang="ts">
/**
 * 计划卡：版本号、步骤（序号 + 说明 + 模式标签）与可折叠的工具轨迹明细。
 */
import type { AgentPlan, AgentPlanStep, AgentToolTrace } from "../../core/agent/types";
import { t } from "../i18n/zh-CN";
import StatusPill from "../primitives/StatusPill.vue";

const props = defineProps<{
  /** 计划。 */
  plan: AgentPlan;
  /** 工具轨迹。 */
  traces?: readonly AgentToolTrace[];
}>();

/**
 * 步骤模式：需确认 → confirm；可逆直接执行 → direct；其余 → suggest。
 *
 * @param step 步骤
 * @returns 模式键后缀
 */
function modeOf(step: AgentPlanStep): "direct" | "suggest" | "confirm" {
  if (step.requiresApproval) {
    return "confirm";
  }
  return step.tool === "apply_params" ? "direct" : "suggest";
}
</script>

<template>
  <details class="agent-plan" aria-labelledby="agent-plan-title" data-testid="agent-plan">
    <summary id="agent-plan-title" class="agent-zone__subtitle">
      {{ t("agent.planTitle").replace("{version}", String(props.plan.version)) }} ·
      {{ t("agent.steps").replace("{n}", String(plan.steps.length)) }}
    </summary>
    <ol class="agent-plan__steps">
      <li v-for="(step, index) in props.plan.steps" :key="step.stepId" class="agent-plan__step">
        <span class="agent-plan__index">{{ index + 1 }}</span>
        <span class="agent-plan__tool">{{ step.tool }}</span>
        <span class="agent-plan__reason">{{ step.reason }}</span>
        <StatusPill v-if="step.requiresApproval" variant="warn">{{ t("agent.requiresApproval") }}</StatusPill>
        <StatusPill v-else variant="neutral">{{ t(`agent.zone.stepMode.${modeOf(step)}`) }}</StatusPill>
      </li>
    </ol>
    <details v-if="props.traces && props.traces.length > 0" class="agent-plan__traces">
      <summary class="agent-plan__traces-summary">{{ t("agent.planTraces") }}</summary>
      <ul class="agent-plan__trace-list">
        <li v-for="(trace, index) in props.traces" :key="`${trace.tool}-${index}`" class="agent-plan__trace">
          {{ trace.tool }}：{{ trace.resultSummary }}
        </li>
      </ul>
    </details>
  </details>
</template>
