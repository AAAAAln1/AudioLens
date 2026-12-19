<script setup lang="ts">
/**
 * 参数视图：预设增强与手动调参。
 */
import type { PresetMeta } from "../../app/usePreset";
import type { BuiltInPreset, PresetIntensity } from "../../core/params/builtin-presets";
import type { ParamModule, ParamState } from "../../core/params/types";
import type { ProcessChain } from "../../core/process/chain-profile";
import { t } from "../i18n/zh-CN";
import type { ProgressInfo } from "../types";
import ParameterPanel from "../components/ParameterPanel.vue";
import PresetGallery from "../components/PresetGallery.vue";

/** 界面模式。 */
type ViewMode = "simple" | "pro";

const props = withDefaults(
  defineProps<{
    params: ParamState;
    processing?: boolean;
    progress?: ProgressInfo | null;
    invalidMessage?: string | null;
    presets?: readonly PresetMeta[];
    chain?: ProcessChain;
    builtInPresets?: readonly BuiltInPreset[];
    presetIntensity?: PresetIntensity;
    activePresetId?: string | null;
    presetResult?: string | null;
    presetUndoAvailable?: boolean;
    mode?: ViewMode;
    selectedModule?: ParamModule | null;
  }>(),
  {
    processing: false,
    progress: null,
    invalidMessage: null,
    presets: () => [],
    chain: "product",
    builtInPresets: () => [],
    presetIntensity: "standard",
    activePresetId: null,
    presetResult: null,
    presetUndoAvailable: false,
    mode: "simple",
    selectedModule: null,
  },
);

const emit = defineEmits<{
  update: [key: string, value: unknown];
  "reset-param": [key: string];
  "reset-group": [keys: string[]];
  apply: [];
  preview: [];
  cancel: [];
  "preset-save": [name: string, note: string];
  "preset-export": [name: string, note: string];
  "preset-load": [name: string];
  "preset-remove": [name: string];
  "preset-import": [file: File];
  "apply-preset": [id: string, intensity: PresetIntensity];
  "undo-preset": [];
  "update:mode": [mode: ViewMode];
  "select-module": [module: ParamModule];
  "explain-module": [module: ParamModule];
  "ask-agent": [module: ParamModule];
}>();
</script>

<template>
  <section class="view parameter-view" :data-mode="props.mode" :aria-label="t('parameter.title')">
    <PresetGallery
      v-if="props.builtInPresets.length > 0"
      :presets="props.builtInPresets"
      :intensity="props.presetIntensity"
      :active-id="props.activePresetId"
      :busy="props.processing"
      :result-summary="props.presetResult"
      :undo-available="props.presetUndoAvailable"
      @apply="(id, intensity) => emit('apply-preset', id, intensity)"
      @undo="emit('undo-preset')"
    />

    <ParameterPanel
      :params="props.params"
      :defer-details="props.builtInPresets.length > 0"
      :processing="props.processing"
      :progress="props.progress"
      :invalid-message="props.invalidMessage"
      :presets="props.presets"
      :chain="props.chain"
      :mode="props.mode"
      :selected-module="props.selectedModule"
      @update="(key, value) => emit('update', key, value)"
      @reset-param="(key) => emit('reset-param', key)"
      @reset-group="(keys) => emit('reset-group', keys)"
      @apply="emit('apply')"
      @preview="emit('preview')"
      @cancel="emit('cancel')"
      @preset-save="(name, note) => emit('preset-save', name, note)"
      @preset-export="(name, note) => emit('preset-export', name, note)"
      @preset-load="(name) => emit('preset-load', name)"
      @preset-remove="(name) => emit('preset-remove', name)"
      @preset-import="(file) => emit('preset-import', file)"
      @update:mode="(mode) => emit('update:mode', mode)"
      @select-module="(module) => emit('select-module', module)"
      @explain-module="(module) => emit('explain-module', module)"
      @ask-agent="(module) => emit('ask-agent', module)"
    />
  </section>
</template>
