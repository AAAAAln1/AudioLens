<script setup lang="ts">
/**
 * 步骤提示：进入视图时在顶部显示一行可关闭的引导文案。
 *
 * 提示 id 与文案键相同（如 `guide.hint.parameter.simple`）；关闭后由调用方记入
 * `dismissedHints`，同一提示不再出现。
 */
import { computed } from "vue";
import { t } from "../i18n/zh-CN";
import IconButton from "../primitives/IconButton.vue";

const props = defineProps<{
  /** 所属视图。 */
  view: "import" | "diagnosis" | "parameter" | "verify" | "workspace";
  /** 界面模式：仅参数视图区分简单 / 专业。 */
  mode: "simple" | "pro";
  /** 已关闭的提示 id。 */
  dismissed: readonly string[];
}>();

const emit = defineEmits<{
  dismiss: [id: string];
}>();

/** 提示 id，与文案键一致。 */
const hintId = computed<string>(() =>
  props.view === "parameter" ? `guide.hint.parameter.${props.mode}` : `guide.hint.${props.view}`,
);

/** 是否显示：已关闭的提示不再渲染。 */
const visible = computed<boolean>(() => !props.dismissed.includes(hintId.value));
</script>

<template>
  <div v-if="visible" class="guide-hint" :data-hint-id="hintId">
    <p class="guide-hint__text">{{ t(hintId) }}</p>
    <IconButton icon="close" :size="24" :label="t('guide.hint.close')" @click="emit('dismiss', hintId)" />
  </div>
</template>
