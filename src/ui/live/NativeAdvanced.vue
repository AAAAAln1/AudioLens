<script lang="ts">
import { shallowRef, watch, type Ref } from "vue";
import { groups, snapshotObservedAt, writable, type Capabilities, type NativeSnapshot } from "../../app/live/nativeProtocol";
import { fromNativeSnapshot, shortDeviceId } from "../../core/live/diagnostics";
import { nativeText as n } from "../i18n/catalog/native";

export function deviceName(id: string, label?: string) {
  return `${label && label !== id ? label : n.unknown} ${shortDeviceId(id)}`;
}
export function level(row: number[], index: number) {
  const v = Math.max(row[index]!, row[index + 1]!);
  return v === 0 ? "−∞" : (20 * Math.log10(v)).toFixed(1);
}
// 舞台和诊断共用快照的观测时间，避免面板重绘延长电平有效期。
export function useNativeMeters(snapshot: Ref<NativeSnapshot | undefined>) {
  const diagnostics = shallowRef<ReturnType<typeof fromNativeSnapshot>>();
  const levels = shallowRef<NativeSnapshot["levels"]>(null);
  watch(
    snapshot,
    (s, _, cleanup) => {
      levels.value = null;
      if (!s) {
        diagnostics.value = undefined;
        return;
      }
      const at = snapshotObservedAt(s);
      if (at === undefined) return;
      diagnostics.value = fromNativeSnapshot(s, at);
      if (s.state !== "running" || !s.levels) return;
      levels.value = s.levels;
      const stale = window.setTimeout(() => {
        levels.value = null;
        if (diagnostics.value) diagnostics.value = { ...diagnostics.value, observedAt: performance.now() };
      }, 500);
      cleanup(() => window.clearTimeout(stale));
    },
    { flush: "sync", immediate: true },
  );
  return { diagnostics, levels };
}
</script>
<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import type { nativeClient } from "../../app/live/nativeClient";
import type { Device } from "../../core/live/protocol";
import { dictionary, defaults } from "../../core/live/parameters";
import { liveText as l } from "../i18n/catalog/live";
import OutputDiagnostics from "./OutputDiagnostics.vue";
import ModelAssist from "./ModelAssist.vue";
import ParameterRack from "./ParameterRack.vue";
import PixelIcon from "../primitives/PixelIcon.vue";

type Client = ReturnType<typeof nativeClient>;
const props = defineProps<{
  snapshot: NativeSnapshot;
  gui: boolean;
  connected: boolean;
  refresh: Client["refresh"];
  appliedFrame: string;
  activeOutput: string;
  levels: NativeSnapshot["levels"];
  devices: Device[];
  sources: Device[];
  caps: Capabilities;
  diagnostics: ReturnType<typeof fromNativeSnapshot> | undefined;
  editable: boolean;
  edit: Client["edit"];
  pending: string;
  quick: string[];
}>();
const s = computed(() => props.snapshot);
const showDiagnostics = ref(false);
const rows = computed(() =>
  s.value.mode !== "apo"
    ? groups(s.value).map((ids) => ids.filter((id) => writable(props.caps[id]) && !props.quick.includes(id)))
    : [],
);
// 关卡名与说明只讲听感，让小白知道这一关改变什么。
const shortTitles = ["输入与总音量", "曲线均衡", "均衡细调", "杂音处理", "音量更稳", "左右与送出"];
const shortHints = [
  "进来的声音大小与主音量",
  "十段或三十一段细调",
  "八个频段按听感微调",
  "切掉低频杂音，压住刺耳声",
  "少忽大忽小，稳住听感",
  "左右位置、静音与录音送出",
];
const hints = [
  "电脑声音进来的大小，以及耳机里的总音量",
  "十段或三十一段，直接拖出喜欢的曲线",
  "八个能细调的频段，按听感调整宽度",
  "切掉低频杂音，压住背景嘶声和刺耳齿音",
  "稳住忽大忽小的音量，减少突然的响声",
  "左右位置、静音，以及送去耳机和录音的音量",
];
const letters = ["1", "2", "3", "4", "5", "6"];
const icons = ["headphones", "curve", "settings", "mic", "star", "studio"] as const;
const base = defaults();
const cards = computed(() =>
  rows.value.map((ids, index) => ({
    index,
    ids,
    letter: letters[index] ?? "A",
    icon: icons[index] ?? "headphones",
    title: shortTitles[index] ?? n.sections[index] ?? "",
    fullTitle: n.sections[index] ?? "",
    hint: shortHints[index] ?? "",
    detailHint: hints[index] ?? "",
    // 「已调整」来自真实参数与默认值的差异，不伪造通关进度。
    changed: ids.some((id) => s.value.params[id] !== base[id]),
  })),
);
// 0 表示设备与诊断，1–6 对应六组调音关卡；-1 表示未选中。
const active = ref(-1);
const changedCount = computed(() => cards.value.filter((card) => card.changed).length);
const detail = ref<HTMLElement | null>(null);
const current = computed(() => (active.value > 0 ? cards.value[active.value - 1] : undefined));
function pick(index: number) {
  active.value = active.value === index ? -1 : index;
  if (active.value < 0) return;
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  void nextTick(() =>
    detail.value?.scrollIntoView?.({ block: "nearest", behavior: reduce ? "auto" : "smooth" }),
  );
}
</script>
<template>
  <section
    v-if="gui"
    class="native__advanced lv-levels"
    :class="{ 'has-detail': active >= 0 }"
    data-testid="native-advanced"
  >
    <div class="lv-levels__board">
      <header class="lv-levels__head">
        <span class="lv-levels__badge" aria-hidden="true">02</span>
        <span class="lv-levels__heading">
          <strong>进阶调音</strong>
        </span>
        <span class="lv-levels__pips" aria-hidden="true">
          <i v-for="card in cards" :key="card.index" :class="{ on: card.changed }"></i>
        </span>
        <span class="lv-levels__meta">{{ changedCount }} / {{ cards.length }} 已调整</span>
        <button
          type="button"
          class="lv-levels__diag"
          :aria-expanded="active === 0"
          aria-controls="lv-level-detail"
          @click="pick(0)"
        >
          {{ active === 0 ? "收起设备详情" : "设备与诊断" }}
        </button>
      </header>
      <!-- 日出天台关卡地图：天际线与暖色信号线是关卡路径，不是装饰 -->
      <svg class="lv-levels__skyline" viewBox="0 0 1200 70" preserveAspectRatio="none" aria-hidden="true">
        <path
          fill="#1b2148"
          d="M0 70V40h70V28h40v12h60V20h34v20h80V34h50v16h64V22h46v24h70V32h54v26h58V16h40v30h74V26h48v24h58V14h46v26h72V30h50v26h66V20h44v30h52V34h60V70Z"
        />
        <path
          fill="#10142f"
          d="M0 70V52h48V38h36v20h48V26h38v20h52V14h34v36h44V32h50v28h52V20h36v24h48V30h46v32h48V24h38v28h48V34h46V12h40v36h52V28h42v30h54V38h44v18h54V18h42v28h52V30h44v30H1200V70Z"
        />
      </svg>
      <svg class="lv-levels__path" viewBox="0 0 1200 140" preserveAspectRatio="none" aria-hidden="true">
        <path
          d="M0 78C70 34 130 34 195 72S320 114 392 72S512 30 590 66S720 110 790 68S900 34 968 68S1090 100 1200 62"
        />
      </svg>
      <div class="lv-levels__grid" role="group" :aria-label="n.quick.details">
        <button
          v-for="card in cards"
          :key="card.index"
          type="button"
          class="lv-level lv-level--node"
          :class="{ 'is-open': active === card.index + 1, 'is-changed': card.changed }"
          :aria-expanded="active === card.index + 1"
          aria-controls="lv-level-detail"
          @click="pick(card.index + 1)"
        >
          <span class="lv-node__tile" aria-hidden="true">
            <span class="lv-node__letter">{{ card.letter }}</span>
            <PixelIcon :name="card.icon" />
            <span v-if="card.changed" class="lv-node__check">✓</span>
          </span>
          <span v-if="active === card.index + 1" class="lv-node__cat" aria-hidden="true"></span>
          <strong class="lv-level__name">{{ card.title }}</strong>
          <span class="lv-level__hint">{{ card.hint }}</span>
          <span v-if="card.changed" class="lv-sr">已调整</span>
        </button>
      </div>
    </div>
    <section
      v-if="active >= 0"
      id="lv-level-detail"
      ref="detail"
      class="lv-level-detail"
      :style="{ '--tone': active === 0 ? 'var(--lv-cyan)' : 'var(--lv-lime)' }"
      :aria-label="active === 0 ? '设备与诊断' : (current?.fullTitle ?? '')"
    >
      <header class="lv-level-detail__head">
        <span class="lv-level__no" aria-hidden="true">{{ active === 0 ? "00" : letters[active - 1] }}</span>
        <span class="lv-level-detail__title">
          <strong>{{ active === 0 ? "设备与诊断" : current?.fullTitle }}</strong>
          <small v-if="active === 0">当前输出与本机设备</small>
        </span>
        <span v-if="active > 0" class="lv-level-detail__track" aria-hidden="true">
          <i v-for="card in cards" :key="card.index" :class="{ on: active === card.index + 1, done: card.changed }">{{
            card.letter
          }}</i>
        </span>
        <span v-if="active > 0" class="lv-level-detail__nav">
          <button type="button" :disabled="active <= 1" @click="pick(active - 1)">上一组</button>
          <button type="button" :disabled="active >= cards.length" @click="pick(active + 1)">下一组</button>
        </span>
        <button type="button" class="lv-level-detail__close" @click="active = -1">收起</button>
      </header>
      <div v-if="active === 0" class="lv-level__panel">
        <div class="lv-detail-grid">
          <div class="lv-detail-col">
            <p v-if="!s.playback && !s.outputSuppressed">
              {{ n.activeOutput }} · {{ activeOutput }}
            </p>
            <p v-if="s.mode === 'silence'">{{ n.noInput }}</p>
            <template v-else-if="s.state === 'running' && s.mode === 'monitor' && s.inputId">
              <strong role="status">{{ s.recording === "off" ? n.capture : n.monitoring }}</strong>
              <p>
                {{ n.audioinput }} · {{ shortDeviceId(s.inputId) }} · {{ s.inputRate }} Hz · {{ s.inputChannels }} ch ·
                {{ s.inputPeriodFrames }} {{ n.frames }}
              </p>
              <p v-if="!levels">{{ l.idle }}</p>
              <p v-for="(v, i) of levels" :key="i">
                {{ n.signal[i] }} · RMS {{ level(v, 0) }} dBFS · {{ l.peak }} {{ level(v, 2) }} dBFS
              </p>
            </template>
            <p v-else-if="s.mode === 'monitor'" role="alert">{{ n.captureStopped }}</p>
            <div class="lv-line">
              <span>{{ connected ? n.connected : n.reconnecting }}</span>
              <button @click="refresh(true)">{{ n.refresh }}</button>
              <output>{{ n.version }} {{ s.epoch }} / {{ s.revision }} · {{ n.frame }} {{ s.frame }}</output>
              <output v-if="appliedFrame">{{ n.applied }} {{ appliedFrame }}</output>
            </div>
            <button
              data-testid="native-diagnostics"
              :aria-expanded="showDiagnostics"
              @click="showDiagnostics = !showDiagnostics"
            >
              {{ showDiagnostics ? "收起检查" : l.noSound }}
            </button>
            <OutputDiagnostics
              v-if="showDiagnostics && diagnostics"
              :input="diagnostics"
              @recheck="refresh(true)"
            />
          </div>
          <div class="lv-detail-col">
            <h3>{{ n.devices }}</h3>
            <p v-if="!devices.length">{{ n.empty }}</p>
            <p v-for="d in devices" :key="d.kind + d.id" data-testid="native-device">
              {{ n[d.kind] }} · {{ deviceName(d.id, sources.find((item) => item.id === d.id)?.label || d.label) }}
            </p>
            <details>
              <summary>{{ n.capabilities }}</summary>
              <p v-for="(cap, id) in caps" :key="id">
                {{ dictionary.get(String(id))?.name ?? id }} · {{ cap.backend }} · {{ n[cap.authorization] }} ·
                {{ writable(cap) ? cap.range.join(" – ") : cap.reasonCode || n.unsupported }}
              </p>
            </details>
          </div>
        </div>
        <ModelAssist v-if="s.mode !== 'apo'" :snapshot="s" :caps="caps" :disabled="!editable" :edit="edit" />
      </div>
      <div v-else-if="current" class="lv-level__panel lv-level__panel--split">
        <aside class="lv-level__brief">
          <p>{{ current.detailHint }}</p>
          <span class="lv-level__tag" :class="{ 'is-changed': current.changed }">
            {{ current.changed ? "✓ 已调整" : `${current.ids.length} 项可调` }}
          </span>
        </aside>
        <div class="lv-level__controls">
          <p v-if="current.index === 5 && s.mode === 'silence'">{{ n.silentGraph }}</p>
          <ParameterRack
            v-if="current.ids.length"
            :key="`${s.epoch}-${s.revision}-${!!pending}`"
            :ids="current.ids"
            :values="s.params"
            :rate="s.rate"
            :disabled="!editable"
            @edit="edit"
          />
          <p v-else class="lv-level__empty">{{ n.unsupported }}</p>
        </div>
      </div>
    </section>
  </section>
  <details v-else class="native__advanced" open>
    <section class="lv-panel">
      <div v-if="gui" class="lv-line">
        <span>{{ connected ? n.connected : n.reconnecting }}</span>
        <button @click="refresh(true)">{{ n.refresh }}</button>
        <output>{{ n.version }} {{ s.epoch }} / {{ s.revision }} · {{ n.frame }} {{ s.frame }}</output>
        <output v-if="appliedFrame">{{ n.applied }} {{ appliedFrame }}</output>
      </div>
      <p v-if="!s.playback && !s.outputSuppressed" data-testid="native-active-output">
        {{ n.activeOutput }} · {{ activeOutput }}
      </p>
      <p v-if="s.mode === 'silence'">{{ n.noInput }}</p>
      <template v-else-if="s.state === 'running' && s.mode === 'monitor' && s.inputId">
        <strong role="status">{{ s.recording === "off" ? n.capture : n.monitoring }}</strong>
        <p>
          {{ n.audioinput }} · {{ shortDeviceId(s.inputId) }} · {{ s.inputRate }} Hz · {{ s.inputChannels }} ch ·
          {{ s.inputPeriodFrames }} {{ n.frames }}
        </p>
        <p v-if="!levels">{{ l.idle }}</p>
        <p v-for="(v, i) of levels" :key="i">
          {{ n.signal[i] }} · RMS {{ level(v, 0) }} dBFS · {{ l.peak }} {{ level(v, 2) }} dBFS
        </p>
      </template>
      <p v-else-if="s.mode === 'monitor'" role="alert">{{ n.captureStopped }}</p>
      <h2>{{ n.devices }}</h2>
      <p v-if="!devices.length">{{ n.empty }}</p>
      <p v-for="d in devices" :key="d.kind + d.id" data-testid="native-device">
        {{ n[d.kind] }} · {{ deviceName(d.id, sources.find((item) => item.id === d.id)?.label || d.label) }}
      </p>
      <details>
        <summary>{{ n.capabilities }}</summary>
        <p v-for="(cap, id) in caps" :key="id">
          {{ dictionary.get(String(id))?.name ?? id }} · {{ cap.backend }} · {{ n[cap.authorization] }} ·
          {{ writable(cap) ? cap.range.join(" – ") : cap.reasonCode || n.unsupported }}
        </p>
      </details>
      <button
        data-testid="native-diagnostics"
        :aria-expanded="showDiagnostics"
        @click="showDiagnostics = !showDiagnostics"
      >
        {{ l.noSound }}
      </button>
      <OutputDiagnostics v-if="showDiagnostics && diagnostics" :input="diagnostics" @recheck="refresh(true)" />
    </section>
    <ModelAssist v-if="s.mode !== 'apo'" :snapshot="s" :caps="caps" :disabled="!editable" :edit="edit" />
    <template v-if="s.mode !== 'apo'">
      <section v-for="(ids, i) in rows" :key="i" class="lv-panel">
        <h2>{{ n.sections[i] }}</h2>
        <template v-if="i === 5">
          <p>{{ s.mode === "loopback" ? n.quick.mode : n.routes }}</p>
          <p v-if="ids.includes('send2')">{{ n.recordRoute }}</p>
          <p v-if="s.mode === 'silence'">{{ n.silentGraph }}</p>
        </template>
        <ParameterRack
          v-if="ids.length"
          :key="`${s.epoch}-${s.revision}-${!!pending}`"
          :ids="ids"
          :values="s.params"
          :rate="s.rate"
          :disabled="!editable"
          @edit="edit"
        />
        <p v-else>{{ n.unsupported }}</p>
      </section>
    </template>
  </details>
</template>
