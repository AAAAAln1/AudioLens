<script setup lang="ts">
/**
 * 验证视图：等响度对齐与整体状态、A/B 试听、指标变化、频谱对比与导出。
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
import { videoKey } from "../../app/video-session";
import { sanitizeBaseName } from "../../core/export/filename";
import type { ProcessResult } from "../../core/process/types";
import type { VerifyReport } from "../../core/verify/types";
import { t } from "../i18n/zh-CN";
import type { MetricRow, SpectrumSeries } from "../types";
import ABPlayer from "../components/ABPlayer.vue";
import ExportPanel from "../components/ExportPanel.vue";
import MetricTable from "../components/MetricTable.vue";
import SpectrumChart from "../components/SpectrumChart.vue";
import StudioCat from "../components/StudioCat.vue";
import AppButton from "../primitives/AppButton.vue";

import StatusPill, { type StatusPillVariant } from "../primitives/StatusPill.vue";

const props = defineProps<{
  fileName: string | null;
  processResult: ProcessResult;
  exportDisabled?: boolean;
  simple?: boolean;
  streaming?: boolean;
  verifyReport: VerifyReport;
  originalChannels: readonly Float32Array[];
  processedChannels: readonly Float32Array[];
}>();

const emit = defineEmits<{
  "export-wav": [];
  "export-params": [];
  rediagnose: [];
  "back-to-params": [];
}>();

const baseName = computed<string>(() => sanitizeBaseName(props.fileName ?? "audio"));

/** 首帧之后挂载播放器与图表：把处理完成时的渲染拆成两个任务，避免单个长任务超 50ms。 */
const chartsReady = ref<boolean>(false);
const consolePanel = ref<HTMLElement>();
const playerVisible = inject<Ref<boolean>>("reviewPlayerVisible", ref(false));
let observer: IntersectionObserver | undefined;
// 主试听键离开滚动区时，底部恢复常驻播放和轨道切换。
watch(
  chartsReady,
  () => {
    const play = consolePanel.value?.querySelector(".ab-player__play");
    if (!play || props.streaming || typeof IntersectionObserver === "undefined") return;
    observer = new IntersectionObserver(
      ([entry]) => {
        playerVisible.value = (entry?.intersectionRatio ?? 0) >= 0.95;
      },
      { threshold: 0.95 },
    );
    observer.observe(play);
  },
  { flush: "post" },
);
onBeforeUnmount(() => {
  observer?.disconnect();
  playerVisible.value = false;
});

onMounted(() => {
  const schedule = (callback: () => void): void => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(callback);
      return;
    }
    setTimeout(callback, 0);
  };
  schedule(() => {
    chartsReady.value = true;
  });
});

const metricRows = computed<MetricRow[]>(() =>
  props.verifyReport.metrics.map((metric) => ({
    key: metric.key,
    label: t(`metric.${metric.key}`, metric.label),
    before: metric.before,
    after: metric.after,
    delta: metric.delta,
    unit: metric.unit,
    status: metric.status,
    direction: metric.direction,
  })),
);

const spectrumSeries = computed<SpectrumSeries[]>(() => [
  {
    label: t("chart.legend.before"),
    values: props.processResult.metricsBefore.bands.map((band) => band.deviationDb),
    tone: "before",
  },
  {
    label: t("chart.legend.after"),
    values: props.processResult.metricsAfter.bands.map((band) => band.deviationDb),
    tone: "after",
  },
]);

const overallVariant = computed<StatusPillVariant>(() => variantOfStatus(props.verifyReport.overallStatus));
const overallLabel = computed(() => t(`verify.overall.${props.verifyReport.overallStatus}`));
const video = inject(videoKey, null);
const picture = computed(() => video?.source.value?.probe.videoStreams[0]);
const finish = computed(() => picture.value && props.simple);
const auditioned = ref(false);
const showDetails = ref(false);
watch(
  () => props.processResult,
  () => {
    auditioned.value = false;
    showDetails.value = false;
  },
);
const needsReview = computed(() => props.verifyReport.overallStatus !== "pass");
// 只有 B 轨实际播放后才把主操作交给导出，仍允许直接保存。
const prioritizeListening = computed(
  () => !!props.exportDisabled || (finish.value ? !auditioned.value : !picture.value && needsReview.value),
);
const headline = computed(() => {
  if (props.exportDisabled) return t("verify.preview");
  if (picture.value) return t(needsReview.value && !auditioned.value ? "video.listen" : "video.ready");
  return t(prioritizeListening.value ? "verify.listenFirst" : "verify.ready");
});

/**
 * 整体状态到胶囊变体。
 *
 * @param status 整体状态
 * @returns 变体
 */
function variantOfStatus(status: VerifyReport["overallStatus"]): StatusPillVariant {
  if (status === "fail") {
    return "error";
  }
  if (status === "warn") {
    return "warn";
  }
  return "ok";
}
const concern = computed(
  () =>
    props.verifyReport.metrics.find((m) => m.status === "fail") ??
    props.verifyReport.metrics.find((m) => m.status === "warn"),
);
// 只给出试听位置，不把指标偏离目标解读成听感一定变差。
const guidance = computed(() => {
  if (!needsReview.value) return t("verify.ready");
  const loudness = props.verifyReport.metrics.find((metric) => metric.key === "lufs");
  if (loudness?.direction === "higher" && loudness.delta < -0.3 && Number.isFinite(loudness.delta)) {
    return t("verify.listen.loudnessLoss").replace("{loss}", (-loudness.delta).toFixed(2));
  }
  const item = concern.value;
  if (!item || !Number.isFinite(item.after)) return t("verify.listen.default");
  return t(`verify.listen.${item.key}`, t("verify.listen.default"));
});
</script>

<template>
  <section class="view view--verify" aria-labelledby="verify-view-title">
    <div
      ref="consolePanel"
      class="verify-console"
      :class="{ 'verify-console--video': picture && !finish, 'verify-console--finish': finish }"
    >
      <div v-if="finish" class="finish-advice" :data-status="overallVariant">
        <StatusPill :variant="overallVariant">{{ overallLabel }}</StatusPill>
        <span role="status">{{ props.exportDisabled ? t("ink.preview") : guidance }}</span>
        <AppButton variant="ghost" icon="sliders" @click="emit('back-to-params')">{{ t("video.adjust") }}</AppButton>
      </div>
      <div v-else class="verdict">
        <span v-if="picture" class="verdict__cat" aria-hidden="true"></span>
        <StudioCat v-else pose="listen" />
        <div class="verdict__result" role="status">
          <div v-if="picture" class="verdict__film">
            {{ t("video.picture") }} · {{ picture.width }}×{{ picture.height }} <b>+</b> {{ t("video.sound") }} · AAC
          </div>
          <h2>{{ headline }}</h2>
          <StatusPill :variant="overallVariant">{{ overallLabel }}</StatusPill>
          <div class="verdict__advice">
            <span v-if="concern">{{ guidance }}</span>
            <span v-if="props.exportDisabled" class="verdict__warning">{{ t("ink.preview") }}</span>
            <span v-else-if="!picture || !concern">{{ concern ? t("verify.decide") : t("verify.switch") }}</span>
          </div>
        </div>
        <AppButton variant="ghost" icon="sliders" @click="emit('back-to-params')">
          {{ t(picture ? "video.adjust" : "verify.backToParams") }}
        </AppButton>
      </div>
      <ABPlayer
        v-if="chartsReady"
        :compact="!!finish"
        :prioritize-listening="prioritizeListening"
        :before="props.originalChannels"
        :after="props.processedChannels"
        :sample-rate="props.processResult.sampleRate"
        :match-gain-db="props.verifyReport.loudnessMatchGainDb"
        @audition="auditioned = true"
      />
      <ExportPanel
        :prioritize-listening="prioritizeListening"
        :compact="!!finish"
        :disabled="Boolean(props.exportDisabled)"
        :file-name="baseName"
        @export-wav="emit('export-wav')"
        @export-params="emit('export-params')"
      />
    </div>
    <p id="verify-view-title" class="visually-hidden">{{ t("verify.title") }}</p>
    <button
      v-if="finish"
      class="finish-more"
      type="button"
      :aria-expanded="showDetails"
      @click="showDetails = !showDetails"
    >
      <span aria-hidden="true">{{ showDetails ? "−" : "+" }}</span
      >{{ t("video.details") }}
    </button>
    <details v-show="!finish || showDetails" class="review-report" :open="!props.simple || showDetails">
      <summary>
        <span v-if="finish">{{ t("verify.metrics") }}</span>
        <span v-else>{{ t("verify.metrics") }} · {{ t("verify.spectrum") }}</span>
      </summary>
      <MetricTable v-if="chartsReady" :title="t('verify.metrics')" :rows="metricRows" />
      <SpectrumChart v-if="chartsReady" :title="t('verify.spectrum')" :series="spectrumSeries" />
    </details>
    <details v-show="!finish || showDetails" class="stage-log">
      <summary>
        {{ t(finish ? "video.stages" : "ink.stages") }}
        <span
          v-if="props.processResult.stages.length > 0"
          :class="{ 'visually-hidden': finish }"
          data-testid="process-chain"
        >
          · {{ t("verify.chainStages").replace("{count}", String(props.processResult.stages.length)) }}
        </span>
      </summary>
      <p>{{ props.fileName }}</p>
      <p v-for="(warning, i) in props.processResult.warnings" :key="i">{{ warning }}</p>
      <ol>
        <li v-for="(stage, i) in props.processResult.stages" :key="i">
          {{ stage.name }} <span v-for="(warning, j) in stage.warnings" :key="j">{{ warning }}</span>
        </li>
      </ol>
    </details>

    <div v-show="!finish || showDetails" class="view__actions">
      <AppButton variant="ghost" size="md" icon="reset" @click="emit('rediagnose')">
        {{ t("verify.rediagnose") }}
      </AppButton>
    </div>
  </section>
</template>
