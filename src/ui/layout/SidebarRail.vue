<script setup lang="ts">
/**
 * 左侧栏列：分隔条、折叠竖条与左栏面板。
 *
 * 从 App.vue 抽出（保证应用壳 ≤500 行）；本组件不持有状态。
 */
import type { PresetMeta } from "../../app/usePreset";
import type { SampleName } from "../../core/audio/samples";
import type { ParamModule, ParamState } from "../../core/params/types";
import type { ProcessChain } from "../../core/process/chain-profile";
import { LAYOUT_LIMITS } from "../../app/layout";
import { t } from "../i18n/zh-CN";
import PanelSeparator from "../components/PanelSeparator.vue";
import SidebarPanel from "./SidebarPanel.vue";
import type { AppView, UiError } from "../types";

/** 音频信息。 */
interface AudioInfo {
  /** 采样率。 */
  readonly sampleRate: number;
  /** 声道数。 */
  readonly channels: number;
  /** 每声道样本数。 */
  readonly samplesPerChannel: number;
  /** 导入模式。 */
  readonly mode?: "memory" | "streaming";
  /** 是否长音频。 */
  readonly longAudio?: boolean;
  /** 容量摘要。 */
  readonly capacityLabel?: string;
}

const props = withDefaults(
  defineProps<{
    /** 当前宽度（px）。 */
    width: number;
    /** 是否折叠。 */
    collapsed: boolean;
    /** 是否宽屏。 */
    wide: boolean;
    mobileOpen?: boolean;
    fileName?: string | null;
    stage?: string;
    audioInfo?: AudioInfo | null;
    view: AppView;
    presets?: readonly PresetMeta[];
    theme?: "light" | "dark";
    disabled?: boolean;
    params?: ParamState;
    chain?: ProcessChain;
    selectedModule?: ParamModule | null;
  }>(),
  {
    fileName: null,
    stage: "idle",
    audioInfo: null,
    presets: () => [],
    theme: "dark",
    disabled: false,
    params: () => ({}),
    chain: "product",
    selectedModule: null,
  },
);

const emit = defineEmits<{
  select: [file: File];
  sample: [name: SampleName];
  error: [error: UiError];
  navigate: [view: AppView];
  "preset-load": [name: string];
  "preset-remove": [name: string];
  "theme-toggle": [];
  reset: [];
  "select-module": [module: ParamModule];
  "start-tour": [];
  expand: [];
  close: [];
  width: [value: number];
  commit: [];
  "width-reset": [];
}>();
</script>

<template>
  <aside
    v-show="props.mobileOpen || (props.wide && !props.collapsed)"
    class="console__left"
    :style="{ width: `${props.width}px` }"
    :aria-label="t('workbench.leftPanel')"
  >
    <button v-if="props.mobileOpen" type="button" class="library-close" @click="emit('close')">
      {{ t("ink.close") }}
    </button>
    <SidebarPanel
      :file-name="props.fileName"
      :stage="props.stage"
      :audio-info="props.audioInfo"
      :view="props.view"
      :presets="props.presets"
      :theme="props.theme"
      :disabled="props.disabled"
      :params="props.params"
      :chain="props.chain"
      :selected-module="props.selectedModule"
      @select="(file) => emit('select', file)"
      @sample="(name) => emit('sample', name)"
      @error="(error) => emit('error', error)"
      @navigate="(next) => emit('navigate', next)"
      @preset-load="(name) => emit('preset-load', name)"
      @preset-remove="(name) => emit('preset-remove', name)"
      @theme-toggle="emit('theme-toggle')"
      @reset="emit('reset')"
      @select-module="(module) => emit('select-module', module)"
      @start-tour="emit('start-tour')"
    />
  </aside>
  <button
    v-if="props.wide && props.collapsed"
    type="button"
    class="console__rail-toggle console__rail-toggle--left"
    :aria-label="t('workbench.expandLeft')"
    :title="t('workbench.expandLeft')"
    @click="emit('expand')"
  >
    <span aria-hidden="true">⟩</span>
    <span class="visually-hidden">{{ t("workbench.expandLeft") }}</span>
  </button>
  <PanelSeparator
    v-if="props.wide && !props.collapsed"
    class="left-split"
    orientation="vertical"
    :value="props.width"
    :min="LAYOUT_LIMITS.left.min"
    :max="LAYOUT_LIMITS.left.max"
    :default-value="LAYOUT_LIMITS.left.default"
    :label="t('workbench.resizeLeft')"
    @update:value="emit('width', $event)"
    @commit="emit('commit')"
    @reset="emit('width-reset')"
  />
</template>
