<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { transaction, type Capabilities, type NativeSnapshot } from "../../app/live/nativeProtocol";
import { presetForInput, type Patch } from "../../core/live/parameters";
import { presetGoal } from "../../core/live/webListening";
import {
  addSound,
  bookKey,
  choices,
  exportSound,
  importSound,
  matches,
  names,
  openBook,
  renameSound,
  sound,
  strengths,
  type PresetBook,
} from "../../core/live/nativePresetBook";
import { liveText as l } from "../i18n/catalog/live";
import { nativePresetsText as ui } from "../i18n/catalog/nativeControls";
import { nativeText as n } from "../i18n/catalog/native";
import "./web-tuning.css";

const props = defineProps<{
  snapshot: NativeSnapshot;
  caps: Capabilities;
  disabled: boolean;
  beforeManual?: (() => Promise<boolean>) | undefined;
}>();
const emit = defineEmits<{ edit: [patch: Patch] }>();
const t = n.preset;
const locked = computed(() => props.disabled || props.snapshot.emergency);
// 输入增益由用户掌控，音色归属仅比较引擎回读的处理参数。
const current = computed(() => choices.find(({ values }) => matches(props.snapshot.params, values, true)));
const selected = computed(
  () =>
    current.value ??
    choices.find((entry) => entry.key === active.value) ??
    choices.find((entry) => entry.key === "flat:1")!,
);
const bypassed = computed(() => props.snapshot.params.bypass === 1);
const audibleId = computed(() => (bypassed.value ? "flat" : current.value?.id));
const inputBaseline = ref(0);
const book = shallowRef<PresetBook>();
let store: ReturnType<typeof openBook> | undefined;
const active = ref("");
const name = ref("");
const picked = ref("");
const item = computed(() => book.value?.saved.find((entry) => entry.id === picked.value));
const message = ref("");
const failure = ref("");
const json = ref("");
const scope = computed(() =>
  JSON.stringify([props.snapshot.outputId, props.snapshot.channelId, props.snapshot.sessionId, props.snapshot.epoch]),
);
type Target = { key: string; values: Patch };
let pending: (Target & { revision: number }) | undefined;
function label(key: string) {
  const builtin = choices.find((entry) => entry.key === key);
  if (builtin) return [l.presets[builtin.index], builtin.id === "flat" ? "" : l.levels[builtin.level]].join(" ").trim();
  return book.value?.saved.find((entry) => entry.id === key)?.name ?? l.custom;
}
function base(key: string) {
  return (
    choices.find((entry) => entry.key === key)?.values ?? book.value?.saved.find((entry) => entry.id === key)?.values
  );
}
function report(error: unknown) {
  failure.value = error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : ui.invalid;
}
function load() {
  book.value = store = undefined;
  pending = undefined;
  const gain = props.snapshot.params["input.gainDb"] ?? 0;
  inputBaseline.value = current.value?.values["input.gainDb"] === gain ? 0 : gain;
  failure.value = message.value = picked.value = name.value = json.value = "";
  active.value = current.value?.key ?? "custom";
  try {
    const { outputId, channelId, params } = props.snapshot;
    store = openBook(localStorage, bookKey(outputId, channelId));
    const data = store.initial;
    book.value = data;
    const last = data.drafts[data.last] ?? base(data.last);
    if (last && matches(params, last)) active.value = data.last;
    picked.value = data.saved.find((entry) => !entry.deleted)?.id ?? "";
  } catch (error) {
    report(error);
  }
}
watch(scope, load, { immediate: true });
watch(
  () => props.disabled,
  (disabled) => {
    if (!disabled && pending?.revision === props.snapshot.revision) pending = undefined;
  },
);
function update(change: (data: PresetBook) => void, notice = "") {
  try {
    if (!store) throw Error(ui.unavailable);
    book.value = store.update(change);
    failure.value = "";
    message.value = notice;
    return true;
  } catch (error) {
    report(error);
    return false;
  }
}
function remember(key: string, reset = false) {
  const params = props.snapshot.params;
  const original = base(key);
  const unchanged = original && matches(params, original);
  const previous = book.value?.drafts[key];
  if (unchanged && !reset) return true;
  if (previous && matches(params, previous) && book.value?.last === key) return true;
  return update((data) => {
    if (unchanged) delete data.drafts[key];
    else data.drafts[key] = sound(params);
    data.last = key;
  });
}
// 只在修订推进且目标完全吻合后切换归属，忽略帧轮询和原声对比。
watch(
  () => props.snapshot,
  (next, before) => {
    if (
      next.outputId !== before.outputId ||
      next.sessionId !== before.sessionId ||
      next.epoch !== before.epoch ||
      next.revision <= before.revision ||
      next.emergency
    )
      return;
    const request = pending;
    pending = undefined;
    if (request) {
      if (
        next.revision !== request.revision + 1 ||
        !matches(next.params, request.values) ||
        next.params.bypass !== request.values.bypass
      ) {
        active.value = current.value?.key ?? "custom";
        failure.value = ui.mismatch;
        return;
      }
      active.value = request.key;
      // 切回内置配方不删除同名手调草稿，用户随时可以从音效库单独恢复。
      if (store && book.value?.last !== request.key)
        update((data) => {
          data.last = request.key;
        });
    } else if (!matches(next.params, before.params)) {
      if (next.params["input.gainDb"] !== before.params["input.gainDb"]) {
        inputBaseline.value = next.params["input.gainDb"] ?? 0;
        if (matches(next.params, before.params, true)) return;
      }
      // 原声入口必须始终回到中性参数，从原声开始的调整归入自定义草稿。
      if (active.value === "flat:1") active.value = "custom";
      const previous = book.value?.drafts[active.value];
      if (previous && !matches(previous, before.params)) {
        failure.value = ui.conflict;
        return;
      }
      remember(active.value, true);
    }
  },
);
async function submit(key: string, target: Patch, builtin = false) {
  if (locked.value || (props.beforeManual && !(await props.beforeManual()))) return;
  const { params, revision } = props.snapshot;
  failure.value = message.value = "";
  // 只有用户明确选择音效才退出原声对比。所有参数在同一音频块切换，不触碰静音和路由。
  const recipe = choices.find((entry) => entry.key === key);
  const useRecipe = builtin || (recipe && matches(target, recipe.values));
  const values = useRecipe
    ? presetForInput({ ...target, bypass: 0 }, inputBaseline.value)
    : { ...target, bypass: 0, "input.gainDb": Math.min(0, target["input.gainDb"] ?? 0, inputBaseline.value) };
  const changes = Object.entries(values).filter(([id, value]) => params[id] !== value);
  if (!changes.length) {
    message.value = t.unchanged;
    return;
  }
  const patch = Object.fromEntries(changes);
  try {
    transaction(props.snapshot, props.caps, patch, "preset");
  } catch {
    failure.value = t.blocked;
    return;
  }
  // 内置音效不依赖本地存储。并发修改时保留另一窗口的数据，绝不覆盖旧草稿。
  try {
    store?.assertCurrent();
    const previous = book.value?.drafts[active.value];
    if (store && !current.value && !previous) remember(active.value);
  } catch (error) {
    report(error);
    if (!builtin) return;
    store = undefined;
  }
  pending = { key, values, revision };
  emit("edit", patch);
}
function quickPick(id: string, strength: number) {
  const entry = choices.find((item) => item.id === id && (id === "flat" || item.strength === strength));
  if (entry) submit(entry.key, entry.values, true);
}
function pickFromList(event: Event, field: "id" | "strength") {
  const menu = event.target as HTMLSelectElement;
  const { id, strength } = selected.value;
  quickPick(field === "id" ? menu.value : id, field === "strength" ? Number(menu.value) : strength);
  // 提交失败或等待回执时，原生下拉框也保持上一个已确认值。
  menu.value = field === "id" ? (audibleId.value ?? "") : String(strength);
}
function save(kind: "save" | "copy" | "import") {
  let id = "";
  if (
    update((data) => {
      const source = kind === "import" ? importSound(json.value) : kind === "copy" ? item.value : undefined;
      id = addSound(data, name.value.trim() || source?.name || "", source?.values ?? props.snapshot.params);
      if (kind === "save") data.last = id;
    }, ui.saved)
  ) {
    picked.value = id;
    name.value = "";
    if (kind === "save") active.value = id;
  }
}
function toggleDeleted() {
  const selectedItem = item.value;
  if (!selectedItem || (!selectedItem.deleted && !window.confirm(ui.confirmDelete(selectedItem.name)))) return;
  if (
    update(
      (data) => {
        data.saved.find((entry) => entry.id === selectedItem.id)!.deleted = !selectedItem.deleted;
        if (data.last === selectedItem.id) data.last = "";
      },
      selectedItem.deleted ? ui.restored : ui.deleted,
    )
  ) {
    if (active.value === selectedItem.id) active.value = current.value?.key ?? "custom";
  }
}
</script>
<template>
  <section class="lv-panel native-presets" data-testid="native-presets">
    <h2>{{ l.preset }}</h2>
    <p data-testid="native-preset-current">
      {{ t.current }} · {{ bypassed ? l.presets[0] : current ? l.presets[current.index] : l.custom }}
      <span v-if="current && !bypassed" class="lv-sr"
        >· {{ current.id === "flat" ? t.flat : l.levels[current.level] }}</span
      >
    </p>
    <p v-if="snapshot.mode === 'silence'">{{ n.silentGraph }}</p>
    <details>
      <summary>{{ ui.more }}</summary>
      <div class="lv-line">
        <label
          >{{ l.preset }}
          <select
            :value="bypassed ? 'flat' : selected.id"
            :disabled="locked"
            :aria-label="l.preset"
            @change="pickFromList($event, 'id')"
          >
            <option v-for="(id, i) in names" :key="id" :value="id">{{ l.presets[i] }}</option>
          </select>
        </label>
        <label
          >{{ l.strength }}
          <select
            :value="selected.strength"
            :disabled="locked || selected.id === 'flat'"
            :aria-label="l.strength"
            @change="pickFromList($event, 'strength')"
          >
            <option v-for="(strength, i) in strengths" :key="strength" :value="strength">{{ l.levels[i] }}</option>
          </select>
        </label>
      </div>
      <p v-if="selected.id !== 'flat'">{{ presetGoal(selected.id) }}</p>
      <p>{{ t.scope }}</p>
    </details>
    <div class="tone__keys tone__keys--native" role="group" :aria-label="l.preset">
      <button
        v-for="(id, i) in names"
        :key="id"
        class="tone__key"
        :data-testid="`native-preset-quick-${id}`"
        :disabled="locked"
        :aria-pressed="audibleId === id"
        @click="quickPick(id, selected.strength)"
      >
        <i aria-hidden="true" :style="{ backgroundPositionX: `${(i * 100) / (names.length - 1)}%` }" />
        {{ l.presets[i] }}
      </button>
    </div>
    <div v-if="selected.id !== 'flat'" class="lv-line">
      <button
        v-for="(value, i) in strengths"
        :key="value"
        :disabled="locked"
        :aria-pressed="!bypassed && current?.strength === value"
        @click="quickPick(selected.id, value)"
      >
        {{ l.levels[i] }}
      </button>
    </div>
    <p v-if="failure" role="alert">
      {{ failure }} <button @click="load">{{ ui.reload }}</button>
    </p>
    <p v-else-if="message" role="status">{{ message }}</p>
    <details v-if="book">
      <summary>{{ ui.library }}</summary>
      <button
        v-if="book.last && (book.drafts[book.last] || base(book.last))"
        :disabled="locked"
        @click="submit(book.last, book.drafts[book.last] ?? sound(base(book.last)!))"
      >
        {{ ui.last }} · {{ label(book.last) }}
      </button>
      <div class="lv-line">
        <button
          v-for="(values, key) in book.drafts"
          v-show="!book.saved.some((entry) => entry.deleted && entry.id === key)"
          :key="key"
          :disabled="locked"
          @click="submit(key, values)"
        >
          {{ ui.draft }} · {{ label(key) }}
        </button>
      </div>
      <div class="lv-line">
        <input v-model="name" maxlength="48" :aria-label="ui.name" :placeholder="ui.name" />
        <button :disabled="locked" @click="save('save')">{{ ui.saveAs }}</button>
      </div>
      <div v-if="book.saved.length" class="lv-line">
        <select v-model="picked" :aria-label="ui.mine">
          <option v-for="entry in book.saved" :key="entry.id" :value="entry.id">
            {{ entry.name }}{{ entry.deleted ? ui.deletedSuffix : "" }}
          </option>
        </select>
        <template v-if="item && !item.deleted">
          <button :disabled="locked" @click="submit(item.id, item.values)">{{ ui.apply }}</button>
          <button @click="update((data) => renameSound(data, picked, name), ui.renamed)">{{ ui.rename }}</button>
          <button @click="save('copy')">{{ ui.copy }}</button>
          <button @click="json = exportSound(item)">{{ ui.export }}</button>
        </template>
        <button v-if="item" @click="toggleDeleted">{{ item.deleted ? ui.restore : ui.delete }}</button>
      </div>
      <textarea v-model="json" :aria-label="ui.json" maxlength="32768" :placeholder="ui.placeholder" />
      <button @click="save('import')">{{ ui.import }}</button>
    </details>
  </section>
</template>
