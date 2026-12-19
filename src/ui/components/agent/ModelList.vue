<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { AGENT_CONFIG, localAgent } from "../../../app/agent-config";
import {
  activeId,
  catalogReady,
  catalog,
  catalogError,
  chooseModel,
  deleteModel,
  refreshModels,
} from "../../../app/agent-models";
import { isLocalProvider, type ReasoningEffort } from "../../../core/llm/models";
import StudioCat from "../StudioCat.vue";
import Icon from "../../primitives/Icon.vue";
import { t } from "../../i18n/zh-CN";
import ModelEfforts from "./ModelEfforts.vue";
import ModelMark from "./ModelMark.vue";

defineProps<{ compact?: boolean }>();
const emit = defineEmits<{ open: [id: string]; selected: [] }>();
const editing = ref("");
const confirming = ref(false);
const pending = ref(false);
const failure = ref("");
const rows = ref<HTMLElement>();
const query = ref("");
const search = computed(() => query.value.trim().toLowerCase());
const models = computed(() =>
  catalog.models.map((item) => {
    const url = new URL(item.url);
    const kind: "local" | "cloud" = isLocalProvider(url.hostname) ? "local" : "cloud";
    const provider = Object.keys(catalog.presets).find((key) => catalog.presets[key] === item.url) ?? url.host;
    return { ...item, provider, host: url.host, kind };
  }),
);
const matches = computed(() =>
  models.value.filter(({ name, provider, url, modelId }) =>
    [name, provider, url, modelId].join(" ").toLowerCase().includes(search.value),
  ),
);
watch(query, () => {
  menu("");
  if (rows.value) rows.value.scrollTop = 0;
});
watch([editing, confirming], async () => {
  await nextTick();
  rows.value?.querySelector(".model-row__options")?.scrollIntoView?.({ block: "nearest" });
});
function select(id: string, effort?: ReasoningEffort) {
  try {
    chooseModel(id, effort);
    failure.value = "";
    editing.value = "";
    emit("selected");
  } catch {
    failure.value = id && !catalog.models.some((item) => item.id === id) ? "MISSING" : "STORAGE";
  }
}
function menu(id: string) {
  editing.value = editing.value === id ? "" : id;
  confirming.value = false;
}
async function remove() {
  pending.value = true;
  try {
    await deleteModel(editing.value);
    menu("");
    failure.value = "";
  } catch (error) {
    failure.value = error instanceof Error ? error.message : "SERVICE";
  } finally {
    pending.value = false;
  }
}
</script>

<template>
  <div class="model-list" :class="{ 'model-list--compact': compact }">
    <div v-if="compact || catalog.models.length > 5 || query" class="model-list__bar">
      <label v-if="catalog.models.length > 5 || query" class="model-list__search">
        <Icon name="search" :size="14" />
        <input v-model="query" type="search" :aria-label="t('models.find')" :placeholder="t('models.find')" />
      </label>
      <h2 v-else><StudioCat pose="listen" />{{ t("models.select") }}</h2>
      <button
        v-if="compact && localAgent"
        type="button"
        class="model-list__quick"
        data-testid="model-add"
        @click="emit('open', 'add')"
      >
        <Icon name="plus" :size="14" />{{ t("models.add") }}
      </button>
    </div>
    <div ref="rows" class="model-list__rows">
      <template v-if="localAgent && !catalogError && !matches.length">
        <small v-if="!catalogReady" role="status">{{ t("models.loading") }}</small>
        <small v-else-if="search" class="model-list__missing">{{ t("models.notFound") }}</small>
        <div v-else class="model-list__empty">
          <Icon name="spectrum" :size="20" /><span
            >{{ t("models.empty") }}<small>{{ t("models.emptyHint") }}</small></span
          >
        </div>
      </template>
      <div
        v-for="item in matches"
        :key="item.id"
        class="model-list__entry"
        :class="{ 'model-list__entry--active': item.id === activeId }"
      >
        <div class="model-row">
          <button
            type="button"
            class="model-row__choice"
            :aria-pressed="item.id === activeId"
            :title="`${item.name} · ${item.host} · ${item.modelId}`"
            @click="select(item.id)"
          >
            <ModelMark :kind="item.kind" :model-id="item.modelId" />
            <span class="model-row__identity">
              <span>{{ item.name }}</span>
              <small>{{ item.provider }} · {{ item.modelId }}</small>
            </span>
            <span v-if="item.id === activeId" class="model-row__using"
              ><Icon name="check" :label="t('models.current')"
            /></span>
          </button>
          <button
            type="button"
            class="model-row__more"
            :aria-label="`${t('models.more')} ${item.name}`"
            :aria-expanded="item.id === editing"
            data-testid="model-menu"
            :disabled="pending"
            @click="menu(item.id)"
          >
            <Icon name="more" />
          </button>
          <div v-if="item.id === editing" class="model-row__options">
            <template v-if="confirming">
              <span>{{ t("models.deletePrompt") }}</span>
              <button type="button" :disabled="pending" @click="menu('')">{{ t("models.cancel") }}</button>
              <button
                type="button"
                class="model-error"
                data-testid="model-confirm-delete"
                :disabled="pending"
                @click="remove"
              >
                {{ t("models.confirm") }}
              </button>
            </template>
            <template v-else>
              <button type="button" data-testid="model-edit" @click="emit('open', item.id)">
                {{ t("models.edit") }}
              </button>
              <button type="button" class="model-error" data-testid="model-delete" @click="confirming = true">
                {{ t("models.delete") }}
              </button>
            </template>
          </div>
        </div>
        <div v-if="item.id === activeId" class="model-list__reasoning">
          <span>{{ t("models.effort") }}</span>
          <ModelEfforts :id="activeId" :value="AGENT_CONFIG.reasoningEffort" @change="select(activeId, $event)" />
        </div>
      </div>
    </div>
    <button v-if="activeId" type="button" class="model-list__offline" data-testid="model-offline" @click="select('')">
      {{ t("models.offline") }}
    </button>
    <small v-else class="model-list__offline">{{ t("models.local") }}</small>
    <div v-if="catalogError || failure" role="alert" class="model-error">
      {{ t(`models.error.${failure || catalogError}`, t("models.error.SERVICE")) }}
      <button
        type="button"
        @click="
          failure = '';
          refreshModels();
        "
      >
        {{ t("models.retry") }}
      </button>
    </div>
    <button
      v-if="localAgent && !compact"
      type="button"
      class="model-list__add model-primary"
      data-testid="model-add"
      @click="emit('open', 'add')"
    >
      <Icon name="plus" />{{ t("models.add") }}
    </button>
    <small v-else-if="!localAgent">{{ t("models.error.STATIC") }}</small>
    <p v-if="!compact" class="settings-dialog__hint">{{ t("models.privacy") }}</p>
  </div>
</template>
