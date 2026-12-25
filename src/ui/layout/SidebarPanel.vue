<script setup lang="ts">
/**
 * 左侧栏：导入、样片、当前会话、工作流导航、处理链、Preset 与页脚。
 */
import { computed, inject, ref, type Ref } from "vue";
import { isSupportedFileName, MEDIA_ACCEPT } from "../../app/audio-decode";
import { prefetchSampleBundle } from "../../app/sample-loader";
import { videoKey } from "../../app/video-session";
import { sampleAssetPath, type SampleName } from "../../core/audio/samples";
import type { ParamModule, ParamState } from "../../core/params/types";
import type { ProcessChain } from "../../core/process/chain-profile";
import type { PresetMeta } from "../../app/usePreset";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";
import LedIndicator from "../primitives/LedIndicator.vue";
import Panel from "../primitives/Panel.vue";
import PopoverMenu from "../primitives/PopoverMenu.vue";
import StatusPill from "../primitives/StatusPill.vue";
import { isModuleEnabled, listChainModules } from "../params/module-enable";
import type { AppView, UiError } from "../types";

const props = withDefaults(
  defineProps<{
    fileName?: string | null;
    stage?: string;
    audioInfo?: {
      readonly sampleRate: number;
      readonly channels: number;
      readonly samplesPerChannel: number;
      readonly mode?: "memory" | "streaming";
      readonly longAudio?: boolean;
      readonly capacityLabel?: string;
    } | null;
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
}>();

const inputId = "audiolens-sidebar-file-input";
const fileInput = ref<HTMLInputElement | null>(null);
const selectedPreset = ref<string>("");
const focused = inject<Ref<boolean>>("focusedDiagnosis", ref(false));
const detailsOpen = ref(false);
const toolsOpen = ref(false);
const review = inject<Ref<boolean>>("focusedReview", ref(false));
const video = inject(videoKey, null);
const film = computed(() => (review.value ? video?.source.value : null));
const showDetails = computed(() => (!focused.value && !review.value) || detailsOpen.value);
const showTools = computed(() => (!focused.value && !review.value) || toolsOpen.value);

const samples: readonly { name: SampleName; label: string }[] = [
  { name: "melodic", label: t("import.sample.melodic") },
];

/**
 * 悬停、聚焦或触摸样片入口时并行拉取原片、音频、探测信息与封面。
 *
 * @param name 样片名
 */
function warmSample(name: SampleName): void {
  if (props.disabled) return;
  prefetchSampleBundle(sampleAssetPath(name));
}

const navigation: readonly { view: AppView; label: string }[] = [
  { view: "import", label: t("step.import") },
  { view: "diagnosis", label: t("step.diagnosis") },
  { view: "parameter", label: t("step.parameter") },
  { view: "verify", label: t("step.verify") },
  { view: "workspace", label: t("workspace.title") },
];

/** 工作流步骤序号：工作区不计入步骤。 */
const STEP_ORDER: Readonly<Record<AppView, number>> = {
  import: 0,
  diagnosis: 1,
  parameter: 2,
  verify: 3,
  workspace: -1,
};

const chainModules = computed<readonly ParamModule[]>(() => listChainModules(props.chain));

const presetOptions = computed(() => props.presets.map((preset) => ({ value: preset.name, label: preset.name })));

/**
 * 阶段文案。
 *
 * @param stage 阶段
 * @returns 文案
 */
function stageLabel(stage: string): string {
  return t(`workbench.stage.${stage}`, stage);
}

/**
 * 模块名。
 *
 * @param module 模块
 * @returns 文案
 */
function moduleLabel(module: ParamModule): string {
  return t(`parameter.module.${module}`, module);
}

/**
 * 判断步骤状态。
 *
 * @param view 视图
 * @returns 状态类名
 */
function stepState(view: AppView): string {
  const order = STEP_ORDER[view];
  if (order < 0) {
    return "";
  }
  const current = STEP_ORDER[props.view];
  if (order === current) {
    return "sidebar__step--current";
  }
  return order < current ? "sidebar__step--done" : "sidebar__step--pending";
}

/**
 * 格式化时长。
 *
 * @param samples 采样点
 * @param sampleRate 采样率
 * @returns 时长文本
 */
function formatDuration(samples: number, sampleRate: number): string {
  if (!Number.isFinite(samples) || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return "—";
  }
  const seconds = samples / sampleRate;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${minutes}:${rest.toFixed(1).padStart(4, "0")}`;
}

/**
 * 打开文件选择。
 */
function clickImport(): void {
  fileInput.value?.click();
}

/**
 * 选择文件。
 *
 * @param event 事件
 */
function onChange(event: Event): void {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  if (file) {
    if (!isSupportedFileName(file.name)) {
      emit("error", { code: "UNSUPPORTED_FORMAT", message: t("import.formats") });
    } else {
      emit("select", file);
    }
  }
  target.value = "";
}

/**
 * 加载所选 Preset。
 */
function loadPreset(): void {
  if (selectedPreset.value.length > 0) {
    emit("preset-load", selectedPreset.value);
  }
}
</script>

<template>
  <div class="sidebar">
    <h2 class="visually-hidden">{{ t("workbench.leftPanel") }}</h2>
    <Panel v-show="!film || showTools" :title="t(film ? 'workbench.import' : 'ink.files')">
      <div class="sidebar__actions">
        <AppButton
          v-if="!focused"
          variant="ghost"
          size="md"
          icon="import"
          :disabled="props.disabled"
          @click="clickImport"
        >
          {{ t("workbench.import") }}
        </AppButton>
        <input
          :id="inputId"
          ref="fileInput"
          class="visually-hidden"
          type="file"
          :accept="MEDIA_ACCEPT"
          :disabled="props.disabled"
          :aria-label="t('dropzone.inputLabel')"
          @change="onChange"
        />
        <AppButton size="md" data-testid="reset-demo" icon="reset" @click="emit('reset')">
          {{ t("app.resetDemo") }}
        </AppButton>
      </div>
    </Panel>

    <button
      v-if="focused || review"
      class="sidebar__tools"
      :aria-label="t(film ? 'video.options' : 'studio.tools')"
      type="button"
      :aria-expanded="toolsOpen"
      @click="toolsOpen = !toolsOpen"
    >
      {{ t(film ? "video.options" : "studio.tools") }}
    </button>
    <Panel v-show="showTools" :title="t('workbench.samples')">
      <div class="sidebar__samples">
        <AppButton
          v-for="sample in samples"
          :key="sample.name"
          size="sm"
          icon="wave"
          :disabled="props.disabled"
          @pointerenter="warmSample(sample.name)"
          @focus="warmSample(sample.name)"
          @touchstart="warmSample(sample.name)"
          @click="emit('sample', sample.name)"
        >
          {{ sample.label }}
        </AppButton>
      </div>
    </Panel>

    <Panel :title="t(film ? 'video.track' : 'workbench.session')" class="sidebar__session">
      <template #actions>
        <button
          v-if="focused || review"
          type="button"
          class="sidebar__details"
          :aria-label="t('studio.details')"
          :aria-expanded="detailsOpen"
          @click="detailsOpen = !detailsOpen"
        >
          {{ t("studio.details") }}
        </button>
      </template>
      <dl class="sidebar__info">
        <div class="sidebar__info-row">
          <dt>{{ t("workbench.file") }}</dt>
          <dd tabindex="0" :title="props.fileName ?? ''">{{ props.fileName ?? t("workbench.noFile") }}</dd>
        </div>
        <div v-if="showDetails" class="sidebar__info-row">
          <dt>{{ t("workbench.stage") }}</dt>
          <dd>
            <StatusPill variant="neutral" data-testid="stage-badge">{{ stageLabel(props.stage) }}</StatusPill>
          </dd>
        </div>
        <template v-if="props.audioInfo && showDetails">
          <div class="sidebar__info-row">
            <dt>{{ t("diagnosis.sampleRate") }}</dt>
            <dd>{{ props.audioInfo.sampleRate }} Hz</dd>
          </div>
          <div class="sidebar__info-row">
            <dt>{{ t("diagnosis.channels") }}</dt>
            <dd>{{ props.audioInfo.channels }}</dd>
          </div>
          <div class="sidebar__info-row">
            <dt>{{ t("workbench.duration") }}</dt>
            <dd>
              {{ formatDuration(props.audioInfo.samplesPerChannel, props.audioInfo.sampleRate) }}
            </dd>
          </div>
        </template>
        <div v-if="props.audioInfo?.longAudio" class="sidebar__info-row">
          <dt>{{ t("severity.info") }}</dt>
          <dd role="status" data-testid="long-audio-hint">{{ t("import.longAudio") }}</dd>
        </div>
        <template v-if="props.audioInfo && (showDetails || props.audioInfo.mode === 'streaming')">
          <div v-if="props.audioInfo.mode === 'streaming'" class="sidebar__info-row">
            <dt>{{ t("import.mode") }}</dt>
            <dd>{{ t("import.streaming") }}</dd>
          </div>
          <div v-if="props.audioInfo.capacityLabel" class="sidebar__info-row">
            <dt>{{ t("import.capacity") }}</dt>
            <dd data-testid="capacity-label">{{ props.audioInfo.capacityLabel }}</dd>
          </div>
        </template>
      </dl>
    </Panel>

    <nav class="sidebar__nav" :aria-label="t('workbench.nav')">
      <button
        v-for="(item, index) in navigation"
        :key="item.view"
        type="button"
        class="sidebar__nav-item"
        :class="{ 'sidebar__nav-item--active': props.view === item.view }"
        :aria-current="props.view === item.view ? 'page' : false"
        @click="emit('navigate', item.view)"
      >
        <span
          class="sidebar__step"
          :class="stepState(item.view)"
          :data-index="index < 4 ? `0${index + 1}` : ''"
          aria-hidden="true"
        ></span>
        {{ (focused || review) && index < 4 ? t(`landing.step${index + 1}`) : item.label }}
      </button>
    </nav>

    <Panel v-show="showTools" :title="t('console.rail.chain')" class="sidebar__modules">
      <ul class="sidebar__chain">
        <li v-for="module in chainModules" :key="module">
          <button
            type="button"
            class="sidebar__chain-item"
            :class="{ 'sidebar__chain-item--active': props.selectedModule === module }"
            :aria-pressed="props.selectedModule === module"
            @click="emit('select-module', module)"
          >
            <LedIndicator :state="props.audioInfo && isModuleEnabled(module, props.params) ? 'on' : 'off'" />
            <span>{{ moduleLabel(module) }}</span>
          </button>
        </li>
      </ul>
    </Panel>

    <Panel v-show="showTools" :title="t('workbench.presets')">
      <div v-if="props.presets.length > 0" class="sidebar__preset">
        <PopoverMenu
          id="sidebar-preset-select"
          v-model="selectedPreset"
          :options="presetOptions"
          v-bind="{ ariaLabel: t('preset.select') }"
          :placeholder="t('preset.select')"
        />
        <div class="sidebar__preset-actions">
          <AppButton size="sm" :disabled="selectedPreset.length === 0" @click="loadPreset">
            {{ t("preset.load") }}
          </AppButton>
          <AppButton
            size="sm"
            variant="danger"
            :disabled="selectedPreset.length === 0"
            @click="emit('preset-remove', selectedPreset)"
          >
            {{ t("preset.delete") }}
          </AppButton>
        </div>
      </div>
      <p v-else class="sidebar__hint">{{ t("preset.empty") }}</p>
    </Panel>

    <div v-show="!film || showTools" class="sidebar__footer">
      <AppButton
        size="sm"
        variant="ghost"
        :icon="props.theme === 'dark' ? 'sun' : 'moon'"
        @click="emit('theme-toggle')"
      >
        {{ props.theme === "light" ? t("app.theme.dark") : t("app.theme.light") }}
      </AppButton>
      <AppButton size="sm" variant="ghost" icon="help" data-testid="sidebar-tour" @click="emit('start-tour')">
        {{ t("console.help.tour") }}
      </AppButton>
      <p class="sidebar__hint">{{ t("import.privacy") }}</p>
    </div>
  </div>
</template>
