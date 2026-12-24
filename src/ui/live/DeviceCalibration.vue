<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { triggerBrowserDownload } from "../../app/download";
import { centers, dictionary, type Patch } from "../../core/live/parameters";
import {
  calibrationBytes,
  calibrationHeadroom,
  calibrationKey,
  calibrationPatch,
  decodeBook,
  editBook,
  emptyBook,
  encodeBook,
  exportCalibration,
  importCalibration,
  type CalibrationAction,
  type CalibrationBook,
} from "../../core/live/calibration";
import { calibrationText as t } from "../i18n/catalog/calibration";

const props = defineProps<{
  outputId: string;
  rate: number;
  disabled: boolean;
  applyCalibration: (values: Patch) => Promise<void>;
}>();
const key = computed(() => calibrationKey(props.outputId));
const book = shallowRef(emptyBook());
const draft = computed(() => book.value.draft);
const current = computed(() => book.value.saved.find((item) => item.name === book.value.selected));
const history = shallowRef<CalibrationBook[]>([]);
const name = ref(""),
  error = ref(""),
  status = ref("");
const blocked = ref(false),
  pending = ref(false),
  confirming = ref(false);
const locked = computed(() => props.disabled || pending.value || blocked.value || !key.value);
const preview = computed(() => {
  try {
    return calibrationHeadroom(draft.value, props.rate);
  } catch {
    return null;
  }
});
const fields = ["pan", "input.gainDb", ...centers[10].map((_, i) => `g10.${i}`)].map((id, index) => {
  const param = dictionary.get(id)!;
  return {
    ...param,
    max: index === 1 ? 0 : param.max,
    label: index === 0 ? t.pan : index === 1 ? t.preamp : `${param.name} (${param.unit})`,
  };
});
let raw: string | null = null;
let epoch = 0;
function clear() {
  confirming.value = false;
  error.value = status.value = "";
}
function reload() {
  epoch++;
  clear();
  pending.value = blocked.value = false;
  history.value = [];
  book.value = emptyBook();
  name.value = "";
  if (!key.value) return;
  try {
    raw = localStorage.getItem(key.value);
    book.value = decodeBook(key.value, raw);
    name.value = draft.value.name;
  } catch {
    blocked.value = true;
    error.value = t.storage;
  }
}
watch([key, () => props.rate], reload, { immediate: true, flush: "sync" });
onBeforeUnmount(() => {
  epoch++;
});

function fail(reason: unknown) {
  error.value = reason instanceof Error ? (t.errors.get(reason.message) ?? t.invalid) : t.invalid;
}
function persist(next: CalibrationBook, undo = false) {
  if (locked.value) return;
  clear();
  try {
    if (localStorage.getItem(key.value) !== raw) {
      blocked.value = true;
      error.value = t.stale;
      return;
    }
    const data = encodeBook(key.value, next);
    const validated = decodeBook(key.value, data);
    localStorage.setItem(key.value, data);
    raw = data;
    history.value = undo ? history.value.slice(1) : [book.value, ...history.value.slice(0, 19)];
    if (undo || validated.draft.name !== draft.value.name) name.value = validated.draft.name;
    book.value = validated;
    status.value = t.updated;
  } catch (reason) {
    if (reason instanceof Error && t.errors.has(reason.message)) fail(reason);
    else error.value = t.write;
  }
}
function edit(action: CalibrationAction) {
  if (locked.value || (action === "delete" && !confirming.value)) return;
  clear();
  try {
    persist(editBook(book.value, action, name.value));
  } catch (reason) {
    fail(reason);
  }
}
function adjust(i: number, value: number) {
  const next = { ...draft.value, bandsDb: [...draft.value.bandsDb] };
  if (i === 0) next.pan = value;
  else if (i === 1) next.preampDb = value;
  else next.bandsDb[i - 2] = value;
  persist({ ...book.value, draft: next });
}
function change(i: number, input: HTMLInputElement) {
  const value = input.valueAsNumber;
  input.value = String([draft.value.pan, draft.value.preampDb, ...draft.value.bandsDb][i]);
  if (!Number.isFinite(value)) {
    clear();
    error.value = t.errors.get("INVALID_PARAM")!;
    return;
  }
  adjust(i, value);
}
async function read(input: HTMLInputElement) {
  const file = input.files?.[0];
  input.value = "";
  if (!file || locked.value) return;
  clear();
  const start = epoch;
  pending.value = true;
  try {
    if (file.size > calibrationBytes) throw Error("TOO_LARGE");
    const data = await file.text();
    if (start !== epoch || props.disabled) return;
    const next = importCalibration(data, props.rate);
    pending.value = false;
    persist({ ...book.value, draft: next });
    if (!error.value) status.value = t.imported;
  } catch (reason) {
    if (start === epoch) fail(reason);
  } finally {
    if (start === epoch) pending.value = false;
  }
}
function download() {
  if (locked.value || !current.value) return;
  clear();
  try {
    const blob = new Blob([exportCalibration(current.value)], { type: "application/json" });
    triggerBrowserDownload(blob, "AudioLens-calibration.json");
  } catch {
    error.value = t.download;
  }
}
async function apply() {
  if (locked.value || !preview.value || draft.value.preampDb > preview.value.suggested) return;
  clear();
  const start = epoch;
  pending.value = true;
  try {
    await props.applyCalibration(calibrationPatch(draft.value, props.rate));
    if (start === epoch) status.value = t.applied;
  } catch {
    if (start === epoch) error.value = t.failed;
  } finally {
    if (start === epoch) pending.value = false;
  }
}
</script>

<template>
  <details class="calibration" data-testid="calibration" @keydown.esc="confirming = false">
    <summary>{{ t.title }}</summary>
    <p v-if="!key">{{ t.unknown }}</p>
    <template v-else>
      <p>{{ t.note }} {{ rate }} Hz</p>
      <p>{{ t.privacy }}</p>
      <fieldset :key="key" :disabled="locked">
        <legend>{{ t.draft }} · {{ draft.name || t.manual }}</legend>
        <details>
          <summary>{{ t.format }}</summary>
          <p>{{ t.schema }}</p>
          <p>{{ centers[10].join(" / ") }} Hz</p>
          <label
            >{{ t.format
            }}<input type="file" accept=".json,application/json" @change="read($event.target as HTMLInputElement)"
          /></label>
        </details>
        <template v-if="draft.measurement">
          <p v-for="(label, field) in t.metadata" :key="field">
            <b>{{ label }}</b> · {{ draft.measurement[field] }}
          </p>
          <details>
            <summary>{{ t.measured }}</summary>
            <p v-for="(hz, i) in centers[10]" :key="hz">
              {{ hz }} Hz · {{ draft.measurement.measuredDb[i] }} / {{ draft.measurement.targetDb[i] }}
            </p>
          </details>
        </template>
        <p v-else>{{ t.manual }}</p>
        <div class="calibration__bands">
          <label v-for="(field, i) in fields" :key="field.id"
            >{{ field.label }}
            <input
              type="number"
              :data-testid="`calibration-${field.id}`"
              :min="field.min"
              :max="field.max"
              :step="field.step"
              :value="[draft.pan, draft.preampDb, ...draft.bandsDb][i]"
              @change="change(i, $event.target as HTMLInputElement)"
            />
          </label>
        </div>
        <template v-if="preview">
          <p>
            {{ t.peak }} {{ preview.peak.toFixed(2) }} dB
            <span v-if="preview.hz">· {{ preview.hz.toFixed(1) }} Hz</span> · {{ t.suggest }} {{ preview.suggested }} dB
          </p>
          <p v-if="draft.preampDb > preview.suggested" role="alert">{{ t.headroom }}</p>
          <div class="lv-line">
            <button
              type="button"
              :disabled="draft.preampDb === preview.suggested"
              @click="adjust(1, preview.suggested)"
            >
              {{ t.adopt }}
            </button>
            <button
              type="button"
              class="lv-primary"
              data-testid="calibration-apply"
              :disabled="locked || draft.preampDb > preview.suggested"
              @click="apply"
            >
              {{ t.apply }}
            </button>
          </div>
        </template>
        <p v-else role="alert">{{ t.rate }}</p>
        <div class="lv-line">
          <button type="button" @click="edit('reset')">{{ t.reset }}</button>
          <button
            type="button"
            data-testid="calibration-undo"
            :disabled="!history.length"
            @click="history[0] && persist(history[0], true)"
          >
            {{ t.undo }}
          </button>
        </div>
        <label v-if="current"
          >{{ t.select }}
          <select
            :value="book.selected"
            @change="persist({ ...book, selected: ($event.target as HTMLSelectElement).value })"
          >
            <option v-for="item in book.saved" :key="item.name" :value="item.name">
              {{ item.name }} · {{ item.measurement?.model || t.manual }}
            </option>
          </select>
        </label>
        <label>{{ t.name }}<input v-model="name" data-testid="calibration-name" maxlength="48" @input="clear" /></label>
        <div class="lv-line">
          <button type="button" data-testid="calibration-save" @click="edit('save')">{{ t.save }}</button>
          <template v-if="current">
            <button type="button" @click="edit('restore')">{{ t.restore }}</button>
            <button type="button" @click="edit('copy')">{{ t.copy }}</button>
            <button type="button" @click="edit('rename')">{{ t.rename }}</button>
            <button type="button" @click="download">{{ t.export }}</button>
            <button v-if="!confirming" type="button" @click="confirming = true">{{ t.delete }}</button>
            <template v-else>
              <button type="button" @click="confirming = false">{{ t.cancel }}</button>
              <button type="button" class="lv-danger" @click="edit('delete')">
                {{ t.confirm }}「{{ book.selected }}」
              </button>
            </template>
          </template>
        </div>
      </fieldset>
      <p v-if="error" role="alert">{{ error }}</p>
      <button v-if="blocked" type="button" :disabled="disabled" @click="reload">{{ t.reload }}</button>
      <p role="status">{{ status }}</p>
    </template>
  </details>
</template>
<style scoped>
.calibration,
fieldset,
label {
  min-width: 0;
  overflow-wrap: anywhere;
}
fieldset {
  margin: 0;
  padding: 8px;
  border: 1px solid var(--edge);
}
.calibration__bands {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 130px), 1fr));
  gap: 8px;
}
label {
  display: grid;
  align-content: end;
  margin-block: 6px;
}
input,
select,
button {
  min-height: 44px;
  max-width: 100%;
  min-width: 0;
}
[role="alert"] {
  color: #ffbfcd;
}
</style>
