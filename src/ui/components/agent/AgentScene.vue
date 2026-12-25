<script setup lang="ts">
import { computed, inject } from "vue";
import { t } from "../../i18n/zh-CN";
import StudioCat from "../StudioCat.vue";
import PixelIcon from "../../primitives/PixelIcon.vue";
import { monitorKey } from "../../../app/monitor";
import { readPeakColumns } from "../../../core/visual/peaks";
import { TONE_RANGES } from "../../../core/measure/spectrum";
import type { MeasurementResult } from "../../../core/measure/types";

const props = defineProps<{
  ready: boolean;
  loading: boolean;
  finding: string;
  confirm: boolean;
  file: string;
  measurement: MeasurementResult | null;
}>();
// 只对有明确本地处理路径的诊断提供快捷调音，其余结果保留只读分析。
const action = computed(() => t(`agent.scene.action.${props.finding}`, t("agent.scene.analyze")));
const range = computed(() => {
  const code = props.finding;
  if (code === "TONE_MUD" || code === "TONE_HARSH" || code === "TONE_LOW_NULL") return TONE_RANGES[code];
  return null;
});
const bands = computed(() => {
  const data = props.measurement?.bands ?? [];
  const target = range.value;
  if (!target || !data.length) return [];
  const peak = Math.max(...data.map((band) => band.energyDb));
  if (!Number.isFinite(peak) || peak <= -120) return [];
  // 与诊断图共享频段边界。显示相对最强频段的 36 dB 范围。
  return data.map(({ lowHz, highHz, energyDb }) => ({
    label: `${lowHz}–${highHz} Hz · ${energyDb.toFixed(1)} dB`,
    height: Math.max(1, Math.round(24 * (1 + (energyDb - peak) / 36))),
    highlighted: lowHz < target[1] && highHz > target[0],
  }));
});
const tip = computed(() =>
  props.finding
    ? t(`studio.${props.finding}.title`, t(`diagnosis.${props.finding}.title`, t("agent.scene.ready")))
    : t("agent.scene.ready"),
);
const monitor = inject(monitorKey, null);
const playing = computed(() => monitor?.value?.transport.value.playing && monitor.value.transport.value.track === "A");
const position = computed(
  () => (monitor?.value?.state.value.playheadSample ?? 0) / Math.max(1, monitor?.value?.totalSamples.value ?? 1),
);
// 复用波形缓存和主播放器，避免重复解码或两路音频同时发声。
const waveform = computed(() => {
  const p = monitor?.value?.originalPeaks.value;
  if (!p?.length || !p.maxAbs) return [];
  const data = readPeakColumns(p, 0, 0, p.length, 56);
  // 显示每段的相对平均功率，避免高响度节目中的弱拍被压在同一高度。
  const peak = Math.max(...data.rms, 1e-8);
  return data.rms.map((point) => Math.max(2, Math.round(32 * (point / peak) ** 2)));
});
function listen() {
  const player = monitor?.value;
  if (!player) return;
  if (playing.value) return player.controller.pause();
  if (player.transport.value.track !== "A") player.switchTrack("A");
  if (!player.transport.value.playing) void player.play();
}
const emit = defineEmits<{ "import-audio": []; sample: []; tune: [intent: string] }>();
const towers = [20, 30, 23, 14, 19, 10, 14, 17, 9, 11, 20, 13, 24, 30, 18, 25];
const standby = [3, 6, 4, 11, 7, 14, 8, 4, 5, 2];
// 播放时让城市电平柱跟随当前原声片段，暂停时恢复待机造型。
const peaks = computed(() => {
  const values = waveform.value;
  if (!playing.value || !values.length) return standby;
  const cursor = Math.min(values.length - 1, Math.floor(position.value * values.length));
  return standby.map((_, i) => Math.max(1, Math.round((values[cursor - i] ?? 0) / 2)));
});
</script>

<template>
  <section
    class="cat-level"
    :class="{ 'cat-level--ready': ready, 'cat-level--playing': playing, 'cat-level--loading': loading }"
    :data-testid="ready ? 'agent-ready' : 'agent-empty'"
  >
    <div v-if="ready" class="cat-level__tip">
      <div class="cat-level__bubble">
        {{ tip }}
        <div v-if="range && bands.length" class="cat-bands">
          <span
            >{{ t("agent.scene.band") }} <b>{{ range[0] }}–{{ range[1] }} Hz</b></span
          >
          <div aria-hidden="true">
            <i
              v-for="band in bands"
              :key="band.label"
              :title="band.label"
              :class="{ highlighted: band.highlighted }"
              :style="{ height: `${band.height}px` }"
            />
          </div>
        </div>
      </div>
    </div>
    <div class="cat-level__screen" aria-hidden="true">
      <svg viewBox="0 0 160 88" preserveAspectRatio="xMidYMax slice" shape-rendering="crispEdges">
        <defs>
          <linearGradient id="cat-sky" x2="0" y2="1">
            <stop stop-color="#101348" />
            <stop offset=".48" stop-color="#4c42c1" />
            <stop offset=".8" stop-color="#f48ed6" />
          </linearGradient>
          <pattern id="cat-windows" width="5" height="6" patternUnits="userSpaceOnUse">
            <path fill="#6959ed" d="M1 1h2v1H1zM1 4h1v1H1z" />
          </pattern>
        </defs>
        <path fill="url(#cat-sky)" d="M0 0h160v88H0z" />
        <g fill="#adbfff">
          <path
            v-for="n in 41"
            :key="n"
            :transform="`translate(${(n * 47) % 160} ${(n * n * 13) % 47})`"
            d="M0 0h1v1H0z"
          />
          <path
            class="cat-level__stars"
            fill="#fff"
            d="M41 16h1v2h2v1h-2v2h-1v-2h-2v-1h2zM104 7h1v2h2v1h-2v2h-1v-2h-2V9h2zM148 30h1v2h2v1h-2v2h-1v-2h-2v-1h2z"
          />
        </g>
        <path fill="#70f4ff" d="M122 10h9v2h4v3h3v4h2v8h-2v4h-3v2h-4v2h-9v-2h-4v-3h-3v-4h-2v-7h2v-4h3v-3h4z" />
        <path fill="#eefbff" d="M122 10h9v2h4v3h3v5h-21v-3h6v-2h-5v-3h4zM113 22h20v1h-20z" />
        <path fill="#9394ff" d="M113 26h27v2h-27zm-3 4h24v2h-24zm12 4h18v1h-18z" />
        <path
          fill="#b199ff"
          d="M0 29h12v-2h4v-2h8v2h5v2h6v2H0zm22 6h35v1H22zm78 2h26v1h-26zm32 2h9v-3h7v-2h5v3h7v4h-28z"
        />
        <g v-for="(height, index) in towers" :key="index" :transform="`translate(${index * 10} ${68 - height})`">
          <path fill="#28277b" d="M-3 1V-7H0v-2h2v-6h1v6h1v16z" />
          <rect width="10" :height="height" fill="#181758" />
          <rect width="8" :height="height" fill="url(#cat-windows)" />
          <path fill="#ff9ebe" d="M2-15h1v1H2z" />
        </g>
        <path fill="#0d0e38" d="M0 66h160v22H0z" />
        <path
          stroke="#42399b"
          fill="none"
          d="M0 68h160M0 71h160M0 76h160M0 84h160M60 66 15 88m55-22L48 88m32-22v22m10-22 22 22m-12-22 45 22M49 66 0 80m111-14 49 14"
        />
        <g v-for="side in [1, -1]" :key="side" :transform="side === 1 ? '' : 'translate(160 0) scale(-1 1)'">
          <path fill="#090e37" d="M0 65h49v5H0zM0 61h8v-4h12v4h22v6H0z" />
          <g v-for="(peak, i) in peaks" :key="i" :transform="`translate(${i * 5} 64)`">
            <path
              class="cat-level__peak"
              :style="{ animationDelay: `-${i * 93}ms` }"
              :stroke="i % 3 === 0 ? '#ff94dd' : '#6cf8ff'"
              stroke-width="3"
              stroke-dasharray="2 1"
              :d="`M1 0v-${peak * 1.6}`"
            />
          </g>
          <path fill="#baff51" d="M40 44v-9h2v-1h6v6h-3v-2h1v-2h-4v8h-4v-2h2z" />
        </g>
        <path fill="#090932" d="M45 63h70v4h5v10h-4v4H44v-4h-4V67h5z" />
        <path fill="#9084ff" d="M46 63h68v3h4v4H42v-4h4z" />
        <path fill="#e7e6ff" d="M42 68h76v2H42z" />
        <path fill="#5344c4" d="M43 71h74v5h-3v2H46v-2h-3z" />
        <path fill="#111346" d="M60 71h40v6H60z" />
        <path fill="#c3ff60" d="M62 73h3v2h-3zm5 0h3v2h-3zm5 0h3v2h-3zm5 0h3v2h-3zm5 0h3v2h-3z" />
        <path fill="#6afaff" d="M46 72h8v2h-8zm60 0h8v2h-8z" />
      </svg>
      <StudioCat :pose="playing || loading ? 'listen' : 'overwrite'" />
      <span class="cat-level__badge"
        >STAGE {{ ready ? "02" : "01" }}
        <b>{{ t(ready ? "agent.scene.diagnose" : loading ? "agent.scene.read" : "agent.scene.choose") }}</b></span
      >
    </div>
    <div v-if="!ready" class="cat-level__start">
      <h3>{{ t(loading ? "agent.scene.loading" : "agent.scene.start") }}</h3>
      <p>{{ t("agent.scene.hint") }}</p>
      <button type="button" :disabled="loading" @click="emit('import-audio')">
        <PixelIcon name="upload" />{{ t("workbench.import") }}
      </button>
      <button type="button" class="cat-sample" :disabled="loading" @click="emit('sample')">
        <svg viewBox="0 0 40 26" aria-hidden="true" shape-rendering="crispEdges">
          <path fill="#aa97ff" d="M0 2h2V0h36v2h2v22h-2v2H2v-2H0z" />
          <path fill="#6a55cb" d="M2 2h36v17H2z" />
          <path fill="#ff9adc" d="M4 4h32v3H4z" />
          <path fill="#78eeff" d="M4 8h32v8H4z" />
          <path fill="#151341" d="M7 7h26v10H7zM9 21h22v5H9z" />
          <path fill="#fff" d="M10 10h5v5h-5zm15 0h5v5h-5z" />
          <path fill="#fe8edb" d="M17 11h6v3h-6z" />
        </svg>
        <span
          >{{ t("agent.scene.sample") }}<small>{{ t("import.sample.melodic") }}</small></span
        ><PixelIcon name="play" />
      </button>
      <div class="cat-level__route">
        <span><PixelIcon name="folder" />{{ t("agent.scene.choose") }}</span
        ><i /><span><PixelIcon name="note" />{{ t("agent.scene.diagnose") }}</span
        ><i /><span><PixelIcon name="studio" />{{ t("agent.scene.tune") }}</span>
      </div>
    </div>
    <template v-else>
      <div v-if="monitor" class="cat-deck">
        <div class="cat-deck__file">
          <PixelIcon name="note" /><span :title="file">{{ file }}</span
          ><small v-if="measurement && Number.isFinite(measurement.lufs) && measurement.lufs > -120"
            >{{ measurement.lufs.toFixed(1) }} LUFS</small
          >
        </div>
        <button type="button" @click="listen">
          <PixelIcon v-if="!playing" name="play" /><span v-else aria-hidden="true">Ⅱ</span
          >{{ t(playing ? "agent.scene.pause" : "agent.scene.listen") }}
        </button>
        <div v-if="waveform.length" class="cat-deck__wave" aria-hidden="true">
          <i
            v-for="(height, index) in waveform"
            :key="index"
            :class="{ played: index < position * waveform.length }"
            :style="{ height: `${height}px` }"
          />
        </div>
        <span v-else class="cat-deck__rate">{{ measurement?.sampleRate }} Hz</span>
      </div>
      <div class="cat-mission">
        <button
          type="button"
          class="cat-mission__key"
          data-testid="agent-recommendation"
          :disabled="loading"
          @click="emit('tune', action)"
        >
          <PixelIcon name="studio" />
          {{
            confirm && action !== t("agent.scene.analyze")
              ? t("agent.scene.review").replace("{action}", action)
              : action
          }}
          <PixelIcon name="back" />
        </button>
      </div>
    </template>
  </section>
</template>
