<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import type { equalizerGesture } from "../../app/live/equalizerGesture";
import { transaction, type Capabilities, type NativeSnapshot } from "../../app/live/nativeProtocol";
import { bands, control, flatPatch } from "../../app/live/systemEqualizer";
import type { Patch } from "../../core/live/parameters";
import { tuningControlsText as tc } from "../i18n/catalog/tuningControls";
import { systemEqualizerText as t } from "../i18n/catalog/systemEqualizer";

const props = defineProps<{
  snapshot: NativeSnapshot;
  caps: Capabilities;
  disabled: boolean;
  tone?: Patch | undefined;
  gesture?: ReturnType<typeof equalizerGesture>;
}>();
const emit = defineEmits<{ edit: [patch: Patch]; dismiss: [] }>();
const locked = computed(() => props.disabled || props.snapshot.emergency);
const silent = computed(() => props.snapshot.outputSuppressed || props.snapshot.playback?.outputSuppressed);
const inactive = computed(() => {
  const { params, mode, playback } = props.snapshot;
  if (params.mute === 1) return t.muted;
  if (params.send0 === 0) return t.noSend;
  if (mode === "playback" && playback?.state !== "playing") return t.paused;
  return "";
});
const live = computed(
  () => props.snapshot.state === "running" && props.snapshot.mode !== "silence" && !props.snapshot.emergency,
);
const compare = computed(() => live.value && !silent.value && !inactive.value);
const restore = computed(() => {
  if (!props.tone || props.snapshot.mode === "monitor") return;
  const patch = Object.fromEntries(
    Object.entries(props.tone).filter(([id, value]) => props.snapshot.params[id] !== value),
  );
  if (!Object.keys(patch).length) return { status: "same" } as const;
  try {
    transaction(props.snapshot, props.caps, patch, "restore-eq");
    return { status: "ready", patch } as const;
  } catch {
    return { status: "blocked" } as const;
  }
});
// 只在快照回读一致时撤下恢复按钮，旧请求失败后允许用户自行重试。
watch(
  () => restore.value?.status,
  (status, previous) => {
    if (status === "same" && previous === "ready") emit("dismiss");
  },
);
const layout = computed(() => props.snapshot.params.graphic31);
const flat = computed(() => flatPatch(props.snapshot, props.caps));
// 只在十段全平时提供衰减示例，避免覆盖已有曲线。和手拖共用一次参数事务，归零即可撤销。
const cut = computed(() => {
  const { mode, params, recording } = props.snapshot;
  if (
    !live.value ||
    inactive.value ||
    mode === "monitor" ||
    recording !== "off" ||
    restore.value?.status === "ready" ||
    params.bypass !== 0 ||
    params.eqOff !== 0 ||
    layout.value !== 0 ||
    !bands.every(({ id }) => params[id] === 0)
  )
    return undefined;
  const patch = Object.fromEntries(bands.slice(5).map(({ id }) => [id, -12]));
  try {
    transaction(props.snapshot, props.caps, patch, "cut-eq");
    return patch;
  } catch {
    return undefined;
  }
});
const local = ref<{ id: string; value: number }>();
const draft = computed(() => props.gesture?.position.value ?? local.value);
const dragging = computed(() => props.gesture?.held.value);
const switches = ["bypass", "eqOff"] as const;
const quick = Object.entries(t.quick).map(([id, label]) => ({ id, label }));
const keys = ["ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft", "PageUp", "PageDown", "Home", "End"];

function field(id: string) {
  const c = control(props.snapshot, props.caps, id);
  const blocked = dragging.value ? draft.value?.id !== id : locked.value;
  const disabled = blocked || !c.editable || (id.startsWith("g10.") && layout.value !== 0);
  return { ...c, disabled };
}
type Field = ReturnType<typeof field>;
function signed(value: number, unit = "dB") {
  return `${value > 0 && unit === "dB" ? "+" : ""}${value}`;
}
function slider({ id, label }: { id: string; label: string }) {
  const c = field(id);
  const value = draft.value?.id === id ? draft.value.value : c.value;
  const text = value === undefined ? t.unknown : signed(value, c.unit);
  const name = id.startsWith("g10.") ? `${c.name} ${t.band}` : label;
  const range = `${signed(c.min, c.unit)} ～ ${signed(c.max, c.unit)} ${c.unit}`;
  const progress = value === undefined || c.max <= c.min ? 0 : ((value - c.min) / (c.max - c.min)) * 100;
  return { ...c, label, name, text, value, range, progress };
}
const groups = computed(() => [bands.map(slider), quick.map(slider)]);
const toggles = computed(() =>
  switches.map((id) => {
    const c = field(id);
    const comparing = compare.value && id === "bypass" && c.value !== undefined;
    return { ...c, comparing, label: comparing ? (c.value ? t.compareWet : t.compareDry) : t[id] };
  }),
);

// 取消或冲突后，同一次按住产生的后续 input 不得重新开启手势。
let discardInput = false;
watch(
  () => props.gesture?.interrupted.value,
  (failed) => {
    if (failed) discardInput = true;
  },
);
function cancel() {
  if (dragging.value) discardInput = true;
  local.value = undefined;
  props.gesture?.finish(true);
}
onBeforeUnmount(cancel);
// 帧号、修订号和其他参数刷新不打断手势。会话或权限改变时丢弃预览。
watch([() => props.snapshot.sessionId, () => props.snapshot.epoch, () => props.snapshot.channelId], cancel);
watch(
  () => draft.value && field(draft.value.id).disabled,
  (blocked) => {
    if (blocked) cancel();
  },
);

function send(patch?: Patch) {
  if (!patch || locked.value) return;
  try {
    transaction(props.snapshot, props.caps, patch, "equalizer");
  } catch {
    return;
  }
  emit("edit", patch);
}
function apply(id: string, value: number) {
  const c = field(id);
  if (!c.disabled && c.value !== value) send({ [id]: value });
}
function input(c: Field, element: HTMLInputElement) {
  if (discardInput && c.value !== undefined) element.valueAsNumber = c.value;
  else preview(c, element.valueAsNumber);
}
function preview(c: Field, value: number) {
  if (discardInput || c.disabled || !Number.isFinite(value)) return;
  const next = Number(Math.max(c.min, Math.min(c.max, value)).toFixed(1));
  if (props.gesture) props.gesture.preview(c.id, next);
  else local.value = { id: c.id, value: next };
}
function finish(id: string) {
  if (draft.value?.id !== id) return;
  if (props.gesture) return props.gesture.finish();
  const { value } = draft.value;
  // 提交后立即回读权威值，只有宿主确认后的快照能改变显示。
  cancel();
  apply(id, value);
}
function keydown(event: KeyboardEvent, c: Field) {
  if (event.key === "Escape") return cancel();
  if (!keys.includes(event.key) || c.value === undefined) return;
  event.preventDefault();
  if (!event.repeat) discardInput = false;
  const step = event.key.startsWith("Page") ? c.step * 10 : c.step;
  const delta = ["ArrowUp", "ArrowRight", "PageUp"].includes(event.key) ? step : -step;
  preview(c, event.key === "Home" ? c.min : event.key === "End" ? c.max : c.value + delta);
}

// 在统一的 ±12 dB 刻度上定位受限滑轨，保留两端各 9px 的滑块半径。
function rail(c: Field) {
  const min = c.editable ? c.min : -12;
  const max = c.editable ? c.max : 12;
  const value = c.value ?? 0;
  // 紧凑刻度：每 dB 4px（总高 114px），让主面板和进阶地图能同屏放下。
  return {
    "--size": `${(max - min) * 4 + 18}px`,
    "--offset": `${-(min + max) * 2}px`,
    "--gain": `${Math.abs(value) * 4}px`,
    "--start": `${57 - Math.max(0, value) * 4}px`,
  };
}
</script>

<template>
  <section class="lv-panel eq" data-testid="system-equalizer" :aria-label="t.title">
    <div v-if="restore" class="lv-note" data-testid="system-eq-restore">
      <p v-if="restore.status === 'blocked'" role="alert">{{ t.restoreBlocked }}</p>
      <p v-else-if="restore.status === 'same'">{{ t.same }}</p>
      <p v-else>{{ t.restoreHint }}</p>
      <div class="lv-line">
        <button
          v-if="restore.status === 'ready'"
          class="lv-primary"
          data-testid="system-eq-restore-apply"
          :disabled="locked"
          @click="send(restore.patch)"
        >
          {{ t.restore }}
        </button>
        <button data-testid="system-eq-restore-dismiss" :disabled="locked" @click="emit('dismiss')">
          {{ t.discard }}
        </button>
      </div>
    </div>
    <p v-if="silent" class="lv-note" data-testid="system-eq-silent">{{ t.silent }}</p>
    <p v-else-if="live && inactive" class="lv-note" data-testid="system-eq-inactive">{{ inactive }}</p>
    <div v-else-if="compare" class="eq__compare" data-testid="system-eq-audible">
      <strong>{{ snapshot.params.bypass ? t.dryPath : t.wetPath }}</strong>
      <span class="lv-sr">{{ cut ? t.flatHint : t.testing }}</span>
      <span v-if="snapshot.micId" class="lv-sr">{{ t.mix }}</span>
    </div>
    <header>
      <h2>{{ t.title }}</h2>
      <button v-if="gesture" class="eq__util" data-testid="system-eq-undo" :disabled="!gesture.canUndo.value" @click="gesture.undo()">
        {{ tc.undo }}
      </button>
      <button
        v-for="c in toggles"
        :key="c.id"
        :data-testid="`system-eq-${c.id}`"
        :class="{ 'lv-primary': c.comparing, eq__util: !c.comparing }"
        v-bind="c.comparing ? {} : { role: 'switch', 'aria-checked': c.value === 1 }"
        :aria-label="c.label"
        :disabled="c.disabled"
        @click="apply(c.id, c.value === 1 ? 0 : 1)"
      >
        <i v-if="c.comparing" class="eq__ab" aria-hidden="true">A/B</i>
        {{ c.label
        }}<template v-if="!c.comparing"
          >
· {{ c.value === undefined ? t.unknown : (c.id === "eqOff" ? !c.value : c.value) ? t.on : t.off }}
</template
        >
      </button>
      <button v-if="cut" class="eq__util eq__demo" data-testid="system-eq-cut" :disabled="locked" @click="send(cut)">{{ t.cut }}</button>
      <button class="eq__util" data-testid="system-eq-flat" :disabled="locked || !flat" @click="send(flat)">{{ t.flat }}</button>
    </header>
    <p v-if="gesture?.interrupted.value" role="alert">{{ tc.interrupted }}</p>
    <p v-if="layout !== 0">{{ layout === 1 ? t.inactive : t.missing }}</p>
    <p v-if="snapshot.params.bypass || snapshot.params.eqOff">{{ snapshot.params.bypass ? t.dry : t.dryEq }}</p>
    <div v-for="(rows, index) in groups" :key="index" :class="index ? 'quick' : 'bands'">
      <div v-if="!index" class="scale" aria-hidden="true">
        <b>dB</b>
        <div>
          <span v-for="tick in [12, 6, 0, -6, -12]" :key="tick">{{ signed(tick) }}</span>
        </div>
        <b>Hz</b>
      </div>
      <div v-for="c in rows" :key="c.id" class="cell" :class="{ active: draft?.id === c.id }">
        <span>{{ c.label }}</span>
        <div class="rail" :style="index ? undefined : rail(c)" :title="c.range">
          <input
            v-if="c.value !== undefined"
            type="range"
            :style="index ? { '--position': `${c.progress}%` } : undefined"
            :data-testid="`system-eq-${c.id}`"
            :min="c.editable ? c.min : index ? Math.min(c.min, c.value) : -12"
            :max="c.editable ? c.max : index ? Math.max(c.max, c.value) : 12"
            :step="c.step"
            :value="c.value"
            :disabled="c.disabled"
            :aria-label="c.name"
            :aria-orientation="index ? 'horizontal' : 'vertical'"
            :aria-valuetext="`${c.text} ${c.unit}`"
            @pointerdown="discardInput = false"
            @input="input(c, $event.target as HTMLInputElement)"
            @change="finish(c.id)"
            @pointerup="finish(c.id)"
            @pointercancel="cancel"
            @blur="finish(c.id)"
            @keydown="keydown($event, c)"
            @keyup="keys.includes($event.key) && finish(c.id)"
          />
        </div>
        <button
          class="value"
          :disabled="c.disabled || c.default < c.min || c.default > c.max"
          :aria-label="`${t.reset} ${c.name} · ${c.default} ${c.unit}`"
          :title="`${t.reset} · ${c.range}`"
          @click="apply(c.id, c.default)"
        >
          {{ c.value === undefined ? "—" : c.text }}<small v-if="index"> {{ c.unit }}</small>
        </button>
      </div>
    </div>
    <p>
      {{ t.help
      }}<strong v-if="draft">
        · {{ t.preview }} {{ field(draft.id).name }} {{ signed(draft.value, field(draft.id).unit) }}
        {{ field(draft.id).unit }}</strong
      >
    </p>
  </section>
</template>

<style scoped src="./system-equalizer.css"></style>
