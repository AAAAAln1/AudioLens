<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { centers, layoutOf, filters, frequencies, response, maxHz, type Patch } from "../../core/live/parameters";
import ParameterRack from "./ParameterRack.vue";
import { liveText as l } from "../i18n/catalog/live";
import { eqDraftText as t } from "../i18n/catalog/eqDraft";
import {
  difference,
  editEq,
  initialEq,
  previewEq,
  restoreSource,
  sameEq,
  targetEdited,
  type EqState,
} from "../../core/live/eqDraft";
import { eqKey, openEqBook, type EqBook } from "../../core/live/eqDraftStore";
const props = defineProps<{
  params: Patch;
  rate: number;
  disabled: boolean;
  channel: number;
  outputId?: string;
  presetId?: string;
  presetVersion?: string | number;
}>();
const emit = defineEmits<{ edit: [p: Patch] }>();
const binding = computed(() => {
  const { outputId, channel, presetId, presetVersion } = props;
  if (outputId === undefined || !presetId || presetVersion === undefined) return "";
  try {
    return eqKey({ outputId, channel, presetId, presetVersion });
  } catch {
    return "";
  }
});
const book = shallowRef<EqBook>({ saved: null, draft: null });
let store: ReturnType<typeof openEqBook> | undefined;
// 配额不足时，换通道再回来仍可重试原写入，不复用其他绑定的快照。
const unwritten = new Map<string, { book: EqBook; store: ReturnType<typeof openEqBook> }>();
const issue = ref("");
const detached = computed(() => !!book.value.draft && !sameEq(props.params, book.value.draft.current));
const state = computed(() => {
  for (const entry of [book.value.draft, book.value.saved])
    if (entry && sameEq(entry.current, props.params)) return entry;
  return initialEq(props.params);
});
const changed = computed(() => targetEdited(state.value));
type Preview = Extract<ReturnType<typeof previewEq>, { kind: "preview" }>;
const preview = shallowRef<Preview | null>(null),
  warning = ref(false);
const drag = ref<{ id: string; pointer: number; db: number } | null>(null);
const pending = shallowRef<{ next: EqState; book: EqBook } | null>(null);
const blocked = computed(() => props.disabled || !!pending.value);
const locked = computed(() => blocked.value || detached.value || !!preview.value);
function cancel() {
  preview.value?.cancel();
  preview.value = null;
  warning.value = false;
  drag.value = null;
}
function load() {
  cancel();
  pending.value = null;
  store = undefined;
  book.value = { saved: null, draft: null };
  issue.value = "";
  if (!binding.value) {
    issue.value = t.missing;
    return;
  }
  const buffered = unwritten.get(binding.value);
  if (buffered) {
    store = buffered.store;
    book.value = buffered.book;
    issue.value = t.storage;
    return;
  }
  try {
    store = openEqBook(window.localStorage, binding.value);
    book.value = store.book;
  } catch {
    issue.value = t.invalid;
  }
}
function persist(next: EqBook) {
  book.value = next;
  if (!store) return;
  try {
    store.write(next);
    unwritten.delete(binding.value);
    issue.value = "";
  } catch {
    unwritten.set(binding.value, { book: next, store });
    issue.value = t.storage;
  }
}
watch([binding, () => props.channel], load, { immediate: true });
watch(
  () => props.rate,
  () => {
    cancel();
    pending.value = null;
  },
);
watch(
  [() => props.params, () => props.disabled],
  () => {
    cancel();
    const request = pending.value;
    if (!request) return;
    // 父层可能拒绝预衰减或事务失败。仅在图示参数回读一致时替换快照。
    if (sameEq(props.params, request.next.current)) {
      pending.value = null;
      persist(request.book);
    } else if (!props.disabled) pending.value = null;
  },
  { deep: true },
);
function apply(next: EqState, nextBook: EqBook = { ...book.value, draft: next }) {
  if (blocked.value) return;
  cancel();
  const patch = difference(props.params, next.current);
  if (!Object.keys(patch).length) {
    persist(nextBook);
    return;
  }
  pending.value = { next, book: nextBook };
  emit("edit", patch);
}
function edit(p: Patch) {
  if (!locked.value) apply(editEq(state.value, p));
}
function discard() {
  const clean = { ...book.value, draft: null };
  if (detached.value) persist(clean);
  else apply(clean.saved ?? initialEq(), clean);
}
function switchLayout() {
  if (locked.value) return;
  const result = previewEq(state.value, props.rate);
  if (result.kind === "restore") apply(result.next);
  else preview.value = result;
}
function commit() {
  if (!preview.value || blocked.value) return;
  const next = preview.value.confirm(props.params, props.rate);
  if (!next) warning.value = true;
  else apply(next);
}
const n = computed(() => layoutOf(props.params));
const excluded = computed(() => centers[n.value].filter((f) => f > maxHz(props.rate)));
const x = (f: number) => 12 + (Math.log(f / 20) * 576) / Math.log(maxHz(props.rate) / 20);
const points = computed(() =>
  centers[n.value].flatMap((hz, i) => (hz <= maxHz(props.rate) ? [{ id: `g${n.value}.${i}`, hz }] : [])),
);
const display = computed(() => (drag.value ? { ...props.params, [drag.value.id]: drag.value.db } : props.params));
const curve = computed(() => {
  const hz = frequencies(props.rate);
  const sample = (p: Patch) => {
    const band = filters(p, props.rate);
    return hz.map((f) => response(band, f, props.rate));
  };
  const y = sample(display.value);
  const target = preview.value ? sample({ ...props.params, ...preview.value.converted }) : [];
  const line = (values: number[]) => values.map((v, i) => `${x(hz[i]!)},${70 - v * 3}`).join(" ");
  return {
    points: line(y),
    target: line(target),
    peak: Math.max(...y),
  };
});
function start(e: PointerEvent, id: string) {
  if (locked.value || drag.value || e.button !== 0) return;
  (e.currentTarget as SVGCircleElement).setPointerCapture(e.pointerId);
  drag.value = { id, pointer: e.pointerId, db: props.params[id]! };
}
function move(e: PointerEvent) {
  if (!drag.value || drag.value.pointer !== e.pointerId) return;
  const matrix = (e.currentTarget as SVGSVGElement).getScreenCTM();
  if (!matrix) return;
  const { y } = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
  if (Number.isFinite(y)) drag.value.db = Math.min(12, Math.max(-12, Math.round(((70 - y) * 10) / 3) / 10));
}
function finish(e: PointerEvent) {
  if (!drag.value || drag.value.pointer !== e.pointerId) return;
  const { id, db } = drag.value;
  drag.value = null;
  if (props.params[id] !== db) edit({ [id]: db });
}
</script>
<template>
  <section>
    <h3>{{ l.eq }} · {{ n }}{{ l.bands }}</h3>
    <svg
      class="lv-curve"
      viewBox="0 0 600 140"
      role="img"
      :aria-label="l.headroom + curve.peak.toFixed(1) + 'dB'"
      @pointermove="move"
      @pointerup="finish"
      @pointercancel="drag = null"
      @lostpointercapture="drag = null"
    >
      <path stroke="#2d4867" d="M0 34H600M0 70H600M0 106H600M140 0V140M340 0V140M540 0V140" />
      <polyline fill="none" stroke="var(--lv-cyan)" stroke-width="2" :points="curve.points" />
      <polyline
        v-if="preview"
        fill="none"
        stroke="var(--lv-sun)"
        stroke-width="2"
        stroke-dasharray="5 4"
        :points="curve.target"
      />
      <circle
        v-for="{ id, hz } in points"
        :key="id"
        :cx="x(hz)"
        :cy="70 - display[id]! * 3"
        r="6"
        class="eq-draft__point"
        :class="{ 'eq-draft__point--locked': locked }"
        @pointerdown="start($event, id)"
      >
        <title>{{ hz }} Hz · {{ display[id] }} dB</title>
      </circle>
    </svg>
    <p>20 Hz · {{ l.headroom }} {{ curve.peak.toFixed(2) }} dB · {{ maxHz(rate) }} Hz</p>
    <p>{{ t.drag }}</p>
    <p v-if="excluded.length">{{ excluded.join(", ") }} {{ t.limit }}</p>
    <p v-if="outputId === ''">{{ t.defaultOutput }}</p>
    <p v-if="issue" role="alert">
      {{ issue }}
      <button v-if="issue === t.storage" :disabled="blocked" @click="persist(book)">{{ t.retry }}</button>
      <button v-if="issue === t.invalid" :disabled="blocked || !!book.draft" @click="load">{{ t.reload }}</button>
    </p>
    <p v-if="book.draft" role="status">{{ detached ? t.detached : t.dirty }}</p>
    <p v-else-if="book.saved && !issue" role="status">{{ t.saved }}</p>
    <div class="lv-line">
      <button v-if="detached && book.draft" :disabled="blocked" @click="apply(book.draft)">{{ t.resume }}</button>
      <button v-if="book.draft" :disabled="blocked || !!preview" @click="discard">{{ t.discard }}</button>
      <button :disabled="locked || !!issue" @click="persist({ saved: state, draft: null })">{{ t.save }}</button>
      <button
        :disabled="locked || !book.saved"
        @click="book.saved && apply(book.saved, { saved: book.saved, draft: null })"
      >
        {{ t.last }}
      </button>
      <button :disabled="locked" @click="apply(initialEq())">{{ t.factory }}</button>
    </div>
    <div class="lv-line">
      <button :disabled="locked" @click="switchLayout">{{ l.eqMode }} {{ n === 10 ? 31 : 10 }} {{ l.bands }}</button>
      <button v-if="changed" :disabled="blocked || detached" @click="apply(restoreSource(state))">
        {{ l.recover }}
      </button>
    </div>
    <div v-if="preview" class="lv-note" role="status">
      <p>
        {{ l.maxError }} {{ preview.max.toFixed(2) }} dB @ {{ preview.at.toFixed(1) }} Hz · {{ l.errorRms }}
        {{ preview.rms.toFixed(2) }} dB
      </p>
      <p v-if="warning">{{ l.warn }}</p>
      <p v-if="changed">{{ t.alternate }}</p>
      <button :disabled="blocked" @click="commit">{{ warning ? t.confirm : changed ? l.keep : l.switch }}</button>
      <button @click="cancel">{{ l.cancel }}</button>
    </div>
    <ParameterRack
      :disabled="locked"
      :ids="['eqOff', ...points.map((p) => p.id)]"
      :values="display"
      :rate="rate"
      @edit="edit"
    />
    <h3>{{ l.peq }}</h3>
    <ParameterRack :disabled="disabled" :ids="['peOff']" :values="params" :rate="rate" @edit="emit('edit', $event)" />
    <details v-for="i in 8" :key="i">
      <summary>{{ l.peq }} {{ i }} · {{ params[`p${i - 1}.hz`] }} Hz</summary>
      <ParameterRack
        :disabled="disabled"
        :ids="['on', 'type', 'hz', 'q', 'db'].map((k) => `p${i - 1}.${k}`)"
        :values="params"
        :rate="rate"
        @edit="emit('edit', $event)"
      />
    </details>
  </section>
</template>
<style scoped>
.eq-draft__point {
  cursor: ns-resize;
  touch-action: none;
  fill: var(--lv-cyan);
  stroke: #061428;
  stroke-width: 2;
}
.eq-draft__point--locked {
  pointer-events: none;
  opacity: 0.6;
}
</style>
