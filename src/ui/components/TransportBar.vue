<script setup lang="ts">
/**
 * 传输控制：播放/暂停/停止、定位、循环、音量/静音、监听速率、A/B 与表桥。
 *
 * 纯展示组件：所有动作通过事件上抛，由显示坞接线到播放器控制器。
 */
import { computed } from "vue";
import type { TrackId } from "../../app/player";
import type { TransportSnapshot } from "../../app/transport";
import { hasSelection } from "../../core/visual/types";
import { t } from "../i18n/zh-CN";
import DetailTray from "../primitives/DetailTray.vue";
import AppButton from "../primitives/AppButton.vue";
import Fader from "../primitives/Fader.vue";
import IconButton from "../primitives/IconButton.vue";
import LoudnessReadout from "../primitives/LoudnessReadout.vue";
import Meter from "../primitives/Meter.vue";
import SegmentedControl from "../primitives/SegmentedControl.vue";
import TimecodeDisplay from "../primitives/TimecodeDisplay.vue";

const props = defineProps<{
  snapshot: TransportSnapshot;
  sampleRate: number;
  selectionStartSample: number;
  selectionEndSample: number;
  hasProcessed: boolean;
  /** 表桥数据；缺省时不渲染表桥。 */
  meter?: {
    readonly l: number;
    readonly r: number;
    readonly peakL: number;
    readonly peakR: number;
    readonly clip: boolean;
  } | null;
  /** 响度读数；缺省时不渲染。 */
  loudness?: { readonly lufsI: number; readonly truePeak: number } | null;
}>();

const emit = defineEmits<{
  play: [];
  "reset-hold": [];
  pause: [];
  stop: [];
  seek: [sample: number];
  "seek-selection-start": [];
  "seek-selection-end": [];
  "toggle-loop": [];
  volume: [value: number];
  mute: [value: boolean];
  rate: [value: number];
  track: [track: TrackId];
}>();

const selection = computed<boolean>(() => hasSelection(props.selectionStartSample, props.selectionEndSample));

const rateOptions = [
  { value: "0.5", label: "0.5×" },
  { value: "0.75", label: "0.75×" },
  { value: "1", label: "1×" },
  { value: "1.5", label: "1.5×" },
  { value: "2", label: "2×" },
];

const trackOptions = computed(() => [
  { value: "A", label: t("transport.trackA") },
  { value: "B", label: t("transport.trackB") },
]);

const volumeText = computed<string>(() => {
  if (props.snapshot.muted || props.snapshot.volume <= 0) {
    return "−∞";
  }
  return `${(20 * Math.log10(props.snapshot.volume)).toFixed(1)} dB`;
});

const loudnessValues = computed(() => ({
  lufsM: props.loudness?.lufsI ?? -120,
  lufsS: props.loudness?.lufsI ?? -120,
  lufsI: props.loudness?.lufsI ?? -120,
  lra: 0,
  truePeak: props.loudness?.truePeak ?? -120,
  correlation: 0,
}));

/**
 * 播放/暂停切换。
 */
function togglePlay(): void {
  if (props.snapshot.playing) {
    emit("pause");
  } else {
    emit("play");
  }
}

/**
 * 切换监听轨道。
 *
 * @param value 轨道标识
 */
function onTrackChange(value: string): void {
  if (value === "A" || value === "B") {
    emit("track", value);
  }
}

/**
 * 切换速率。
 *
 * @param value 速率文本
 */
function onRateChange(value: string): void {
  const parsed = Number(value);
  if (Number.isFinite(parsed)) {
    emit("rate", parsed);
  }
}
</script>

<template>
  <section class="transport" :aria-label="t('transport.aria')">
    <div class="transport__group">
      <IconButton icon="stop" :label="t('transport.stop')" @click="emit('stop')" />
      <IconButton
        :icon="props.snapshot.playing ? 'pause' : 'play'"
        :label="props.snapshot.playing ? t('transport.pause') : t('transport.play')"
        class="transport__play"
        @click="togglePlay"
      />
      <IconButton
        icon="loop"
        :label="props.snapshot.loopEnabled ? t('transport.loopOn') : t('transport.loopOff')"
        :aria-pressed="props.snapshot.loopEnabled"
        @click="emit('toggle-loop')"
      />
    </div>

    <TimecodeDisplay
      class="transport__time"
      :position-sample="props.snapshot.positionSample"
      :duration-sample="props.snapshot.durationSample"
      :sample-rate="props.sampleRate"
      :selection="selection ? { start: props.selectionStartSample, end: props.selectionEndSample } : null"
    />

    <div
      v-if="props.hasProcessed"
      class="transport__group transport__tracks"
      role="group"
      :aria-label="t('transport.ab')"
    >
      <SegmentedControl
        :model-value="props.snapshot.track"
        :options="trackOptions"
        v-bind="{ ariaLabel: t('transport.ab') }"
        size="sm"
        @update:model-value="onTrackChange"
      />
    </div>

    <div v-if="!props.hasProcessed" class="track-preview">
      <span class="track-origin">{{ t("transport.trackA") }}</span>
      <span class="track-preview__later">{{ t("transport.trackB") }}</span>
      <span class="track-preview__hint">{{ t("transport.afterEnhance") }}</span>
    </div>
    <span class="transport__spacer"></span>

    <div class="bridge-group">
      <div v-if="props.meter" class="transport__bridge">
        <Meter
          variant="bridge"
          :value="props.meter.l"
          :peak-hold="props.meter.peakL"
          :clip="props.meter.clip"
          label="L"
        />
        <Meter
          variant="bridge"
          :value="props.meter.r"
          :peak-hold="props.meter.peakR"
          :clip="props.meter.clip"
          label="R"
        />
        <div class="transport__scale" aria-hidden="true">
          <span>−48</span><span>−24</span><span>−12</span><span>−6</span><span>0</span>
        </div>
      </div>

      <LoudnessReadout v-if="props.loudness" compact v-bind="loudnessValues" />
    </div>
    <DetailTray :title="t('ink.listen')">
      <div class="transport__extras">
        <AppButton icon="stop" @click="emit('stop')">{{ t("transport.stop") }}</AppButton>
        <AppButton icon="loop" :aria-pressed="props.snapshot.loopEnabled" @click="emit('toggle-loop')">
          {{ t(props.snapshot.loopEnabled ? "transport.loopOn" : "transport.loopOff") }}
        </AppButton>
      </div>
      <p>{{ t("ink.track") }} · {{ props.snapshot.track }} · {{ t("ink.range") }}</p>
      <AppButton v-if="props.meter" size="sm" @click="emit('reset-hold')">{{ t("ink.hold") }}</AppButton>
      <div class="transport__group">
        <AppButton size="sm" variant="ghost" :disabled="!selection" @click="emit('seek-selection-start')">
          {{ t("transport.seekSelectionStart") }}
        </AppButton>
        <AppButton size="sm" variant="ghost" :disabled="!selection" @click="emit('seek-selection-end')">
          {{ t("transport.seekSelectionEnd") }}
        </AppButton>
      </div>
      <div class="transport__group">
        <span class="transport__label">{{ t("transport.rate") }}</span>
        <SegmentedControl
          id="transport-rate"
          :model-value="String(props.snapshot.rate)"
          :options="rateOptions"
          v-bind="{ ariaLabel: t('transport.rate') }"
          size="sm"
          @update:model-value="onRateChange"
        />
      </div>

      <div class="transport__group">
        <Fader
          id="transport-volume"
          orientation="horizontal"
          :model-value="props.snapshot.volume"
          :min="0"
          :max="1"
          :step="0.01"
          :default-value="1"
          unit=""
          :label="t('transport.volume')"
          :display-value="volumeText"
          @update:model-value="emit('volume', $event)"
        />
        <IconButton
          :icon="props.snapshot.muted ? 'muted' : 'speaker'"
          :label="props.snapshot.muted ? t('transport.unmute') : t('transport.mute')"
          :aria-pressed="props.snapshot.muted"
          @click="emit('mute', !props.snapshot.muted)"
        />
      </div>

      <div class="bridge-compact">
        <div v-if="props.meter" class="transport__bridge">
          <Meter
            variant="bridge"
            :value="props.meter.l"
            :peak-hold="props.meter.peakL"
            :clip="props.meter.clip"
            label="L"
          />
          <Meter
            variant="bridge"
            :value="props.meter.r"
            :peak-hold="props.meter.peakR"
            :clip="props.meter.clip"
            label="R"
          />
          <div class="transport__scale" aria-hidden="true">
            <span>−48</span><span>−24</span><span>−12</span><span>−6</span><span>0</span>
          </div>
        </div>

        <LoudnessReadout v-if="props.loudness" compact v-bind="loudnessValues" />
      </div>
    </DetailTray>
  </section>
</template>
