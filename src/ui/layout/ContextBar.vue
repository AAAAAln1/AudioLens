<script setup lang="ts">
/**
 * 上下文条：当前视图标题、步骤指示与参数展开状态播报。
 *
 * 视图专属操作（进入参数、试听、应用、导出等）仍在各视图内部，避免同名按钮重复。
 */
import { computed } from "vue";
import type { UiMode } from "../../app/useUiPrefs";
import StepIndicator from "../components/StepIndicator.vue";
import { t } from "../i18n/zh-CN";
import type { AppView } from "../types";

const props = defineProps<{
  /** 当前视图。 */
  view: AppView;
  /** 界面模式。 */
  mode: UiMode;
}>();

/** 视图对应的步骤序号；工作区不计入步骤。 */
const STEP_INDEX: Readonly<Record<AppView, number>> = {
  import: 1,
  diagnosis: 2,
  parameter: 3,
  verify: 4,
  workspace: 0,
};

const step = computed<number>(() => STEP_INDEX[props.view]);

/** 视图标题文案键（03 §2.3：标题由上下文条承载）。 */
const TITLE_KEYS: Readonly<Record<AppView, string>> = {
  import: "import.title",
  diagnosis: "diagnosis.title",
  parameter: "parameter.title",
  verify: "verify.title",
  workspace: "workspace.title",
};

const title = computed<string>(() => t(TITLE_KEYS[props.view]));
</script>

<template>
  <div class="console__context">
    <h2 class="console__context-title" tabindex="-1">{{ title }}</h2>
    <StepIndicator v-if="step > 0" :current="step" />
    <p v-if="props.view === 'parameter'" class="visually-hidden" role="status">
      {{ t(`console.mode.announce.${props.mode}`) }}
    </p>
  </div>
</template>
