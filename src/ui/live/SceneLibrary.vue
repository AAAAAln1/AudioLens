<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from "vue";
import { triggerBrowserDownload } from "../../app/download";
import type { Patch } from "../../core/live/parameters";
import {
  captureScene,
  exportScene,
  importScene,
  parseLibrary,
  planScene,
  sceneBytes,
  sceneLimit,
  type SceneSession,
  type WebScene,
} from "../../core/live/webScene";
import { sceneText as t } from "../i18n/catalog/scene";

const props = defineProps<{
  session: SceneSession;
  disabled: boolean;
  applyScene: (patches: Patch[]) => Promise<void>;
}>();
const key = "audiolens.live.scenes.v1";
const scenes = shallowRef<WebScene[]>([]);
const name = ref(""),
  choice = ref(""),
  status = ref(""),
  error = ref("");
const pending = ref(false),
  confirming = ref(false),
  blocked = ref(false);
const locked = computed(() => props.disabled || pending.value);
const current = computed(() => scenes.value.find((item) => item.name === choice.value));
const ready = computed(() => props.session.rate > 0 && props.session.sources.some(Boolean));
let raw: string | null = null;
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
});

function message(reason: unknown, fallback: string) {
  const codes = new Map([
    ["UNSUPPORTED", t.version],
    ["INVALID_PARAM", t.params],
    ["INVALID_NAME", t.invalidName],
    ["INVALID_SCENE", t.invalid],
    ["TOO_LARGE", t.size],
    ["REVISION_CONFLICT", t.conflict],
  ]);
  return reason instanceof Error ? (codes.get(reason.message) ?? fallback) : fallback;
}
const preview = computed(() => {
  if (!current.value || !ready.value) return null;
  try {
    return planScene(current.value, props.session);
  } catch {
    return null;
  }
});
function reset() {
  confirming.value = false;
  error.value = status.value = "";
}
function reload() {
  reset();
  try {
    raw = localStorage.getItem(key);
    scenes.value = parseLibrary(raw);
    choice.value = scenes.value[0]?.name ?? "";
    blocked.value = false;
  } catch {
    blocked.value = true;
  }
}
reload();

function persist(next: WebScene[], success: string) {
  try {
    if (localStorage.getItem(key) !== raw) {
      error.value = t.stale;
      return;
    }
    const data = JSON.stringify(next);
    localStorage.setItem(key, data);
    raw = data;
    scenes.value = next;
    choice.value = next[0]?.name ?? "";
    status.value = success;
  } catch {
    error.value = t.write;
  }
}
function insert(scene: WebScene, imported: boolean) {
  if (scenes.value.length >= sceneLimit) {
    error.value = t.full;
    return;
  }
  const names = new Set(scenes.value.map((item) => item.name));
  if (names.has(scene.name) && !imported) {
    error.value = t.duplicate;
    return;
  }
  let label = scene.name;
  for (let i = 2; names.has(label); i++) label = `${scene.name.slice(0, 42)} (${i})`;
  persist([{ ...scene, name: label }, ...scenes.value], imported ? t.imported : t.saved);
}
function saveOnEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  save();
}
function save() {
  if (locked.value || blocked.value || !ready.value) return;
  reset();
  try {
    insert(captureScene(props.session, name.value), false);
    if (!error.value) name.value = "";
  } catch (reason) {
    error.value = message(reason, t.invalid);
  }
}
function remove() {
  if (!current.value || locked.value || blocked.value || !confirming.value) return;
  reset();
  persist(
    scenes.value.filter((item) => item !== current.value),
    t.removed,
  );
}
async function read(event: Event) {
  const field = event.target as HTMLInputElement;
  const file = field.files?.[0];
  field.value = "";
  if (!file || locked.value || blocked.value) return;
  reset();
  pending.value = true;
  status.value = t.reading;
  try {
    if (file.size > sceneBytes) throw Error("TOO_LARGE");
    const scene = importScene(await file.text());
    if (!disposed) insert(scene, true);
  } catch (reason) {
    error.value = message(reason, t.invalid);
  } finally {
    if (error.value) status.value = "";
    pending.value = false;
  }
}
function download() {
  if (!current.value || locked.value) return;
  reset();
  try {
    triggerBrowserDownload(
      new Blob([exportScene(current.value)], { type: "application/json" }),
      "AudioLens-scene.json",
    );
    status.value = t.exported;
  } catch {
    error.value = t.download;
  }
}
async function recall() {
  if (locked.value || !current.value || !ready.value) return;
  reset();
  pending.value = true;
  status.value = t.waiting;
  try {
    // 点击时重新核对实际轨道，避免使用预览后已结束的共享源。
    const plan = planScene(current.value, props.session);
    const muted = plan.missingOutput ? [0, 1, 2, 3] : plan.missingInputs;
    await props.applyScene(plan.patches);
    status.value = t.applied + (muted.length ? `${t.protected} ${muted.map((i) => i + 1).join("、")}` : "");
  } catch (reason) {
    status.value = "";
    error.value = message(reason, t.failed);
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <details class="scene-library" data-testid="scene-library" @keydown.esc="confirming = false">
    <summary>{{ t.title }} · {{ scenes.length }} / {{ sceneLimit }}</summary>
    <p>{{ t.note }}{{ t.safety }}</p>
    <p>{{ t.privacy }}</p>
    <p v-if="!ready">{{ t.inactive }}</p>
    <p v-if="blocked" role="alert">{{ t.storage }}</p>
    <div class="lv-line">
      <label
        >{{ t.name
        }}<input
          v-model="name"
          data-testid="scene-name"
          maxlength="48"
          :disabled="locked || blocked"
          @keydown.enter="saveOnEnter"
      /></label>
      <button type="button" data-testid="scene-save" :disabled="locked || blocked || !ready" @click="save">
        {{ t.save }}
      </button>
      <label
        >{{ t.import
        }}<input
          data-testid="scene-import"
          type="file"
          accept=".json,application/json"
          :disabled="locked || blocked"
          @change="read"
      /></label>
      <button v-if="blocked || error === t.stale" type="button" :disabled="locked" @click="reload">
        {{ t.reload }}
      </button>
    </div>
    <p v-if="!scenes.length && !blocked">{{ t.empty }}</p>
    <template v-if="current">
      <label
        >{{ t.choose }}
        <select v-model="choice" data-testid="scene-select" :disabled="locked" @change="reset">
          <option v-for="item of scenes" :key="item.name" :value="item.name">{{ item.name }}</option>
        </select>
      </label>
      <p>{{ current.rate }} Hz · {{ t.selected }}{{ t.channel }} {{ current.selected + 1 }} · {{ t.sends }}</p>
      <ul class="scene-library__channels">
        <li v-for="({ input, params }, i) of current.channels" :key="i">
          <b>{{ i + 1 }} · {{ input ? t.sources[input.kind] : t.unused }}</b>
          {{ params.level }} dB {{ params.mute ? t.mute : "" }} {{ params.solo ? t.solo : "" }} <br />{{
            params.pre ? t.pre : t.post
          }}
          · {{ params.send0 }} / {{ params.send1 }} / {{ params.send2 }}
          <strong v-if="preview?.missingInputs.includes(i)">{{ t.remap }}</strong>
        </li>
      </ul>
      <p v-if="ready && !preview" role="alert">{{ t.params }}</p>
      <p v-if="preview?.missingOutput" role="alert">{{ t.output }}</p>
      <p v-if="preview?.missingInputs.length" role="alert">{{ t.help }}</p>
      <div class="lv-line">
        <button
          type="button"
          class="lv-primary"
          data-testid="scene-recall"
          :disabled="locked || !preview"
          @click="recall"
        >
          {{ t.recall }}
        </button>
        <button type="button" data-testid="scene-export" :disabled="locked" @click="download">{{ t.export }}</button>
        <button v-if="!confirming" type="button" :disabled="locked || blocked" @click="confirming = true">
          {{ t.remove }}
        </button>
        <template v-else>
          <button type="button" :disabled="locked" @click="confirming = false">{{ t.cancel }}</button>
          <button type="button" class="lv-danger" :disabled="locked" @click="remove">
            {{ t.confirm }}「{{ choice }}」
          </button>
        </template>
      </div>
    </template>
    <p v-if="error" role="alert">{{ error }}</p>
    <p role="status">{{ status }}</p>
  </details>
</template>
<style scoped>
.scene-library {
  min-width: 0;
  overflow-wrap: anywhere;
}
.scene-library label {
  margin-block: 6px;
}
.scene-library__channels {
  list-style: none;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 190px), 1fr));
  gap: 8px;
  padding: 0;
  font-variant-numeric: tabular-nums;
}
.scene-library__channels li {
  padding: 10px;
  border: 1px solid var(--edge);
  border-radius: 6px;
}
.scene-library__channels b,
.scene-library strong {
  display: block;
  color: var(--accent);
}
.scene-library [role="alert"] {
  color: #ffbfcd;
}
</style>
