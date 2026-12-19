<script setup lang="ts">
/**
 * 诊断视图：摘要与发现（左列）+ 频谱、指标与处理顺序（右列）。
 */
import { computed, inject, nextTick, ref, type Ref } from "vue";
import type { DiagnosisCode, DiagnosisFinding, DiagnosisReport } from "../../core/diagnose/types";
import type { MeasurementResult } from "../../core/measure/types";
import { diagnosticBand } from "../display/diagnostic-band";
import { videoKey } from "../../app/video-session";
import { isDemoFile } from "../../app/sample-loader";
import { t } from "../i18n/zh-CN";
import type { MetricRow, ProgressInfo, SpectrumSeries } from "../types";
import DiagnosisSummary from "../components/DiagnosisSummary.vue";
import FindingGroup from "../components/FindingGroup.vue";
import MetricTable from "../components/MetricTable.vue";
import ProgressOverlay from "../components/ProgressOverlay.vue";
import SpectrumChart from "../components/SpectrumChart.vue";
import AppButton from "../primitives/AppButton.vue";
import Panel from "../primitives/Panel.vue";
import PixelIcon from "../primitives/PixelIcon.vue";

const props = withDefaults(
  defineProps<{
    fileName?: string | null;
    audioInfo?: { readonly sampleRate: number; readonly channels: number; readonly samplesPerChannel: number } | null;
    measurement?: MeasurementResult | null;
    diagnosis?: DiagnosisReport | null;
    analyzing?: boolean;
    progress?: ProgressInfo | null;
  }>(),
  { fileName: null, audioInfo: null, measurement: null, diagnosis: null, analyzing: false, progress: null },
);

const emit = defineEmits<{
  "enter-params": [];
  enhance: [];
}>();

const diagnosisHost = inject<Ref<HTMLElement | null> | null>("diagnosisHost", null);
const focused = inject<Ref<boolean> | null>("focusedDiagnosis", null);
const compact = ref(false);
const video = inject(videoKey, null);
const guide = inject<{ expandAgent: () => void } | null>("guideContext", null);
const demo = computed(() => !!video?.source.value && isDemoFile(video.source.value.file));
const reportLink = ref<HTMLButtonElement | null>(null);
const highlights = computed(() => {
  const findings = props.diagnosis?.findings.filter((item) => item.repairability !== "none") ?? [];
  const titles = findings
    .slice(0, 2)
    .map((finding) => codeTitle(finding.code))
    .join("、");
  const tail = findings.length > 2 ? t("studio.more").replace("{count}", String(findings.length)) : "";
  return titles + tail;
});

// 报告与波形共用滚动区。切换阅读位置时保留选区、波形和播放状态。
async function showOverview(expanded: boolean, report = false): Promise<void> {
  const link = reportLink.value;
  const host = link?.closest<HTMLElement>(".console__center");
  compact.value = !expanded;
  await nextTick();
  if (!host || !link) return;
  if (report) {
    host.scrollTop += link.getBoundingClientRect().top - host.getBoundingClientRect().top;
    link.focus({ preventScroll: true });
  } else {
    host.scrollTop = 0;
  }
}
const metricRows = computed<MetricRow[]>(() => {
  const measurement = props.measurement;
  if (!measurement) {
    return [];
  }
  return [
    { key: "lufs", label: t("metric.lufs"), before: measurement.lufs, unit: "LUFS" },
    { key: "lra", label: t("metric.lra"), before: measurement.lra, unit: "LU" },
    { key: "truePeak", label: t("metric.truePeak"), before: measurement.truePeakDbtp, unit: "dBTP" },
    { key: "mud", label: t("metric.mud"), before: measurement.mudDb, unit: "dB" },
    { key: "harsh", label: t("metric.harsh"), before: measurement.harshDb, unit: "dB" },
    { key: "hfCutoff", label: t("metric.hfCutoff"), before: measurement.hfCutoffHz, unit: "Hz" },
    { key: "correlation", label: t("metric.correlation"), before: measurement.correlation, unit: "ratio" },
  ];
});

const spectrumSeries = computed<SpectrumSeries[]>(() => {
  const bands = props.measurement?.bands;
  if (!bands) {
    return [];
  }
  return [
    {
      label: t("chart.legend.reference"),
      values: bands.map((band) => band.energyDb - band.deviationDb),
      tone: "reference",
    },
    {
      label: t("chart.legend.measured"),
      values: bands.map((band) => band.energyDb),
      tone: "measured",
    },
  ];
});

/**
 * 按可修性筛选发现项。
 *
 * @param values 可修性列表
 * @returns 发现项
 */
function findingsBy(values: readonly string[]): DiagnosisFinding[] {
  const findings = props.diagnosis?.findings ?? [];
  return findings.filter((finding) => values.includes(finding.repairability));
}

const repairableFindings = computed<DiagnosisFinding[]>(() => findingsBy(["repairable", "needs_declip"]));
const irreversibleFindings = computed<DiagnosisFinding[]>(() => findingsBy(["irreversible"]));
const unrepairableFindings = computed<DiagnosisFinding[]>(() => findingsBy(["unrepairable", "needs_bwe"]));

const spotlight = computed(() => diagnosticBand(props.diagnosis));

const orderCodes = computed<readonly DiagnosisCode[]>(() => props.diagnosis?.recommendedOrder ?? []);

/**
 * 诊断码标题。
 *
 * @param code 诊断码
 * @returns 标题
 */
function codeTitle(code: DiagnosisCode): string {
  return t(`diagnosis.${code}.title`);
}
</script>

<template>
  <section class="view view--diagnosis" aria-labelledby="diagnosis-view-title">
    <Teleport :to="diagnosisHost ?? 'body'" :disabled="!diagnosisHost">
      <div
        v-if="props.diagnosis && props.measurement"
        class="view__actions"
        :class="{ 'diagnosis-overview': focused && !compact }"
      >
        <div
          v-if="diagnosisHost"
          class="diagnosis-stage__art"
          aria-hidden="true"
          :data-state="props.diagnosis.summaryCode"
        ></div>
        <DiagnosisSummary :diagnosis="props.diagnosis">
          <span v-if="video?.source.value" class="video-track" data-testid="video-track">
            {{ t("video.track") }} · {{ video.source.value.probe.videoStreams[0]?.width }}×{{
              video.source.value.probe.videoStreams[0]?.height
            }}
          </span>
          <button
            v-if="focused"
            type="button"
            :aria-expanded="!compact"
            class="diagnosis-stage__toggle"
            @click="showOverview(compact)"
          >
            {{ t(compact ? "studio.expand" : "studio.fold") }}
          </button>
        </DiagnosisSummary>
        <div class="diagnosis-view__controls">
          <div class="diagnosis-view__keys">
            <AppButton size="lg" icon="sliders" @click="emit('enter-params')">
              {{ t("diagnosis.enterParams") }}
            </AppButton>
            <AppButton
              variant="primary"
              size="lg"
              data-testid="diagnosis-enhance"
              :disabled="props.analyzing"
              @click="emit('enhance')"
            >
              <PixelIcon name="star" />{{ t("preset.oneClick") }}
            </AppButton>
          </div>
          <button
            v-if="demo && guide && (!diagnosisHost || (focused && !compact))"
            type="button"
            class="demo-assistant"
            data-testid="demo-assistant"
            @click="guide.expandAgent()"
          >
            <PixelIcon name="note" />{{ t("video.demoGuide") }}
          </button>
        </div>
      </div>
    </Teleport>
    <header class="view__header">
      <p id="diagnosis-view-title" class="visually-hidden">
        {{ t("diagnosis.title") }}
      </p>
      <p v-if="props.analyzing" class="view__subtitle">
        {{ t("diagnosis.analyzing") }}
      </p>
    </header>

    <ProgressOverlay v-if="props.analyzing && props.progress" :progress="props.progress" />

    <button
      v-if="focused && props.diagnosis && props.measurement"
      ref="reportLink"
      type="button"
      class="diagnosis-link"
      @click="showOverview(false, true)"
    >
      <span class="diagnosis-link__title">{{ highlights || t("summary.HEALTHY") }}</span>
      <span class="diagnosis-link__action">{{ t("studio.report") }} <span aria-hidden="true">↓</span></span>
    </button>

    <div v-if="props.diagnosis && props.measurement" class="diagnosis-view__grid">
      <div class="diagnosis-view__column" role="group" :aria-label="t('diagnosis.colFindings')">
        <FindingGroup
          kind="repairable"
          :title="t('group.repairable')"
          :findings="repairableFindings"
          :spotlight="spotlight"
        />
        <FindingGroup kind="irreversible" :title="t('group.irreversible')" :findings="irreversibleFindings" />
        <FindingGroup kind="unrepairable" :title="t('group.unrepairable')" :findings="unrepairableFindings" />
      </div>

      <div class="diagnosis-view__column" role="group" :aria-label="t('diagnosis.colMetrics')">
        <SpectrumChart :title="t('diagnosis.spectrum')" :series="spectrumSeries" :spotlight="spotlight" />
        <MetricTable :title="t('diagnosis.metrics')" :rows="metricRows" />
        <Panel class="view__panel" :title="t('diagnosis.order')">
          <ol v-if="orderCodes.length > 0" class="view__list">
            <li v-for="code in orderCodes" :key="code">
              {{ codeTitle(code) }}
            </li>
          </ol>
          <p v-else class="view__subtitle">
            {{ t("diagnosis.healthy") }}
          </p>
        </Panel>
      </div>
    </div>

    <Panel v-if="props.audioInfo" class="view__panel" :title="t('diagnosis.fileInfo')">
      <dl class="view__file-info">
        <div class="view__file-item">
          <dt class="view__file-label">{{ t("diagnosis.fileName") }}</dt>
          <dd class="view__file-value">{{ props.fileName ?? "—" }}</dd>
        </div>
        <div class="view__file-item">
          <dt class="view__file-label">{{ t("diagnosis.sampleRate") }}</dt>
          <dd class="view__file-value">{{ props.audioInfo.sampleRate }} Hz</dd>
        </div>
        <div class="view__file-item">
          <dt class="view__file-label">{{ t("diagnosis.channels") }}</dt>
          <dd class="view__file-value">{{ props.audioInfo.channels }}</dd>
        </div>
        <div class="view__file-item">
          <dt class="view__file-label">{{ t("diagnosis.samples") }}</dt>
          <dd class="view__file-value">{{ props.audioInfo.samplesPerChannel }}</dd>
        </div>
      </dl>
    </Panel>
  </section>
</template>
