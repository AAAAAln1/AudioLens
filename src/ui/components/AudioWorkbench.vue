<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref } from "vue";
import type { MeasurementResult } from "../../core/measure/types";
import type { PeakPyramid } from "../../core/visual/peaks";
import { LAYOUT_LIMITS } from "../../app/layout";
import { useMeterSnapshot } from "../../app/useMeterSnapshot";
import { monitorKey } from "../../app/monitor";
import { videoKey } from "../../app/video-session";
import { useVisualization } from "../../app/useVisualization";
import type { ColorMap, FrequencyScale, VisualizationState, VisualizationViewMode } from "../../core/visual/types";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";
import IconButton from "../primitives/IconButton.vue";
import SegmentedControl from "../primitives/SegmentedControl.vue";
import ToggleSwitch from "../primitives/ToggleSwitch.vue";
import DetailTray from "../primitives/DetailTray.vue";
import ToolStrip from "../primitives/ToolStrip.vue";
import PanelSeparator from "./PanelSeparator.vue";
import WaveformCanvas from "./WaveformCanvas.vue";
import SpectrogramCanvas from "./SpectrogramCanvas.vue";
import SpectrumAnalyzer from "./SpectrumAnalyzer.vue";
import LevelMeter from "./LevelMeter.vue";
import TransportBar from "./TransportBar.vue";

const props = withDefaults(
  defineProps<{
    originalChannels: readonly Float32Array[];
    processedChannels?: readonly Float32Array[];
    sampleRate: number;
    measurement?: MeasurementResult | null;
    processedMeasurement?: MeasurementResult | null;
    matchGainDb?: number;
    displayHeight?: number;
    totalSamples?: number;
    originalPeaks?: PeakPyramid | null;
    processedPeaks?: PeakPyramid | null;
    audioUrls?: { readonly original: string; readonly processed: string | null; readonly totalSamples: number } | null;
    suspended?: boolean;
  }>(),
  {
    processedChannels: () => [],
    measurement: null,
    processedMeasurement: null,
    matchGainDb: 0,
    displayHeight: LAYOUT_LIMITS.display.default,
    totalSamples: 0,
    originalPeaks: null,
    processedPeaks: null,
    audioUrls: null,
    suspended: false,
  },
);

const emit = defineEmits<{
  expand: [];
  "selection-change": [start: number, end: number];
  "display-height": [height: number];
  "display-height-commit": [];
}>();

const {
  state,
  transport,
  totalSamples,
  hasProcessed,
  originalPeaks,
  processedPeaks,
  spectrogramOriginal,
  spectrogramProcessed,
  analyzerOriginal,
  analyzerProcessed,
  visualError,
  follow,
  container,
  visibleRange,
  showWaveform,
  showSpectrogram,
  showSpectrum,
  showBothSpectrograms,
  patchState,
  setViewMode,
  setSelection,
  seek,
  zoom,
  fit,
  scrollBy,
  updateSpectrogramSettings,
  play,
  toggleLoop,
  switchTrack,
  controller,
} = useVisualization({
  getOriginalChannels: () => props.originalChannels,
  getProcessedChannels: () => props.processedChannels,
  getSampleRate: () => props.sampleRate,
  getMatchGainDb: () => props.matchGainDb,
  onSelectionChange: (start, end) => emit("selection-change", start, end),
  getTotalSamples: () => (props.totalSamples > 0 ? props.totalSamples : (props.originalChannels[0]?.length ?? 0)),
  getOriginalPeaks: () => props.originalPeaks,
  getProcessedPeaks: () => props.processedPeaks,
  getAudioUrls: () => props.audioUrls,
  isSuspended: () => props.suspended,
});
if (inject(videoKey, null)?.source.value) setViewMode("waveform");
const activeMeasurement = computed<MeasurementResult | null>(() =>
  transport.value.track === "B" ? props.processedMeasurement : props.measurement,
);
const useProcessedPlot = computed(
  () =>
    !!spectrogramProcessed.value &&
    (state.value.overlayMode === "processed" || (showBothSpectrograms.value && transport.value.track === "B")),
);
const renderSpectrogram = computed(
  () => showSpectrogram.value && !props.suspended && props.originalChannels.length > 0,
);
const renderSpectrum = computed<boolean>(() => showSpectrum.value && !props.suspended);

const teleportReady = ref(false);

const overprint = ref(false);
function toggleOverprint(): void {
  overprint.value = !overprint.value;
  onOverlayChange("both");
}
const waveTitle = computed(() => {
  if (!hasProcessed.value || state.value.overlayMode === "original") return t("transport.trackA");
  if (state.value.overlayMode === "processed") return t("transport.trackB");
  if (state.value.overlayMode === "diff") return t("ink.side");
  return t(overprint.value ? "ink.overlay" : "ink.pair");
});
const showMeterPanel = ref(false);

onMounted(() => {
  teleportReady.value = typeof document !== "undefined" && document.querySelector("#console-transport") !== null;
});

const shared = inject(monitorKey, null);
if (shared)
  shared.value = { controller, state, transport, totalSamples, play, switchTrack, seek, visualError, originalPeaks };
onBeforeUnmount(() => {
  if (shared?.value?.controller === controller) shared.value = null;
});
defineExpose({
  togglePlayback: () => (transport.value.playing ? controller.pause() : void play()),
  selectTrack: switchTrack,
});

const meter = useMeterSnapshot({
  getSource: () => (transport.value.track === "B" ? props.processedChannels : props.originalChannels),
  getChannels: () =>
    transport.value.track === "B" && props.processedChannels.length > 0
      ? props.processedChannels
      : props.originalChannels,
  getSampleRate: () => props.sampleRate,
  getPlayheadSample: () => state.value.playheadSample,
});

const bridge = computed(() => {
  const snapshot = meter.snapshot.value;
  if (!snapshot) {
    return null;
  }
  const left = snapshot.peakDb[0] ?? -120;
  const right = snapshot.peakDb[1] ?? left;
  return {
    l: left,
    r: right,
    peakL: meter.peakHold.value[0] ?? left,
    peakR: meter.peakHold.value[1] ?? right,
    clip: snapshot.clipping || meter.clipping.value,
  };
});

const loudness = computed(() => {
  const measurement = activeMeasurement.value;
  if (!measurement) {
    return null;
  }
  return { lufsI: measurement.lufs, truePeak: measurement.truePeakDbtp };
});

const viewModeOptions = [
  { value: "composite", label: t("visual.view.composite") },
  { value: "waveform", label: t("visual.view.waveform") },
  { value: "spectrogram", label: t("visual.view.spectrogram") },
  { value: "spectrum", label: t("visual.view.spectrum") },
  { value: "split", label: t("visual.view.split") },
];

const overlayOptions = computed(() => [
  { value: "original", label: t("visual.overlay.original") },
  { value: "processed", label: t("visual.overlay.processed"), disabled: !hasProcessed.value },
  { value: "both", label: t("visual.overlay.both"), disabled: !hasProcessed.value },
  { value: "diff", label: t("visual.overlay.diff"), disabled: !hasProcessed.value },
]);

const channelOptions = [
  { value: "stereo", label: t("visual.channels.stereo") },
  { value: "mono", label: t("visual.channels.mono") },
];

const fftOptions = ["2048", "4096"].map((value) => ({ value, label: value }));
const hopOptions = ["512", "1024"].map((value) => ({ value, label: value }));
const colorMapOptions = [
  { value: "ice", label: t("visual.ice") },
  { value: "magma", label: "Magma" },
  { value: "viridis", label: "Viridis" },
];

const freqScaleOptions = [
  { value: "log", label: t("visual.freqScale.log") },
  { value: "linear", label: t("visual.freqScale.linear") },
];

const visibleText = computed<string>(
  () =>
    `${t("visual.visible")}： ${(visibleRange.value.startSample / props.sampleRate).toFixed(2)}s–${(
      visibleRange.value.endSample / props.sampleRate
    ).toFixed(2)}s`,
);

function resetDisplayHeight(): void {
  emit("display-height", LAYOUT_LIMITS.display.default);
  emit("display-height-commit");
}

function onViewModeChange(value: string): void {
  setViewMode(value as VisualizationViewMode);
}

function onOverlayChange(value: string): void {
  if (value !== "both") overprint.value = false;
  patchState({ overlayMode: value as VisualizationState["overlayMode"] });
}

function onChannelChange(value: string): void {
  patchState({ channelMode: value as VisualizationState["channelMode"] });
}

function onFollowChange(value: boolean): void {
  follow.value = value;
}

function onFftChange(value: string): void {
  updateSpectrogramSettings({ fftSize: value === "4096" ? 4096 : 2048 });
}

function onHopChange(value: string): void {
  updateSpectrogramSettings({ hopSize: value === "1024" ? 1024 : 512 });
}

function onColorMapChange(value: string): void {
  updateSpectrogramSettings({ colorMap: value as ColorMap });
}

function onFreqScaleChange(value: string): void {
  updateSpectrogramSettings({ freqScale: value as FrequencyScale });
}
</script>

<template>
  <section ref="container" class="audio-workbench" :aria-label="t('workbench.audioArea')">
    <ToolStrip class="audio-workbench__toolbar" v-bind="{ ariaLabel: t('visual.viewMode') }">
      <SegmentedControl
        :model-value="state.viewMode"
        :options="viewModeOptions"
        v-bind="{ ariaLabel: t('visual.viewMode') }"
        size="sm"
        @update:model-value="onViewModeChange"
      />
      <AppButton
        v-if="hasProcessed && showWaveform"
        class="print-toggle"
        size="sm"
        variant="ghost"
        :aria-label="t('ink.ink')"
        :title="t(overprint ? 'ink.splitOverlay' : 'ink.toggleOverlay')"
        :aria-pressed="overprint && state.overlayMode === 'both'"
        @click="toggleOverprint"
      >
        <span class="print-toggle__waves" aria-hidden="true"></span>
        <span>{{ t("ink.ink") }}</span>
      </AppButton>
      <div class="audio-zoom">
        <IconButton icon="zoom-out" :label="t('visual.zoomOut')" :size="24" @click="zoom(0.8)" />
        <span class="audio-workbench__zoom">{{ state.zoom.toFixed(1) }}×</span>
        <IconButton icon="zoom-in" :label="t('visual.zoomIn')" :size="24" @click="zoom(1.25)" />
      </div>
      <DetailTray :title="t('ink.view')">
        <SegmentedControl
          id="visual-overlay"
          :model-value="state.overlayMode"
          :options="overlayOptions"
          v-bind="{ ariaLabel: t('visual.overlay') }"
          size="sm"
          @update:model-value="onOverlayChange"
        />
        <SegmentedControl
          id="visual-channels"
          :model-value="state.channelMode"
          :options="channelOptions"
          v-bind="{ ariaLabel: t('visual.channels') }"
          size="sm"
          @update:model-value="onChannelChange"
        />
        <span class="al-toolstrip__sep" aria-hidden="true"></span>

        <AppButton size="sm" variant="ghost" @click="fit">{{ t("visual.fit") }}</AppButton>
        <ToggleSwitch
          :model-value="follow"
          :label="t('visual.follow')"
          size="sm"
          @update:model-value="onFollowChange"
        />
        <span class="audio-workbench__readout">{{ visibleText }}</span>
        <span class="al-toolstrip__sep" aria-hidden="true"></span>
        <SegmentedControl
          id="visual-fft"
          :model-value="String(state.spectrogram.fftSize)"
          :options="fftOptions"
          v-bind="{ ariaLabel: t('visual.fft') }"
          size="sm"
          @update:model-value="onFftChange"
        />
        <SegmentedControl
          id="visual-hop"
          :model-value="String(state.spectrogram.hopSize)"
          :options="hopOptions"
          v-bind="{ ariaLabel: t('visual.hop') }"
          size="sm"
          @update:model-value="onHopChange"
        />
        <SegmentedControl
          id="visual-colormap"
          :model-value="state.spectrogram.colorMap"
          :options="colorMapOptions"
          v-bind="{ ariaLabel: t('visual.colorMap') }"
          size="sm"
          @update:model-value="onColorMapChange"
        />
        <SegmentedControl
          id="visual-freqscale"
          :model-value="state.spectrogram.freqScale"
          :options="freqScaleOptions"
          v-bind="{ ariaLabel: t('visual.freqScale') }"
          size="sm"
          @update:model-value="onFreqScaleChange"
        />
        <span class="al-toolstrip__sep" aria-hidden="true"></span>
        <IconButton
          icon="sliders"
          :label="t('visual.levelMeter')"
          :size="24"
          :aria-pressed="showMeterPanel"
          @click="showMeterPanel = !showMeterPanel"
        />
        <div class="tray-zoom">
          <IconButton icon="zoom-out" :label="t('visual.zoomOut')" :size="24" @click="zoom(0.8)" />
          <span class="audio-workbench__zoom">{{ state.zoom.toFixed(1) }}×</span>
          <IconButton icon="zoom-in" :label="t('visual.zoomIn')" :size="24" @click="zoom(1.25)" />
        </div>
        <AppButton size="sm" class="signal-expand" @click="emit('expand')">{{ t("ink.expand") }}</AppButton>
        <div v-if="showMeterPanel" class="audio-workbench__meter">
          <LevelMeter
            v-if="props.originalChannels.length"
            :title="t('visual.levelMeter')"
            :channels="props.originalChannels"
            :processed-channels="props.processedChannels"
            :measurement="props.measurement"
            :processed-measurement="props.processedMeasurement"
            :sample-rate="props.sampleRate"
            :playhead-sample="state.playheadSample"
          />
          <p v-else>{{ t("ink.noFrames") }}</p>
        </div>
      </DetailTray>
    </ToolStrip>

    <p v-if="visualError" class="audio-workbench__error" role="alert" data-testid="visual-error">
      {{ t("visual.error") }}：{{ visualError }}
    </p>

    <div
      class="audio-workbench__plot"
      :class="{ 'audio-workbench__plot--composite': state.viewMode === 'composite' }"
      :style="{ height: `${props.displayHeight}px` }"
    >
      <WaveformCanvas
        v-if="showWaveform"
        :overprint="overprint"
        :title="waveTitle"
        :original="props.originalChannels"
        :processed="props.processedChannels"
        :sample-rate="props.sampleRate"
        :original-peaks="originalPeaks"
        :processed-peaks="processedPeaks"
        :total-samples="totalSamples"
        :state="state"
        @seek="seek"
        @select="setSelection"
        @zoom="(factor, ratio) => zoom(factor, ratio)"
        @scroll="scrollBy"
      />

      <p v-if="props.audioUrls && (showSpectrogram || showSpectrum)" class="audio-workbench__empty">
        {{ t("ink.noFrames") }}
      </p>
      <template v-if="renderSpectrogram">
        <SpectrogramCanvas
          v-if="!showBothSpectrograms || !spectrogramProcessed || state.viewMode === 'composite'"
          :title="useProcessedPlot ? t('visual.spectrogramProcessed') : t('visual.spectrogramOriginal')"
          :data="useProcessedPlot ? spectrogramProcessed : spectrogramOriginal"
          :processed="useProcessedPlot"
          :sample-rate="props.sampleRate"
          :total-samples="totalSamples"
          :state="state"
          @seek="seek"
          @select="setSelection"
          @zoom="(factor, ratio) => zoom(factor, ratio)"
          @scroll="scrollBy"
        />
        <template v-else>
          <SpectrogramCanvas
            :title="t('visual.spectrogramOriginal')"
            :data="spectrogramOriginal"
            :sample-rate="props.sampleRate"
            :total-samples="totalSamples"
            :state="state"
            @seek="seek"
            @select="setSelection"
            @zoom="(factor, ratio) => zoom(factor, ratio)"
            @scroll="scrollBy"
          />
          <SpectrogramCanvas
            :title="t('visual.spectrogramProcessed')"
            processed
            :data="spectrogramProcessed"
            :sample-rate="props.sampleRate"
            :total-samples="totalSamples"
            :state="state"
            @seek="seek"
            @select="setSelection"
            @zoom="(factor, ratio) => zoom(factor, ratio)"
            @scroll="scrollBy"
          />
        </template>
      </template>

      <SpectrumAnalyzer
        v-if="renderSpectrum"
        :title="t('visual.spectrumAnalyzer')"
        :original="analyzerOriginal"
        :processed="analyzerProcessed"
        :fft-size="state.spectrogram.fftSize === 2048 ? 2048 : 4096"
        :sample-rate="props.sampleRate"
        :freq-scale="state.spectrogram.freqScale"
        :min-db="state.spectrogram.minDb"
        :max-db="state.spectrogram.maxDb"
      />
    </div>

    <PanelSeparator
      orientation="horizontal"
      :value="props.displayHeight"
      :min="LAYOUT_LIMITS.display.min"
      :max="LAYOUT_LIMITS.display.max"
      :default-value="LAYOUT_LIMITS.display.default"
      :label="t('console.resizeDisplay')"
      @update:value="(value) => emit('display-height', value)"
      @commit="emit('display-height-commit')"
      @reset="resetDisplayHeight"
    />

    <Teleport :to="teleportReady ? '#console-transport' : null" :disabled="!teleportReady">
      <TransportBar
        :snapshot="{ ...transport, durationSample: totalSamples, positionSample: state.playheadSample }"
        :sample-rate="props.sampleRate"
        :selection-start-sample="state.selectionStartSample"
        :selection-end-sample="state.selectionEndSample"
        :has-processed="hasProcessed"
        :meter="bridge"
        :loudness="loudness"
        @reset-hold="meter.resetHold"
        @play="play"
        @pause="controller.pause()"
        @stop="controller.stop()"
        @seek="seek"
        @seek-selection-start="seek(state.selectionStartSample)"
        @seek-selection-end="seek(state.selectionEndSample)"
        @toggle-loop="toggleLoop"
        @volume="(value) => controller.setVolume(value)"
        @mute="(value) => controller.setMuted(value)"
        @rate="(value) => controller.setRate(value)"
        @track="switchTrack"
      />
    </Teleport>

    <p v-if="!totalSamples" class="audio-workbench__empty">{{ t("visual.noAudio") }}</p>
  </section>
</template>
