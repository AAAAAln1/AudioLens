<script setup lang="ts">
/**
 * 参数来源徽章。
 */
import { computed } from "vue";
import type { ParamSource } from "../../core/params/types";
import { t } from "../i18n/zh-CN";

const props = withDefaults(
  defineProps<{
    source: ParamSource;
    reason?: string | null;
  }>(),
  { reason: null },
);

const label = computed<string>(() => t(`source.${props.source}`));
const title = computed<string>(() => (props.reason ? `${label.value}：${props.reason}` : label.value));
</script>

<template>
  <span class="provenance-badge" :class="`provenance-badge--${props.source}`" :title="title">
    {{ label }}
  </span>
</template>
