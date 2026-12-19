<script setup lang="ts">
/**
 * 补丁建议条：待确认参数修改的全局入口。
 *
 * 与 Agent 区内「确认应用 / 拒绝」共用同一套动作（由父级接线到同一函数），行为完全一致。
 */
import { computed } from "vue";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";

const props = defineProps<{
  /** 是否显示。 */
  open: boolean;
  /** 待确认的参数差异。 */
  changes: readonly { readonly key: string; readonly label: string; readonly from: string; readonly to: string }[];
}>();

const emit = defineEmits<{
  view: [];
  apply: [];
  reject: [];
}>();

/** 最多展示 3 条差异。 */
const visible = computed(() => props.changes.slice(0, 3));
</script>

<template>
  <section v-if="props.open && props.changes.length > 0" class="agent-patch-bar" data-testid="agent-patch-bar">
    <p class="agent-patch-bar__title">
      {{ t("agent.patch.title").replace("{count}", String(props.changes.length)) }}
    </p>
    <ul class="agent-patch-bar__diff">
      <li v-for="change in visible" :key="change.key" class="agent-patch-bar__row">
        <span class="agent-patch-bar__label">{{ change.label }}</span>
        <span class="agent-patch-bar__old">{{ change.from }}</span>
        <span class="agent-patch-bar__arrow" aria-hidden="true">→</span>
        <span class="agent-patch-bar__new">{{ change.to }}</span>
      </li>
    </ul>
    <div class="agent-patch-bar__actions">
      <AppButton size="sm" variant="ghost" @click="emit('view')">{{ t("agent.patch.view") }}</AppButton>
      <AppButton size="sm" variant="primary" @click="emit('apply')">{{ t("agent.approve") }}</AppButton>
      <AppButton size="sm" variant="secondary" @click="emit('reject')">{{ t("agent.reject") }}</AppButton>
    </div>
  </section>
</template>
