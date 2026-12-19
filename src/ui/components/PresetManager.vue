<script setup lang="ts">
/**
 * Preset 管理：保存、加载、导出、导入、删除。
 */
import { ref, watch } from "vue";
import type { PresetMeta } from "../../app/usePreset";
import { t } from "../i18n/zh-CN";

const props = defineProps<{
  presets: readonly PresetMeta[];
}>();

const emit = defineEmits<{
  save: [name: string, note: string];
  export: [name: string, note: string];
  load: [name: string];
  remove: [name: string];
  import: [file: File];
}>();

const name = ref<string>("");
const note = ref<string>("");
const selected = ref<string>("");

watch(
  () => props.presets,
  (presets) => {
    if (!presets.some((preset) => preset.name === selected.value)) {
      selected.value = presets[0]?.name ?? "";
    }
  },
  { immediate: true },
);

/**
 * 导入文件变化。
 *
 * @param event 事件
 */
function onFileChange(event: Event): void {
  const target = event.target as HTMLInputElement;
  const file = target.files?.[0];
  if (file) {
    emit("import", file);
  }
  target.value = "";
}
</script>

<template>
  <section class="card preset-manager" aria-labelledby="preset-manager-title">
    <h2 id="preset-manager-title" class="view__card-title">
      {{ t("preset.title") }}
    </h2>
    <div class="preset-manager__field">
      <label class="preset-manager__label" for="preset-name">{{ t("preset.name") }}</label>
      <input id="preset-name" v-model="name" class="preset-manager__input" type="text" />
    </div>
    <div class="preset-manager__field">
      <label class="preset-manager__label" for="preset-note">{{ t("preset.note") }}</label>
      <input id="preset-note" v-model="note" class="preset-manager__input" type="text" />
    </div>
    <div class="preset-manager__field">
      <label class="preset-manager__label" for="preset-select">{{ t("preset.select") }}</label>
      <select v-if="props.presets.length > 0" id="preset-select" v-model="selected" class="preset-manager__select">
        <option v-for="preset in props.presets" :key="preset.name" :value="preset.name">
          {{ preset.name }}
        </option>
      </select>
      <p v-else class="preset-manager__empty">
        {{ t("preset.empty") }}
      </p>
    </div>
    <div class="preset-manager__actions">
      <button
        type="button"
        class="button button--small"
        :disabled="name.trim().length === 0"
        @click="emit('save', name, note)"
      >
        {{ t("preset.save") }}
      </button>
      <button
        type="button"
        class="button button--small"
        :disabled="name.trim().length === 0"
        @click="emit('export', name, note)"
      >
        {{ t("preset.export") }}
      </button>
      <button
        type="button"
        class="button button--small"
        :disabled="selected.length === 0"
        @click="emit('load', selected)"
      >
        {{ t("preset.load") }}
      </button>
      <button
        type="button"
        class="button button--small button--danger"
        :disabled="selected.length === 0"
        @click="emit('remove', selected)"
      >
        {{ t("preset.delete") }}
      </button>
      <label class="button button--small" for="preset-import-file">{{ t("preset.import") }}</label>
      <input
        id="preset-import-file"
        class="visually-hidden"
        type="file"
        accept=".json,application/json"
        :aria-label="t('preset.fileInput')"
        @change="onFileChange"
      />
    </div>
  </section>
</template>
