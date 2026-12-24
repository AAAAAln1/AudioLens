<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { loadSounds, removeSound, saveSound, type WebSound } from "../../core/live/webSoundBook";
import type { Patch } from "../../core/live/parameters";
import { liveText as l } from "../i18n/catalog/live";
import { webText as w } from "./webText";

const props = defineProps<{ params: Patch; disabled: boolean; canRestore: boolean }>();
const emit = defineEmits<{ apply: [patch: Patch]; restore: [] }>();
const sounds = ref<WebSound[]>([]);
const name = ref("");
const selected = ref("");
const status = ref("");
const issue = ref("");
const current = computed(() => sounds.value.find((item) => item.id === selected.value));

function message(error: unknown) {
  const code = error instanceof Error ? error.message : "";
  if (code === "INVALID_NAME") return w.nameInvalid;
  if (code === "STORAGE_FULL") return w.storeFull;
  if (code === "UNSUPPORTED" || code === "INCOMPLETE_SESSION") return w.storeInvalid;
  return w.storeFailed;
}
function reload() {
  try {
    sounds.value = loadSounds(window.localStorage);
    if (!sounds.value.some((item) => item.id === selected.value)) selected.value = sounds.value[0]?.id ?? "";
    issue.value = "";
  } catch (error) {
    // 损坏或旧版本记录原样保留，不覆盖。
    sounds.value = [];
    selected.value = "";
    issue.value = message(error);
  }
}
reload();
watch(
  () => props.disabled,
  (disabled) => {
    if (!disabled) status.value = "";
  },
);
function save() {
  if (props.disabled) return;
  status.value = issue.value = "";
  try {
    const result = saveSound(window.localStorage, name.value, props.params, l.presets);
    sounds.value = result.sounds;
    selected.value = result.sound.id;
    name.value = "";
    status.value = w.saved;
  } catch (error) {
    issue.value = message(error);
  }
}
function remove() {
  if (props.disabled || !current.value) return;
  status.value = issue.value = "";
  try {
    sounds.value = removeSound(window.localStorage, current.value.id);
    selected.value = sounds.value[0]?.id ?? "";
    status.value = w.removed;
  } catch (error) {
    issue.value = message(error);
  }
}
function apply() {
  if (props.disabled || !current.value) return;
  emit("apply", current.value.patch);
}
</script>

<template>
  <section class="web-soundbook" data-testid="web-soundbook" :aria-label="w.soundBook">
    <div class="lv-line">
      <label>
        {{ w.soundName }}
        <input
          v-model="name"
          type="text"
          maxlength="24"
          :placeholder="w.soundNamePlaceholder"
          :aria-label="w.soundName"
          :disabled="disabled"
          data-testid="web-sound-name"
          @keydown.enter.prevent="save"
        />
      </label>
      <button type="button" :disabled="disabled || !name.trim()" data-testid="web-sound-save" @click="save">
        {{ w.saveSound }}
      </button>
    </div>
    <div class="lv-line">
      <label>
        {{ w.savedSounds }}
        <select
          v-model="selected"
          :disabled="disabled || !sounds.length"
          :aria-label="w.savedSounds"
          data-testid="web-sound-select"
        >
          <option v-if="!sounds.length" value="">{{ w.noSounds }}</option>
          <option v-for="item in sounds" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
      </label>
      <button type="button" :disabled="disabled || !current" data-testid="web-sound-apply" @click="apply">
        {{ w.applySound }}
      </button>
      <button type="button" :disabled="disabled || !current" data-testid="web-sound-delete" @click="remove">
        {{ w.removeSound }}
      </button>
      <button
        type="button"
        :disabled="disabled || !canRestore"
        data-testid="web-restore-builtin"
        @click="emit('restore')"
      >
        {{ w.restoreBuiltin }}
      </button>
    </div>
    <p role="status" data-testid="web-sound-status">{{ status }}</p>
    <p v-if="issue" role="alert" data-testid="web-sound-issue">{{ issue }}</p>
  </section>
</template>
