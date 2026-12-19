<script setup lang="ts">
/**
 * 电平与响度面板：L/R 峰值、LUFS-M/S/I、真峰值、相关度、削波与峰值保持。
 *
 * 表值计算在 useMeterSnapshot；所有数值来自真实采样与测量，静音显示为 -120 dB。
 */
import { computed, ref } from "vue";
import type { MeasurementResult } from "../../core/measure/types";
import { useMeterSnapshot } from "../../app/useMeterSnapshot";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";
import LoudnessReadout from "../primitives/LoudnessReadout.vue";
import Meter from "../primitives/Meter.vue";

const props = defineProps<{
  title: string;
  channels: readonly Float32Array[];
  processedChannels?: readonly Float32Array[];
  measurement: MeasurementResult | null;
  processedMeasurement?: MeasurementResult | null;
  sampleRate: number;
  playheadSample: number;
}>();

const selected = ref<"original" | "processed">("original");

const activeChannels = computed<readonly Float32Array[]>(() =>
  selected.value === "processed" && (props.processedChannels?.length ?? 0) > 0
    ? (props.processedChannels ?? [])
    : props.channels,
);

const meter = useMeterSnapshot({
  getSource: () => activeChannels.value,
  getChannels: () => activeChannels.value,
  getSampleRate: () => props.sampleRate,
  getPlayheadSample: () => props.playheadSample,
});

const snapshot = meter.snapshot;
const peakHold = meter.peakHold;
const holdClipping = meter.clipping;

const reading = computed(() =>
  selected.value === "processed" && props.processedChannels?.length ? props.processedMeasurement : props.measurement,
);
const values = computed(() => ({
  lufsM: snapshot.value?.lufsM ?? -120,
  lufsS: snapshot.value?.lufsS ?? -120,
  lufsI: reading.value?.lufs ?? -120,
  truePeak: reading.value?.truePeakDbtp ?? -120,
  lra: reading.value?.lra ?? 0,
  correlation: reading.value?.correlation ?? 0,
}));

const hasProcessed = computed<boolean>(() => (props.processedChannels?.length ?? 0) > 0);

/** 每声道当前峰值。 */
const levels = computed<readonly number[]>(() => [
  snapshot.value?.peakDb[0] ?? -120,
  snapshot.value?.peakDb[1] ?? -120,
]);

const summary = computed<string>(() => {
  const channelText = peakHold.value.map((value) => value.toFixed(1)).join(" / ");
  const mode = hasProcessed.value
    ? t("meter.summaryMode").replace(
        "{track}",
        selected.value === "processed" ? t("meter.processed") : t("meter.original"),
      )
    : "";
  const clipping = holdClipping.value ? t("meter.summaryClipping") : "";
  return t("meter.summary")
    .replace("{mode}", mode)
    .replace("{channels}", channelText)
    .replace("{lufsM}", values.value.lufsM.toFixed(1))
    .replace("{lufsS}", values.value.lufsS.toFixed(1))
    .replace("{lufsI}", values.value.lufsI.toFixed(1))
    .replace("{truePeak}", values.value.truePeak.toFixed(1))
    .replace("{clipping}", clipping);
});

/**
 * 切换原声 / 处理后。
 */
function toggleSource(): void {
  selected.value = selected.value === "original" ? "processed" : "original";
}
</script>

<template>
  <section class="level-meter" aria-labelledby="level-meter-title">
    <div class="level-meter__header">
      <h3 id="level-meter-title" class="level-meter__title">{{ props.title }}</h3>
      <div class="level-meter__actions">
        <AppButton
          v-if="hasProcessed"
          size="sm"
          variant="ghost"
          :aria-pressed="selected === 'processed'"
          @click="toggleSource"
        >
          {{ selected === "processed" ? t("meter.processed") : t("meter.original") }}
        </AppButton>
        <AppButton size="sm" variant="ghost" @click="meter.resetHold()">{{ t("meter.resetHold") }}</AppButton>
      </div>
    </div>
    <div class="level-meter__bars">
      <Meter
        v-for="(value, index) in levels"
        :key="index"
        variant="detail"
        :value="value"
        :peak-hold="peakHold[index] ?? -120"
        :clip="holdClipping"
        :label="index === 0 ? 'L' : 'R'"
      />
    </div>
    <LoudnessReadout
      :lufs-m="values.lufsM"
      :lufs-s="values.lufsS"
      :lufs-i="values.lufsI"
      :lra="values.lra"
      :true-peak="values.truePeak"
      :correlation="values.correlation"
    />
    <p v-if="holdClipping" class="level-meter__clip" role="status">{{ t("meter.clipping") }}</p>
    <p class="visually-hidden" data-testid="level-meter-summary">{{ summary }}</p>
  </section>
</template>
