<script setup lang="ts">
import { useModuleFocus } from "./ui/params/module-focus";
import { provideDiagnosticBand } from "./ui/display/diagnostic-band";
import { useConsoleGrid } from "./app/useConsoleGrid";
import { studioHandoff } from "./app/live/studioHandoff";
import { nextTick, computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, provide } from "vue";
import { BUILT_IN_PRESETS } from "./core/params/builtin-presets";
import type { ParamModule } from "./core/params/types";
import type { AgentChatHandle, AgentPatchRow } from "./app/agent-zone-types";
import { useAppShell } from "./app/useAppShell";
import { useDisplayCooldown } from "./app/useDisplayCooldown";
import { useGuideLayer } from "./app/useGuideLayer";
import { useTheme } from "./app/useTheme";
import { useUiPrefs } from "./app/useUiPrefs";
import { useWorkbenchLayout } from "./app/useWorkbenchLayout";
import { useWorkbenchSession } from "./app/useWorkbenchSession";
import { t } from "./ui/i18n/zh-CN";
import ErrorBanner from "./ui/components/ErrorBanner.vue";
import AgentPatchBar from "./ui/components/AgentPatchBar.vue";
import SessionDialog from "./ui/components/SessionDialog.vue";
import VideoDialog from "./ui/components/VideoDialog.vue";
import VideoReviewHeader from "./ui/components/VideoReviewHeader.vue";
import { videoKey } from "./app/video-session";
import GlossaryList from "./ui/guide/GlossaryList.vue";
import SidebarRail from "./ui/layout/SidebarRail.vue";
import StepHint from "./ui/guide/StepHint.vue";
import ContextBar from "./ui/layout/ContextBar.vue";
import AgentZoneColumn from "./ui/layout/AgentZoneColumn.vue";
import { steps } from "./ui/layout/steps";
import MobileNav from "./ui/layout/MobileNav.vue";
import ShortcutsDialog from "./ui/layout/ShortcutsDialog.vue";
import TransportDock from "./ui/layout/TransportDock.vue";
import ViewHost from "./ui/layout/ViewHost.vue";
import WorkbenchHeader from "./ui/layout/WorkbenchHeader.vue";
const GuideTour = defineAsyncComponent(() => import("./ui/guide/GuideTour.vue"));
const ModuleExplainer = defineAsyncComponent(() => import("./ui/guide/ModuleExplainer.vue"));
const AudioWorkbench = defineAsyncComponent(() => import("./ui/components/AudioWorkbench.vue"));
const SettingsDialog = defineAsyncComponent(() => import("./ui/components/SettingsDialog.vue"));
const workbench = useWorkbenchSession();
const handoff = studioHandoff(workbench);
defineExpose({
  ...handoff,
  pause() {
    agentChatRef.value?.stopAudition();
    handoff.pause();
  },
});
const {
  pipeline,
  state,
  view,
  uiError,
  paramEditError,
  selection,
  workerAvailable,
  decoding,
  analyzing,
  processing,
  originalChannels,
  processedChannels,
  audioTotalSamples,
  originalPeaks,
  processedPeaks,
  audioUrls,
  displayError,
  paramHistory,
  builtInPreset,
  presetIntensity,
  activePresetId,
  presetResult,
  presets,
  handleFile,
  handleSample,
  handleDropError,
  dismissError,
  enterParams,
  updateParam,
  resetParam,
  resetGroup,
  applyParams,
  cancelProcessing,
  rediagnose,
  exportWav,
  exportParams,
  confirmation,
  requestReset,
  applyBuiltInPreset,
  undoBuiltInPreset,
  refreshPresets,
  savePreset,
  exportPreset,
  loadPreset,
  removePreset,
  importPreset,
  applyAgentParams,
  restoreAgentParams,
  getAgentResultFingerprint,
  updateSelection,
  previewAgentPatch,
  studioPreview,
  studioCommit,
  getCommitExpectation,
  getSourceVersion,
  getPurpose,
  getDeviceKey,
  canExportResult,
} = workbench;
provide(videoKey, pipeline.video);
const desk = useWorkbenchLayout();
const { layout, resolved, viewportWidth, commitLayout, onResize } = desk;
provideDiagnosticBand(() => (view.value === "diagnosis" ? state.value.diagnosis : null));
provide("audioLensIdentity", pipeline.identity);
provide("guideContext", {
  view,
  expandAgent,
  ready: computed(() => !!state.value.diagnosis),
  result: computed(() => !!state.value.verifyReport),
});
const { theme, applyTheme, toggleTheme } = useTheme();
const uiPrefs = useUiPrefs();
const { mode: uiMode, setMode: setUiMode, resetHints } = uiPrefs;
const headerRef = ref<{ clickImport(): void } | null>(null);
const selectedModule = ref<ParamModule | null>(null);
const agentPendingCount = ref(0);
const agentMobileOpen = ref(false);
const agentChatRef = ref<(AgentChatHandle & { stopAudition(): void }) | null>(null);
const audioWorkbenchRef = ref<{ selectTrack(track: "A" | "B"): void } | null>(null);
function expandAgent(): void {
  grid.fullDesk.value = true;
  if (resolved.value.wide) desk.expandRight();
  else agentMobileOpen.value = true;
}
const {
  tourOpen,
  explainerModule,
  explainerOpen,
  glossaryOpen,
  dismissedHints,
  startTour,
  finishTour,
  skipTour,
  openExplainer,
  closeExplainer,
  openGuide,
  openGlossary,
  closeGlossary,
  dismissHint,
  dismissExplainer,
  askAgent,
} = useGuideLayer({
  prefs: uiPrefs,
  audioReady: computed(() => Boolean(state.value.diagnosis)),
  busy: processing,
  selectedModule,
  expandAgent,
  fillAgentInput: (text) => agentChatRef.value?.fillInput(text),
});
const settingsStart = ref("");
const { settingsOpen, shortcutsOpen, shortcutRows, onGlobalKeyDown } = useAppShell({
  undo: paramHistory.undo,
  redo: paramHistory.redo,
  apply: () => void applyParams(false),
  exportWav,
  cancelProcessing,
  openImport: () => headerRef.value?.clickImport(),
  isParameterView: () => view.value === "parameter" && canApply.value,
  hasResult: () => pipeline.identity.canExport.value,
  isProcessing: () => processing.value,
  reportMissingResult: () => {
    uiError.value = { code: "EXPORT_FAILED", message: t("verify.empty") };
  },
  selectTrack: (track) => audioWorkbenchRef.value?.selectTrack(track),
  toggleAgent,
});
const canApply = computed<boolean>(
  () =>
    ["ready", "done"].includes(state.value.stage) &&
    !pipeline.identity.editing.value &&
    !processing.value &&
    paramEditError.value === null &&
    pipeline.paramValidationMessage.value === null,
);
const showAudioArea = computed<boolean>(() => Boolean(state.value.audioInfo) && view.value !== "workspace");
const finish = computed(
  () =>
    view.value === "verify" && uiMode.value === "simple" && !!pipeline.video.source.value && !!state.value.verifyReport,
);
const grid = useConsoleGrid(resolved, layout, viewportWidth, view, showAudioArea, agentMobileOpen, uiMode, finish);
const mobileFinish = computed(() => !resolved.value.wide && finish.value);
const { style, body, left, closeDrawer, expanded, studio, landing, stageTop, diagnosisHost } = grid;
function showPending() {
  expandAgent();
  void nextTick(() => agentChatRef.value?.scrollToPending());
}
const agentPatchChanges = computed<readonly AgentPatchRow[]>(() => agentChatRef.value?.pendingChanges ?? []);
const { suspended: displaySuspended } = useDisplayCooldown(processing);
function toggleLeft(): void {
  const expand = resolved.value.leftCollapsed || grid.foldReview.value;
  if (expand && finish.value) grid.showRail.value = true;
  if (expand) desk.expandLeft();
  else desk.collapseLeft();
}
function toggleAgent(): void {
  if (grid.hideAssistant.value) return expandAgent();
  if (landing.value) {
    studio.value = true;
    return expandAgent();
  }
  if (!resolved.value.wide) {
    agentMobileOpen.value = !agentMobileOpen.value;
    return;
  }
  if (resolved.value.rightCollapsed) desk.expandRight();
  else desk.collapseRight();
}
const onSelectModule = useModuleFocus(view, selectedModule);
onMounted(() => {
  applyTheme(theme.value);
  refreshPresets();
  onResize();
  window.addEventListener("resize", onResize);
  window.addEventListener("keydown", onGlobalKeyDown);
});
onBeforeUnmount(() => {
  confirmation.settle(false);
  pipeline.reset();
  window.removeEventListener("resize", onResize);
  window.removeEventListener("keydown", onGlobalKeyDown);
});
</script>
<template>
  <a class="skip-link" href="#main-content">{{ t("app.skipToContent") }}</a>
  <div
    class="console"
    :data-view="view"
    :style="style"
    :class="{
      'console--landing': landing,
      'console--diagnosing': stageTop,
      'console--focused': grid.focused.value,
      'console--review': grid.reviewFocus.value,
      'console--video': !!pipeline.video.source.value,
      'console--finish': !!finish,
      'console--listen': finish && !grid.toolsOpen.value,
      'console--player-visible': grid.playerVisible.value,
      'console--hide-assistant': grid.hideAssistant.value,
      'console--audio': showAudioArea,
      'console--solo': !resolved.wide,
      'console--wide-task': style['--notes-row'] === '1',
    }"
  >
    <WorkbenchHeader
      ref="headerRef"
      :landing="landing"
      :mobile-finish="mobileFinish"
      :file-name="state.fileName"
      :stage="state.stage"
      :theme="theme"
      :can-undo="paramHistory.canUndo.value"
      :can-redo="paramHistory.canRedo.value"
      :undo-title="paramHistory.lastSummary.value"
      :has-result="pipeline.identity.canExport.value"
      :wide="resolved.wide"
      :left-collapsed="grid.foldReview.value || resolved.leftCollapsed"
      :right-collapsed="grid.hideAssistant.value || resolved.rightCollapsed"
      :can-apply="canApply"
      :processing="processing"
      :agent-pending-count="agentPendingCount"
      @studio="grid.switchScreen()"
      @workspace="view = 'workspace'"
      @undo="paramHistory.undo()"
      @redo="paramHistory.redo()"
      @toggle-shortcuts="shortcutsOpen = !shortcutsOpen"
      @import-file="(file) => void handleFile(file)"
      @export-wav="exportWav"
      @export-params="exportParams"
      @toggle-theme="toggleTheme"
      @restore-layout="desk.restoreLayout"
      @open-settings="
        settingsStart = '';
        settingsOpen = true;
      "
      @collapse-left="toggleLeft"
      @toggle-agent="toggleAgent"
      @apply="applyParams(false)"
      @preview="applyParams(true)"
      @cancel="cancelProcessing"
      @open-presets="view = 'parameter'"
      @start-tour="startTour"
      @show-hints="resetHints"
      @open-guide="openGuide"
      @open-glossary="openGlossary"
    />
    <div v-show="stageTop" ref="diagnosisHost" class="diagnosis-stage"></div>
    <div ref="body" class="console__body" :class="{ 'console__body--stacked': !resolved.wide }">
      <div v-if="agentMobileOpen || left" class="drawer-shade" @click="closeDrawer"></div>
      <SidebarRail
        v-if="!landing"
        :mobile-open="left"
        :width="resolved.leftWidth"
        :collapsed="grid.foldReview.value || resolved.leftCollapsed"
        :wide="resolved.wide"
        :file-name="state.fileName"
        :stage="state.stage"
        :audio-info="state.audioInfo"
        :view="view"
        :presets="presets"
        :theme="theme"
        :disabled="decoding"
        :params="state.params"
        :chain="pipeline.chain"
        :selected-module="selectedModule"
        @close="closeDrawer"
        @select="(file) => void handleFile(file)"
        @sample="(name) => handleSample(name)"
        @error="handleDropError"
        @navigate="(next) => (view = next)"
        @preset-load="(name) => loadPreset(name)"
        @preset-remove="(name) => removePreset(name)"
        @theme-toggle="toggleTheme"
        @reset="requestReset"
        @select-module="onSelectModule"
        @start-tour="startTour"
        @expand="toggleLeft"
        @width="desk.setLeftWidth"
        @commit="commitLayout"
        @width-reset="desk.resetLeftWidth"
      />
      <main id="main-content" class="console__center">
        <p v-if="!workerAvailable" class="console__notice" data-testid="worker-fallback">
          {{ t("app.workerFallback") }}
        </p>
        <ErrorBanner :error="displayError" @dismiss="dismissError" />
        <VideoReviewHeader v-if="finish" v-model:tools="grid.toolsOpen.value" :rate="state.audioInfo?.sampleRate" />
        <div v-else-if="!landing && !(stageTop && state.diagnosis && state.measurement)" class="task-heading">
          <ContextBar :view="view" :mode="uiMode" />
          <StepHint :view="view" :mode="uiMode" :dismissed="dismissedHints" @dismiss="dismissHint" />
        </div>
        <AudioWorkbench
          v-if="showAudioArea"
          ref="audioWorkbenchRef"
          :original-channels="originalChannels"
          :processed-channels="processedChannels"
          :sample-rate="state.audioInfo?.sampleRate ?? 48000"
          :measurement="state.measurement"
          :processed-measurement="state.processResult?.metricsAfter ?? null"
          :match-gain-db="state.verifyReport?.loudnessMatchGainDb ?? 0"
          :display-height="grid.displayHeight.value"
          :suspended="displaySuspended"
          :total-samples="audioTotalSamples"
          :original-peaks="originalPeaks"
          :processed-peaks="processedPeaks"
          :audio-urls="audioUrls"
          @expand="expanded = !expanded"
          @selection-change="updateSelection"
          @display-height="desk.setDisplayHeight"
          @display-height-commit="commitLayout"
        />
        <AgentPatchBar
          :open="agentPatchChanges.length > 0"
          :changes="agentPatchChanges"
          @view="showPending"
          @apply="agentChatRef?.applyPending()"
          @reject="agentChatRef?.rejectPending()"
        />
        <ViewHost
          :landing="landing"
          :export-disabled="!pipeline.identity.canExport.value"
          :view="view"
          :file-name="state.fileName"
          :audio-info="state.audioInfo"
          :measurement="state.measurement"
          :diagnosis="state.diagnosis"
          :analyzing="analyzing"
          :decoding="decoding"
          :progress="state.progress"
          :params="state.params"
          :processing="processing"
          :invalid-message="paramEditError ?? pipeline.paramValidationMessage.value"
          :presets="presets"
          :chain="pipeline.chain"
          :built-in-presets="BUILT_IN_PRESETS"
          :preset-intensity="presetIntensity"
          :active-preset-id="activePresetId"
          :preset-result="presetResult"
          :preset-undo-available="builtInPreset.undoAvailable.value"
          :mode="uiMode"
          :selected-module="selectedModule"
          :process-result="state.processResult"
          :verify-report="state.verifyReport"
          :original-channels="pipeline.getOriginalChannels()"
          :processed-channels="pipeline.getProcessedChannels()"
          @select="(file) => void handleFile(file)"
          @sample="(name) => handleSample(name)"
          @error="handleDropError"
          @enter-params="enterParams"
          @update="(key, value) => updateParam(key, value)"
          @reset-group="resetGroup"
          @reset-param="(key) => resetParam(key)"
          @apply="applyParams(false)"
          @preview="applyParams(true)"
          @cancel="cancelProcessing"
          @preset-save="(name, note) => savePreset(name, note)"
          @preset-export="(name, note) => exportPreset(name, note)"
          @preset-load="(name) => loadPreset(name)"
          @preset-remove="(name) => removePreset(name)"
          @preset-import="(file) => importPreset(file)"
          @apply-preset="applyBuiltInPreset"
          @undo-preset="undoBuiltInPreset"
          @update:mode="setUiMode"
          @select-module="(module) => (selectedModule = module)"
          @export-wav="exportWav"
          @export-params="exportParams"
          @rediagnose="rediagnose"
          @back-to-params="enterParams"
          @explain-module="openExplainer"
          @ask-agent="askAgent"
        />
      </main>
      <AgentZoneColumn
        ref="agentChatRef"
        :loading="decoding || analyzing"
        :width="resolved.rightWidth"
        :collapsed="grid.hideAssistant.value || resolved.rightCollapsed"
        :wide="resolved.wide"
        :mobile-open="agentMobileOpen"
        :diagnosis="state.diagnosis"
        :measurement="state.measurement"
        :params="state.params"
        :file-name="state.fileName"
        :selection="selection"
        :chain="pipeline.chain"
        :preview="previewAgentPatch"
        :apply-params="applyAgentParams"
        :restore-params="restoreAgentParams"
        :get-result-fingerprint="getAgentResultFingerprint"
        :export-audio="pipeline.exportWav"
        :agent-input-height="layout.agentInputHeight"
        :preview-service="studioPreview"
        :commit-port="studioCommit"
        :get-commit-expectation="getCommitExpectation"
        :get-source-version="getSourceVersion"
        :get-purpose="getPurpose"
        :get-device-key="getDeviceKey"
        :can-export-result="canExportResult"
        @open-settings="
          settingsStart = $event || '';
          settingsOpen = true;
        "
        @import-audio="headerRef?.clickImport()"
        @sample="handleSample('melodic')"
        @width="desk.setRightWidth"
        @commit="commitLayout"
        @reset="desk.resetRightWidth"
        @expand="desk.expandRight"
        @collapse="resolved.wide ? desk.collapseRight() : closeDrawer()"
        @agent-input-height="desk.setAgentInputHeight"
        @agent-input-height-commit="commitLayout"
        @pending-change="(count) => (agentPendingCount = count)"
        @interact="grid.fullDesk.value = true"
      />
    </div>
    <TransportDock
      v-if="showAudioArea"
      :height="layout.playerHeight"
      @height="desk.setPlayerHeight"
      @commit="commitLayout"
    />
    <MobileNav
      v-if="!resolved.wide && !landing"
      :items="steps()"
      :mobile-finish="mobileFinish"
      :active="view"
      @navigate="(next) => (view = next)"
      @library="left = true"
      @agent="toggleAgent"
    />
    <SessionDialog :request="confirmation.pending.value" @answer="confirmation.settle" />
    <VideoDialog :video="pipeline.video" />
    <SettingsDialog
      v-if="settingsOpen"
      open
      :start="settingsStart"
      :theme="theme"
      @close="settingsOpen = false"
      @toggle-theme="toggleTheme"
    />
    <ShortcutsDialog :open="shortcutsOpen" :rows="shortcutRows" @close="shortcutsOpen = false" />
    <GuideTour v-if="tourOpen" open @finish="finishTour" @skip="skipTour" />
    <GlossaryList :open="glossaryOpen" @close="closeGlossary" />
    <ModuleExplainer
      v-if="explainerModule"
      :open="explainerOpen"
      :module="explainerModule"
      @close="closeExplainer"
      @dismiss-auto="dismissExplainer"
    />
  </div>
</template>
