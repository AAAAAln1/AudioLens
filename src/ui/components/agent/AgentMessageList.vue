<script setup lang="ts">
/**
 * 消息流：用户气泡右对齐、Agent 气泡左对齐、系统提示居中。
 *
 * 按消息序号定位参数结果。
 */
import { computed } from "vue";
import type { AgentMessage, AgentStage } from "../../../core/agent/types";
import { t } from "../../i18n/zh-CN";
import AgentStageBar, { type ChatProgress } from "./AgentStageBar.vue";

const props = defineProps<{
  /** 消息列表。 */
  messages: readonly AgentMessage[];
  stage: AgentStage;
  busy: boolean;
  progress?: ChatProgress | null;
}>();
const latestAgentIndex = computed(() =>
  props.messages.reduce((latest, message, index) => (message.role === "agent" ? index : latest), -1),
);
</script>

<template>
  <ul class="agent-messages" aria-live="polite">
    <template v-for="(message, index) in props.messages" :key="message.turnIndex">
      <li class="agent-messages__item" :class="`agent-messages__item--${message.role}`" :data-role="message.role">
        <strong
          v-if="message.role !== 'system' && props.messages[index - 1]?.role !== message.role"
          class="agent-messages__author"
        >
          {{ t(message.role === "user" ? "agent.you" : "agent.title") }}
        </strong>
        <AgentStageBar
          v-if="message.role === 'agent' && props.busy && index === latestAgentIndex"
          :stage="props.stage"
          :busy="props.busy"
          :progress="props.progress ?? null"
        />
        <span class="agent-messages__text" dir="auto">{{ message.text }}</span>
      </li>
      <slot name="after" :message="message" />
    </template>
  </ul>
</template>
