<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { centers, filters, frequencies, layoutOf, maxHz, response, type Patch } from "../../core/live/parameters";
import type { CurveGesture } from "../../app/live/webGesture";
import { tuningControlsText as tc } from "../i18n/catalog/tuningControls";
import { liveText as l } from "../i18n/catalog/live";
import { webText as w } from "./webText";

const props = defineProps<{
  params: Patch;
  rate: number;
  disabled: boolean;
  gesture: CurveGesture;
}>();

const gradient = useId();
const selected = ref("");
const drag = ref<{ id: string; pointer: number | null; db: number } | null>(null);
let finishing = false;
// 音频图尚未打开时采样率未知，不计算对数频率轴，避免无意义的负无穷坐标。
const ready = computed(() => !props.disabled && Number.isFinite(props.rate) && props.rate >= 8000);
const layout = computed(() => layoutOf(props.params));
const points = computed(() =>
  centers[layout.value].flatMap((hz, i) =>
    ready.value && hz <= maxHz(props.rate) ? [{ id: `g${layout.value}.${i}`, hz }] : [],
  ),
);
const x = (f: number) => 12 + (Math.log(f / 20) * 576) / Math.log(maxHz(props.rate) / 20);
const display = computed(() => (drag.value ? { ...props.params, [drag.value.id]: drag.value.db } : props.params));
const curve = computed(() => {
  if (!ready.value) return { points: "", peak: 0 };
  const hz = frequencies(props.rate);
  const band = filters(display.value, props.rate);
  const values = hz.map((f) => response(band, f, props.rate));
  return {
    points: values.map((v, i) => `${x(hz[i]!)},${70 - v * 3}`).join(" "),
    peak: values.length ? Math.max(...values) : 0,
  };
});
const radius = computed(() => (layout.value === 10 ? 6 : 3.5));
// 透明命中圆比可见圆点大，保证窄屏和触控时仍能按住拖动。
const hit = computed(() => (layout.value === 10 ? 24 : 9));

const active = computed(() => points.value.find(({ id }) => id === (drag.value?.id ?? selected.value)));
const gain = (id: string) => display.value[id] ?? 0;
const yOf = (id: string) => 70 - gain(id) * 3;
const clamp = (db: number) => Math.min(12, Math.max(-12, Math.round(db * 10) / 10));

function begin(id: string, pointer: number | null) {
  if (!ready.value || drag.value || finishing) return false;
  const db = gain(id);
  try {
    props.gesture.begin({ [id]: db });
  } catch {
    return false;
  }
  selected.value = id;
  drag.value = { id, pointer, db };
  return true;
}
function adjust(e: KeyboardEvent, id: string) {
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  const value = gain(id);
  const keys: Record<string, number> = {
    ArrowUp: value + 0.1,
    ArrowRight: value + 0.1,
    ArrowDown: value - 0.1,
    ArrowLeft: value - 0.1,
    Home: -12,
    End: 12,
  };
  const next = keys[e.key];
  if (typeof next !== "number") return;
  e.preventDefault();
  const db = clamp(next);
  if (db === value || !begin(id, null)) return;
  preview(db);
  void runFinish(false);
}
function start(e: PointerEvent, id: string) {
  if (e.button !== 0 || !begin(id, e.pointerId)) return;
  const target = e.currentTarget as SVGCircleElement;
  try {
    target.setPointerCapture?.(e.pointerId);
  } catch {
    // 浏览器可能因指针已释放而拒绝捕获，仍按 SVG 内移动继续拖动。
  }
}
function move(e: PointerEvent) {
  if (finishing || !drag.value || drag.value.pointer !== e.pointerId) return;
  const matrix = (e.currentTarget as SVGSVGElement).getScreenCTM?.();
  if (!matrix) return;
  const y = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse()).y;
  if (!Number.isFinite(y)) return;
  preview(clamp((70 - y) / 3));
}
function preview(db: number) {
  if (!drag.value || db === drag.value.db) return;
  drag.value = { ...drag.value, db };
  props.gesture.preview({ [drag.value.id]: db });
}
async function runFinish(cancel: boolean) {
  if (!drag.value || finishing) return;
  finishing = true;
  try {
    await props.gesture.finish(cancel);
    // 等待父层回读后撤下本地拖动值，松手不跳到旧值。
    await nextTick();
  } catch {
    // 错误由父层统一显示；这里只清理拖动状态。
  } finally {
    finishing = false;
    drag.value = null;
  }
}
function up(e: PointerEvent) {
  if (!drag.value || drag.value.pointer !== e.pointerId) return;
  void runFinish(false);
}
function cancel(e: PointerEvent) {
  if (!drag.value || drag.value.pointer !== e.pointerId) return;
  void runFinish(true);
}
function escape() {
  void runFinish(true);
}
function key(e: KeyboardEvent) {
  if (e.key === "Escape") escape();
}
// 音源断开或布局切换时，旧触点可能不会再收到 pointerup。
watch([ready, layout, () => props.rate], () => {
  selected.value = "";
  escape();
});
onMounted(() => {
  window.addEventListener("keydown", key);
  window.addEventListener("blur", escape);
});
onBeforeUnmount(() => {
  window.removeEventListener("keydown", key);
  window.removeEventListener("blur", escape);
  escape();
});
</script>

<template>
  <section class="web-curve" data-testid="web-curve">
    <div class="web-curve__bar">
      <h3>{{ l.eq }} · {{ ready ? layout : 10 }}{{ l.bands }}</h3>
      <strong v-if="active"
        >{{ active.hz }} Hz <b>{{ gain(active.id) > 0 ? "+" : "" }}{{ gain(active.id).toFixed(1) }} dB</b></strong
      >
      <strong v-else-if="ready" :title="l.headroom">{{ tc.peak }} {{ curve.peak.toFixed(2) }} dB</strong>
      <strong v-else>{{ tc.inactive }}</strong>
    </div>
    <div class="web-curve__screen">
      <div v-if="ready" class="web-curve__plot">
        <div class="web-curve__scale" aria-hidden="true"><span>+12</span><span>0</span><span>−12</span></div>
        <svg
          class="lv-curve"
          viewBox="0 0 600 140"
          preserveAspectRatio="none"
          role="group"
          :aria-label="`${w.curveLabel} · 20 Hz – ${maxHz(rate)} Hz · ${l.headroom} ${curve.peak.toFixed(2)} dB`"
          @pointermove="move"
          @pointerup="up"
          @pointercancel="cancel"
          @lostpointercapture="cancel"
          @keydown.escape="escape"
        >
          <defs>
            <linearGradient :id="gradient" x1="0" y1="0" x2="0" y2="1">
              <stop stop-color="var(--lv-cyan)" stop-opacity=".36" />
              <stop offset="1" stop-color="var(--lv-cyan)" stop-opacity="0" />
            </linearGradient>
          </defs>
          <path stroke="#284465" d="M0 34H600M0 106H600" />
          <path stroke="#487798" stroke-dasharray="4 4" d="M0 70H600" />
          <polygon :fill="`url(#${gradient})`" :points="`12,140 ${curve.points} 588,140`" />
          <polyline
            fill="none"
            stroke="var(--lv-cyan)"
            stroke-width="2"
            vector-effect="non-scaling-stroke"
            :points="curve.points"
          />
          <g v-if="active" pointer-events="none" :transform="`translate(${x(active.hz)} ${yOf(active.id)})`">
            <path stroke="var(--lv-sun)" stroke-dasharray="3 4" d="M-600 0H600M0 -140V140" />
            <rect
              :x="-radius - 5"
              :y="-radius - 5"
              :width="radius * 2 + 10"
              :height="radius * 2 + 10"
              stroke="var(--lv-pink)"
              stroke-width="2"
              fill="none"
            />
          </g>
          <circle
            v-for="{ id, hz } in points"
            :key="`hit-${id}`"
            :cx="x(hz)"
            :cy="yOf(id)"
            :r="hit"
            class="web-curve__hit"
            aria-hidden="true"
            @pointerdown="start($event, id)"
          />
          <circle
            v-for="{ id, hz } in points"
            :key="id"
            :cx="x(hz)"
            :cy="yOf(id)"
            :r="radius"
            :data-band="id"
            class="web-curve__point"
            :class="{ 'web-curve__point--active': active?.id === id }"
            tabindex="0"
            role="slider"
            aria-orientation="vertical"
            :aria-label="`${hz} Hz`"
            aria-valuemin="-12"
            aria-valuemax="12"
            :aria-valuenow="gain(id)"
            :aria-valuetext="`${gain(id)} dB`"
            @focus="selected = id"
            @keydown="adjust($event, id)"
            @pointerdown="start($event, id)"
          >
            <title>{{ hz }} Hz · {{ gain(id) }} dB</title>
          </circle>
        </svg>
      </div>
      <div v-else class="web-curve__idle" aria-hidden="true">
        <i v-for="hz in centers[10]" :key="hz" class="web-curve__tick">{{ hz >= 1000 ? `${hz / 1000}k` : hz }}</i>
      </div>
      <div class="web-curve__axis"><span>{{ tc.bass }}</span><span>{{ tc.voice }}</span><span>{{ tc.treble }}</span></div>
    </div>
    <p>{{ ready ? `${w.curveHint} ${tc.fineTune}` : w.eqDisabled }}</p>
  </section>
</template>

<style scoped>
.web-curve {
  --lv-cyan: #62f8e3;
  --lv-sun: #ffbe69;
  --lv-pink: #ff759b;
  container-type: inline-size;
  font-variant-numeric: tabular-nums;
}
.web-curve__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  margin-bottom: 6px;
  line-height: 20px;
}
.web-curve__bar h3 {
  margin: 0;
  font-size: 14px;
  color: #e3f6ff;
}
.web-curve__bar strong {
  font: bold 13px/20px monospace;
  color: var(--lv-sun);
}
.web-curve__bar b {
  color: var(--lv-pink);
}
.web-curve__screen {
  background-color: #040c20;
  background-image: linear-gradient(#192c4a77 1px, transparent 1px),
    linear-gradient(90deg, #192c4a77 1px, transparent 1px);
  background-size: 12px 12px;
  border: 1px solid #31507b;
  box-shadow:
    inset 0 0 0 3px #060d24,
    0 2px 0 #02081b;
  padding: 0 6px;
  color: #a8cbe3;
}
.web-curve__plot,
.web-curve__idle {
  height: 126px;
  height: clamp(98px, 23cqw, 134px);
  display: grid;
}
.web-curve__plot {
  grid-template-columns: 22px minmax(0, 1fr);
}
.web-curve__scale {
  display: grid;
  align-items: center;
  text-align: right;
  grid-template-rows: repeat(3, 1fr);
  align-content: center;
  height: 77.14%;
  align-self: center;
  font:
    12px Consolas,
    monospace;
}
.web-curve .lv-curve {
  width: 100%;
  height: 100%;
  min-height: 0;
  border: 0;
  background: transparent;
  overflow: hidden;
}
.web-curve__idle {
  grid-template-columns: repeat(10, 1fr);
  align-items: center;
  text-align: center;
  font:
    12px Consolas,
    monospace;
  color: var(--lv-cyan);
}
.web-curve__tick {
  font-style: normal;
}
.web-curve__tick::before {
  display: block;
  content: "";
  width: 10px;
  height: 43px;
  margin: 0 auto 7px;
  background: repeating-linear-gradient(to bottom, #307485 0 3px, transparent 3px 8px);
  border-top: 4px solid var(--lv-cyan);
  border-bottom: 4px solid #307485;
}
.web-curve__axis {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  font-size: 12px;
  line-height: 20px;
  letter-spacing: 2px;
  text-align: center;
  border-top: 1px solid #203553;
}
.web-curve__axis span + span {
  border-left: 1px solid #203553;
}
.web-curve > p {
  margin: 5px 0 0;
  color: #b0c6e4;
  font-size: 12px;
  line-height: 16px;
}
.web-curve__hit,
.web-curve__point {
  cursor: ns-resize;
  touch-action: none;
}
.web-curve__hit {
  fill: transparent;
  pointer-events: all;
}
.web-curve__point {
  fill: var(--lv-cyan);
  stroke: #061428;
  stroke-width: 2;
}
.web-curve__point--active {
  fill: var(--lv-sun);
  stroke: var(--lv-pink);
}
@container (max-width:360px) {
  .web-curve__bar h3 {
    font-size: 12px;
  }
  .web-curve__bar strong {
    font-size: 12px;
  }
  .web-curve__tick {
    font-size: 12px;
    letter-spacing: -0.5px;
  }
}
</style>
