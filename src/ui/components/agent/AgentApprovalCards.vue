<script lang="ts">
/**
 * 审批剩余时间（纯函数，导出便于单测）。
 */

/** 审批请求的最小结构（避免与 setup 块的类型导入重名）。 */
interface ApprovalLike {
  /** 过期时间戳（毫秒）。 */
  readonly expiresAt: number;
}

/**
 * 判断审批是否已过期。
 *
 * @param approval 审批请求
 * @param nowMs 当前毫秒
 * @returns 是否过期
 */
export function isExpired(approval: ApprovalLike, nowMs: number): boolean {
  return nowMs > approval.expiresAt;
}

/**
 * 把剩余毫秒格式化为 `m:ss`。
 *
 * @param remainingMs 剩余毫秒
 * @returns 文本
 */
export function formatRemaining(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
</script>

<script setup lang="ts">
/**
 * 破坏性操作审批卡：一次性令牌、剩余时间倒计时、过期后禁用。
 *
 * 倒计时由父级每秒推进一个 `now`，本组件只做纯展示，保证可单测。
 */
import type { AgentApprovalRequest } from "../../../app/agent-approval";
import { t } from "../../i18n/zh-CN";
import AppButton from "../../primitives/AppButton.vue";

const props = defineProps<{
  /** 未消费的审批请求。 */
  approvals: readonly AgentApprovalRequest[];
  /** 当前毫秒时间戳。 */
  now: number;
}>();

const emit = defineEmits<{
  confirm: [token: string];
  reject: [token: string];
}>();

/**
 * 剩余时间文案：过期后返回过期提示。
 *
 * @param approval 审批请求
 * @returns 文案
 */
function remainingText(approval: AgentApprovalRequest): string {
  if (isExpired(approval, props.now)) {
    return t("agent.approval.expired");
  }
  return t("agent.approval.remaining").replace("{time}", formatRemaining(approval.expiresAt - props.now));
}
</script>

<template>
  <section v-if="props.approvals.length > 0" class="agent-approvals" data-testid="agent-approvals">
    <h3 class="agent-zone__subtitle">{{ t("agent.approvalTitle") }}</h3>
    <article v-for="approval in props.approvals" :key="approval.token" class="agent-approvals__item">
      <p class="agent-approvals__summary">{{ approval.summary }}</p>

      <p class="agent-approvals__note">
        {{ t("agent.approvalNote") }}
      </p>
      <p class="agent-approvals__ttl" :class="{ 'agent-approvals__ttl--expired': isExpired(approval, props.now) }">
        {{ t("agent.approval.ttl") }} · {{ remainingText(approval) }}
      </p>
      <div class="agent-zone__actions">
        <AppButton
          variant="danger"
          size="sm"
          :data-testid="`approval-confirm-${approval.tool}`"
          :disabled="isExpired(approval, props.now)"
          @click="emit('confirm', approval.token)"
        >
          {{ t("agent.approvalConfirm") }}
        </AppButton>
        <AppButton
          variant="secondary"
          size="sm"
          :data-testid="`approval-reject-${approval.tool}`"
          :disabled="isExpired(approval, props.now)"
          @click="emit('reject', approval.token)"
        >
          {{ t("agent.approvalReject") }}
        </AppButton>
      </div>
    </article>
  </section>
</template>
