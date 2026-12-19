<script setup lang="ts">
/**
 * 工作区视图：目录选择、文件统计、批量处理队列与逐文件结果。
 *
 * 批量处理串行执行，写输出目录；回退路径逐文件下载，不覆盖原文件。
 */
import { nextTick, computed, onBeforeUnmount, ref } from "vue";
import { AudioLensError } from "../../core/errors";
import { BUILT_IN_PRESETS, type PresetIntensity } from "../../core/params/builtin-presets";
import type { WorkspaceFile, WorkspaceHandle } from "../../app/workspace/types";
import { workspaceStats } from "../../app/workspace/types";
import {
  runWorkspaceBatch,
  type BatchFileResult,
  type BatchProgress,
  type BatchSummary,
} from "../../app/workspace/batch";
import { measureAudio, processAudio } from "../../app/audio-jobs";
import { createFallbackWorkspace, filesFromDrop, filesFromInput } from "../../app/workspace/fallback";
import { openWorkspaceDirectory } from "../../app/workspace/fs-access";
import { triggerDownload } from "../../app/download";
import { t } from "../i18n/zh-CN";
import WorkspaceAudioPlayer from "../components/WorkspaceAudioPlayer.vue";
import AppButton from "../primitives/AppButton.vue";
import EmptyState from "../primitives/EmptyState.vue";
import InlineProgress from "../primitives/InlineProgress.vue";
import Panel from "../primitives/Panel.vue";
const emit = defineEmits<{ select: [file: File] }>();

/** 工作区可内联播放的音频扩展名。 */
const AUDIO_EXTENSIONS = [".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg"] as const;

/**
 * 判断文件是否为可播放音频。
 *
 * @param name 文件名
 * @returns 是否音频
 */
function isPlayableAudio(name: string): boolean {
  const lower = name.toLowerCase();
  return AUDIO_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

const files = ref<readonly WorkspaceFile[]>([]);
const rootName = ref(t("workspace.localFiles"));
const message = ref<string | null>(null);
const outputDir = ref("audiolens-output");
const presetId = ref<string>("");
const intensity = ref<PresetIntensity>("standard");
const fileInput = ref<HTMLInputElement | null>(null);
const directoryInput = ref<HTMLInputElement | null>(null);
const running = ref(false);
const progress = ref<BatchProgress | null>(null);
const results = ref<readonly BatchFileResult[]>([]);
const summary = ref<BatchSummary | null>(null);
const playerUrl = ref<string | null>(null);
const playerName = ref("");
let handle: WorkspaceHandle | null = null;
let controller: AbortController | null = null;

/**
 * 释放当前播放器地址。
 */
function releasePlayer(): void {
  if (playerUrl.value) {
    try {
      const previous = playerUrl.value;
      void nextTick(() => URL.revokeObjectURL(previous));
    } catch {
      // 环境不支持 object URL 时忽略。
    }
  }
  playerUrl.value = null;
  playerName.value = "";
}

/**
 * 为第一个音频文件创建内联播放地址。
 *
 * @param list 文件
 */
function attachPlayer(list: readonly File[]): void {
  releasePlayer();
  const target = list.find((file) => isPlayableAudio(file.name));
  if (!target) {
    return;
  }
  try {
    playerUrl.value = URL.createObjectURL(target);
    playerName.value = target.name;
  } catch {
    playerUrl.value = null;
    playerName.value = "";
  }
}

const stats = computed(() => workspaceStats(files.value));
const audioFiles = computed(() => files.value.filter((file) => file.kind === "audio"));

async function openVideo(path: string) {
  const current = handle;
  if (!current || running.value) return;
  try {
    const file = await current.readFile(path);
    if (current === handle && !running.value) emit("select", file);
  } catch (error) {
    message.value = messageOf(error);
  }
}

/** 批量处理百分比进度。 */
const progressPercent = computed<number>(() => {
  const info = progress.value;
  if (!info || info.total <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((info.index / info.total) * 100));
});

/**
 * 错误转提示。
 *
 * @param error 异常
 * @returns 文本
 */
function messageOf(error: unknown): string {
  return error instanceof AudioLensError ? error.message : error instanceof Error ? error.message : String(error);
}

/**
 * 使用回退文件列表。
 *
 * @param list 文件
 */
async function useFallback(list: readonly File[]): Promise<void> {
  if (running.value || list.length === 0) {
    return;
  }
  attachPlayer(list);
  handle = createFallbackWorkspace(list);
  rootName.value = handle.rootName;
  files.value = await handle.listFiles();
  results.value = [];
  summary.value = null;
  message.value = null;
}

/**
 * 打开工作区目录。
 */
async function chooseWorkspace(): Promise<void> {
  try {
    if (running.value) return;
    const opened = await openWorkspaceDirectory();
    releasePlayer();
    handle = opened;
    rootName.value = opened.rootName;
    files.value = await opened.listFiles();
    results.value = [];
    summary.value = null;
    message.value = null;
  } catch (error) {
    message.value = messageOf(error);
  }
}

/**
 * 文件选择。
 *
 * @param event 事件
 */
async function onFilesSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  await useFallback(filesFromInput(input));
}

/**
 * 目录选择。
 *
 * @param event 事件
 */
async function onDirectorySelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  await useFallback(filesFromInput(input));
}

/**
 * 拖拽。
 *
 * @param event 事件
 */
async function onDrop(event: DragEvent): Promise<void> {
  await useFallback(filesFromDrop(event));
}

/**
 * 打开文件选择器。
 */
function openFilePicker(): void {
  fileInput.value?.click();
}

/**
 * 打开目录选择器。
 */
function openDirectoryPicker(): void {
  directoryInput.value?.click();
}

/**
 * 创建输出目录。
 */
async function createOutput(): Promise<void> {
  if (!handle) {
    message.value = t("workspace.empty");
    return;
  }
  try {
    await handle.createOutputDirectory(outputDir.value);
    message.value = t("workspace.outputCreated");
  } catch (error) {
    message.value = messageOf(error);
  }
}

/**
 * 开始批量处理。
 */
async function startBatch(): Promise<void> {
  if (!handle || running.value || audioFiles.value.length === 0) {
    return;
  }
  running.value = true;
  message.value = null;
  results.value = [];
  summary.value = null;
  controller = new AbortController();
  try {
    const outcome = await runWorkspaceBatch({
      handle,
      files: files.value,
      outputDir: outputDir.value,
      ...(presetId.value ? { presetId: presetId.value, presetIntensity: intensity.value } : {}),
      signal: controller.signal,
      measure: (samples, sampleRate) => measureAudio(samples, sampleRate),
      process: (samples, sampleRate, params, signal) =>
        processAudio(samples, sampleRate, params, {
          chain: "product",
          ...(signal ? { signal } : {}),
        }),
      onProgress: (info) => {
        progress.value = info;
      },
      onFileResult: (result) => {
        results.value = [...results.value, result];
      },
      onFallbackDownload: (fileName, blob) => {
        triggerDownload(blob, fileName);
      },
    });
    summary.value = outcome;
  } catch (error) {
    message.value = messageOf(error);
  } finally {
    running.value = false;
    progress.value = null;
    controller = null;
  }
}

/**
 * 取消批量处理。
 */
function cancelBatch(): void {
  controller?.abort();
}

/**
 * 格式化字节。
 *
 * @param value 字节
 * @returns 文本
 */
function formatBytes(value: number): string {
  return value.toLocaleString("zh-CN");
}

onBeforeUnmount(() => {
  controller?.abort();
  releasePlayer();
});
</script>

<template>
  <section
    class="view view--workspace workspace-view"
    aria-labelledby="workspace-title"
    data-testid="workspace-root"
    @dragover.prevent
    @drop.prevent="onDrop"
  >
    <header class="view__header">
      <p id="workspace-title" class="visually-hidden">{{ t("workspace.title") }}</p>
      <p class="workspace-view__root">{{ t("workspace.rootDir").replace("{name}", rootName) }}</p>
    </header>

    <Panel class="view__panel" :title="t('workspace.files')">
      <div class="workspace-view__actions">
        <AppButton variant="primary" icon="folder" :disabled="running" @click="chooseWorkspace">
          {{ t("workspace.chooseWorkspace") }}
        </AppButton>
        <AppButton variant="secondary" icon="file" :disabled="running" @click="openFilePicker">
          {{ t("workspace.chooseFiles") }}
        </AppButton>
        <AppButton variant="secondary" icon="folder" :disabled="running" @click="openDirectoryPicker">
          {{ t("workspace.chooseDirectory") }}
        </AppButton>
      </div>
      <input
        ref="fileInput"
        class="workspace-view__hidden"
        type="file"
        multiple
        accept=".wav,.mp3,.m4a,.aac,.flac,.ogg,.mp4,.mov,.mkv,.webm"
        data-testid="workspace-file-input"
        @change="onFilesSelected"
      />
      <input
        ref="directoryInput"
        class="workspace-view__hidden"
        type="file"
        webkitdirectory
        multiple
        data-testid="workspace-directory-input"
        @change="onDirectorySelected"
      />
      <div class="workspace-view__drop" data-testid="workspace-drop" @dragover.prevent>
        {{ t("workspace.dropHint") }}
      </div>
      <WorkspaceAudioPlayer v-if="playerUrl" :src="playerUrl" :file-name="playerName" @close="releasePlayer" />
      <p class="workspace-view__stats" data-testid="workspace-stats">
        {{
          t("workspace.stats")
            .replace("{count}", String(stats.fileCount))
            .replace("{bytes}", formatBytes(stats.totalBytes))
            .replace("{supported}", String(stats.supportedCount))
        }}
      </p>
      <EmptyState v-if="files.length === 0" icon="folder" :title="t('workspace.empty')" />
      <ul v-else class="workspace-view__files" data-testid="workspace-files">
        <li v-for="file in files" :key="file.path">
          <span>{{ file.path }}</span>
          <AppButton v-if="file.kind === 'video'" size="sm" :disabled="running" @click="openVideo(file.path)">
            {{ t("video.open") }}
          </AppButton>
          <span v-else>{{ t(`video.kind.${file.kind}`) }}</span>
          <span>{{ formatBytes(file.size) }}</span>
        </li>
      </ul>
    </Panel>

    <Panel class="view__panel queue-panel" :title="t('workspace.queueTitle')">
      <div class="workspace-view__output">
        <label for="workspace-output">{{ t("workspace.outputLabel") }}</label>
        <input id="workspace-output" v-model="outputDir" type="text" />
        <AppButton variant="secondary" size="sm" icon="folder" :disabled="running" @click="createOutput">
          {{ t("workspace.createOutput") }}
        </AppButton>
      </div>
      <div class="workspace-view__output">
        <label for="workspace-preset">{{ t("workspace.paramsLabel") }}</label>
        <select id="workspace-preset" v-model="presetId" data-testid="workspace-preset">
          <option value="">{{ t("workspace.paramsAuto") }}</option>
          <option v-for="preset in BUILT_IN_PRESETS" :key="preset.id" :value="preset.id">{{ preset.name }}</option>
        </select>
        <select v-model="intensity" :aria-label="t('preset.intensity')" :disabled="presetId === ''">
          <option value="light">{{ t("preset.intensity.light") }}</option>
          <option value="standard">{{ t("preset.intensity.standard") }}</option>
          <option value="strong">{{ t("preset.intensity.strong") }}</option>
        </select>
      </div>
      <div class="workspace-view__actions">
        <AppButton
          variant="primary"
          icon="play"
          :disabled="running || audioFiles.length === 0 || !handle"
          data-testid="workspace-start"
          @click="startBatch"
        >
          {{ t("workspace.startBatch") }}
        </AppButton>
        <AppButton v-if="running" variant="secondary" @click="cancelBatch">
          {{ t("workspace.cancelBatch") }}
        </AppButton>
      </div>
      <div v-if="progress" class="workspace-view__progress" role="status" data-testid="workspace-progress">
        <p>
          {{ t("workspace.batchProgress") }}
          {{ progress.index + 1 }}/{{ progress.total }} · {{ progress.path }} · {{ progress.stage }}
        </p>
        <InlineProgress :value="progressPercent" :label="t('workspace.batchProgress')" />
      </div>
      <p v-if="summary" class="workspace-view__message" role="status" data-testid="workspace-summary">
        {{
          t("workspace.batchSummary")
            .replace("{done}", t("workspace.batchDone"))
            .replace("{processed}", String(summary.processed))
            .replace("{total}", String(summary.total))
            .replace("{failed}", String(summary.failed))
            .replace("{skipped}", String(summary.skipped))
            .replace("{cancelled}", summary.cancelled ? t("workspace.batchCancelled") : "")
        }}
      </p>
      <p v-if="message" class="workspace-view__message" role="status">{{ message }}</p>
    </Panel>

    <Panel v-if="results.length > 0" class="view__panel" :title="t('workspace.resultsTitle')">
      <ul class="workspace-view__results" data-testid="workspace-results">
        <li v-for="result in results" :key="result.path">
          <span>{{ result.path }}</span>
          <span>{{ t(`workspace.status.${result.status}`) }}</span>
          <span v-if="result.outputPath">{{ result.outputPath }}</span>
          <span v-if="result.paramsNote" class="workspace-view__params">{{ result.paramsNote }}</span>
          <span v-if="result.errorMessage" class="workspace-view__error">{{ result.errorMessage }}</span>
        </li>
      </ul>
    </Panel>

    <Panel class="view__panel" :title="t('workspace.videoTitle')">
      <div class="workspace-view__video">
        <p class="workspace-view__note">{{ t("workspace.videoHint") }}</p>
      </div>
    </Panel>
  </section>
</template>
