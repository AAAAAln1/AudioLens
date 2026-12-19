<script setup lang="ts">
/**
 * 参数来源点：4px 圆点，颜色表达来源。
 *
 * 来源与理由写进 `title` 与 `aria-label`；`label` 只在拼不出说明时作为兜底可访问名。
 */
import { computed } from "vue";
import { t } from "../i18n/zh-CN";

/** 参数来源。 */
export type ProvenanceSource = "default" | "derived" | "model" | "user";

const props = withDefaults(
  defineProps<{
    /** 来源。 */
    source: ProvenanceSource;
    /** 理由；缺省时显示“默认”。 */
    reason?: string | null;
    /** 参数名，作为兜底可访问名。 */
    label: string;
  }>(),
  { reason: null },
);

/** 来源说明。 */
const description = computed<string>(() =>
  t("primitives.source").replace("{reason}", props.reason || t("primitives.source.none")),
);

/** 可访问名。 */
const accessibleName = computed<string>(() => description.value || props.label);
</script>

<template>
  <span
    class="al-provenance-dot"
    :class="`al-provenance-dot--${props.source}`"
    role="img"
    :aria-label="accessibleName"
    :title="description"
  ></span>
</template>
