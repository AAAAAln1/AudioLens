<script setup lang="ts">
import { useViewPosition } from "../../app/useViewPosition";
/**
 * 视图路由宿主：按当前视图渲染导入 / 诊断 / 参数 / 验证 / 工作区。
 *
 * 从 App.vue 抽出，保证应用壳不超过 500 行；本组件只做分发，不持有状态。
 */
import type { PresetMeta } from "../../app/usePreset";
import type { UiMode } from "../../app/useUiPrefs";
import type { SampleName } from "../../core/audio/samples";
import type { DiagnosisReport } from "../../core/diagnose/types";
import type { MeasurementResult } from "../../core/measure/types";
import type { BuiltInPreset, PresetIntensity } from "../../core/params/builtin-presets";
import type { ParamModule, ParamState } from "../../core/params/types";
import type { ProcessChain } from "../../core/process/chain-profile";
import type { ProcessResult } from "../../core/process/types";
import type { VerifyReport } from "../../core/verify/types";
import { t } from "../i18n/zh-CN";
import type { AppView, ProgressInfo, UiError } from "../types";
import AppButton from "../primitives/AppButton.vue";
import { defineAsyncComponent, watch } from "vue";
import ImportView from "../views/ImportView.vue";

const loadDiagnosis = () => import("../views/DiagnosisView.vue");
const DiagnosisView = defineAsyncComponent(loadDiagnosis);
const ParameterView = defineAsyncComponent(() => import("../views/ParameterView.vue"));
const VerifyView = defineAsyncComponent(() => import("../views/VerifyView.vue"));
const WorkspaceView = defineAsyncComponent(() => import("../views/WorkspaceView.vue"));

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
    /** 当前视图。 */
    view: AppView;
    landing?: boolean;
    exportDisabled?: boolean;
    /** 会话文件名。 */
    fileName?: string | null;
    /** 音频信息。 */
    audioInfo?: AudioInfo | null;
    /** 原始测量。 */
    measurement?: MeasurementResult | null;
    /** 诊断报告。 */
    diagnosis?: DiagnosisReport | null;
    /** 是否诊断中。 */
    analyzing?: boolean;
    /** 是否解码中。 */
    decoding?: boolean;
    /** 解码进度。 */
    progress?: ProgressInfo | null;
    /** 参数状态。 */
    params: ParamState;
    /** 是否处理中。 */
    processing?: boolean;
    /** 参数非法提示。 */
    invalidMessage?: string | null;
    /** 用户预设列表。 */
    presets?: readonly PresetMeta[];
    /** 处理链。 */
    chain?: ProcessChain;
    /** 内置预设。 */
    builtInPresets?: readonly BuiltInPreset[];
    /** 预设强度。 */
    presetIntensity?: PresetIntensity;
    /** 生效预设。 */
    activePresetId?: string | null;
    /** 预设结果摘要。 */
    presetResult?: string | null;
    /** 是否可撤销预设。 */
    presetUndoAvailable?: boolean;
    /** 界面模式。 */
    mode?: UiMode;
    /** 选中的模块。 */
    selectedModule?: ParamModule | null;
    /** 处理结果。 */
    processResult?: ProcessResult | null;
    /** 验证报告。 */
    verifyReport?: VerifyReport | null;
    /** 原始声道。 */
    originalChannels?: readonly Float32Array[];
    /** 处理后声道。 */
    processedChannels?: readonly Float32Array[];
  }>(),
  {
    fileName: null,
    audioInfo: null,
    measurement: null,
    diagnosis: null,
    analyzing: false,
    decoding: false,
    progress: null,
    processing: false,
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
    processResult: null,
    verifyReport: null,
    originalChannels: () => [],
    processedChannels: () => [],
  },
);

const emit = defineEmits<{
  select: [file: File];
  sample: [name: SampleName];
  error: [error: UiError];
  "enter-params": [];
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
  "update:mode": [mode: UiMode];
  "select-module": [module: ParamModule];
  "ask-agent": [module: ParamModule];
  "explain-module": [module: ParamModule];
  "export-wav": [];
  "export-params": [];
  rediagnose: [];
  "back-to-params": [];
}>();

/** 验证视图前置条件：必须有处理结果与验证报告。 */
const host = useViewPosition(props);
// 用户开始解码后就加载诊断界面，避免测量完成后再等一次网络往返。
watch(() => props.decoding, (decoding) => {
  if (decoding) void loadDiagnosis().catch(() => undefined);
});
const canVerify = (): boolean => props.processResult !== null && props.verifyReport !== null;
</script>

<template>
  <div id="task-actions" class="task-actions" :class="{ 'task-actions--open': props.view === 'parameter' }"></div>
  <div ref="host" class="console__view" :class="{ 'console__view--edit': props.view === 'parameter' }">
    <ImportView
      v-if="props.view === 'import'"
      :landing="props.landing"
      :disabled="props.decoding"
      :decoding="props.decoding"
      :progress="props.progress"
      :file-name="props.fileName"
      @select="(file) => emit('select', file)"
      @sample="(name) => emit('sample', name)"
      @error="(error) => emit('error', error)"
    />

    <DiagnosisView
      v-else-if="props.view === 'diagnosis'"
      :file-name="props.fileName"
      :audio-info="props.audioInfo"
      :measurement="props.measurement"
      :diagnosis="props.diagnosis"
      :analyzing="props.analyzing"
      :progress="props.progress"
      @enter-params="emit('enter-params')"
      @enhance="emit('apply-preset', 'general-enhance', props.presetIntensity)"
    />

    <ParameterView
      v-else-if="props.view === 'parameter'"
      :params="props.params"
      :processing="props.processing"
      :progress="props.progress"
      :invalid-message="props.invalidMessage"
      :presets="props.presets"
      :chain="props.chain"
      :built-in-presets="props.builtInPresets"
      :preset-intensity="props.presetIntensity"
      :active-preset-id="props.activePresetId"
      :preset-result="props.presetResult"
      :preset-undo-available="props.presetUndoAvailable"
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
      @apply-preset="(id, intensity) => emit('apply-preset', id, intensity)"
      @undo-preset="emit('undo-preset')"
      @update:mode="(mode) => emit('update:mode', mode)"
      @select-module="(module) => emit('select-module', module)"
      @explain-module="(module) => emit('explain-module', module)"
      @ask-agent="(module) => emit('ask-agent', module)"
    />

    <VerifyView
      v-else-if="props.view === 'verify' && canVerify()"
      :simple="props.mode === 'simple'"
      :streaming="props.audioInfo?.mode === 'streaming'"
      :export-disabled="Boolean(props.exportDisabled)"
      :file-name="props.fileName"
      :process-result="props.processResult as ProcessResult"
      :verify-report="props.verifyReport as VerifyReport"
      :original-channels="props.originalChannels"
      :processed-channels="props.processedChannels"
      @export-wav="emit('export-wav')"
      @export-params="emit('export-params')"
      @rediagnose="emit('rediagnose')"
      @back-to-params="emit('back-to-params')"
    />

    <section v-else-if="props.view === 'verify'" class="card" aria-labelledby="verify-empty-title">
      <h2 id="verify-empty-title" class="view__card-title">{{ t("verify.title") }}</h2>
      <p class="view__subtitle">{{ t("verify.empty") }}</p>
      <AppButton variant="primary" @click="emit('enter-params')">{{ t("verify.goParams") }}</AppButton>
    </section>

    <WorkspaceView v-else-if="props.view === 'workspace'" @select="(file) => emit('select', file)" />
  </div>
</template>
