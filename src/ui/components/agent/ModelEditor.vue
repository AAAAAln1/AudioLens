<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { catalog, discoverModels, saveModel } from "../../../app/agent-models";
import {
  allowsEffort,
  MODEL_LIMITS,
  completionUrl,
  isLocalProvider,
  type ModelDraft,
  type ModelProfile,
} from "../../../core/llm/models";
import { t } from "../../i18n/zh-CN";
import Icon from "../../primitives/Icon.vue";
import ModelEfforts from "./ModelEfforts.vue";
import ModelMark from "./ModelMark.vue";
import ModelParameter from "./ModelParameter.vue";
import ModelPreview from "./ModelPreview.vue";

const props = defineProps<{ profile: ModelProfile | undefined }>();
const emit = defineEmits<{ saved: [verified: boolean]; status: [state: string] }>();
const initial = (): ModelDraft => {
  if (!props.profile) return { url: "", modelId: "", name: "", fullUrl: false, jsonMode: false, effort: "off" };
  const { name, modelId, url, fullUrl, effort, jsonMode } = props.profile;
  const data: ModelDraft = { name, modelId, url, fullUrl, effort, jsonMode };
  for (const field of numericFields) {
    const value = props.profile[field];
    if (value !== undefined) data[field] = value;
  }
  return data;
};
const numericFields = Object.keys(MODEL_LIMITS) as Array<keyof typeof MODEL_LIMITS>;
const draft = ref(initial());
const form = ref<HTMLFormElement>();
const keyInput = ref<HTMLInputElement>();
const addressInput = ref<HTMLInputElement>();
const modelInput = ref<HTMLInputElement | HTMLSelectElement>();
const choices = ref<string[]>([]);
const revealKey = ref(false);
const enterKey = ref(false);
const target = computed(() => completionUrl(draft.value.url, draft.value.fullUrl));
watch(
  () => allowsEffort(draft.value, draft.value.effort),
  (allowed) => {
    if (!allowed) draft.value.effort = "off";
  },
  { immediate: true },
);
// 仅以最终请求地址判断密钥能否沿用，防止把已填写的密钥发送给另一家服务。
watch(target, () => {
  choices.value = [];
  revealKey.value = false;
  enterKey.value = false;
  if (keyInput.value) keyInput.value.value = "";
});
const advanced = ref(false);
const customNumbers = computed(() => numericFields.filter((field) => draft.value[field] !== undefined));
const adjusting = ref(customNumbers.value.length > 0);
const pending = ref("");
const error = ref("");
watch([pending, error], () => emit("status", error.value ? "error" : pending.value ? "loading" : "idle"));
const controller = new AbortController();
function hideKey() {
  revealKey.value = false;
}
function clearKey() {
  hideKey();
  if (keyInput.value) keyInput.value.value = "";
}
onMounted(() => {
  window.addEventListener("blur", hideKey);
  document.addEventListener("visibilitychange", hideKey);
  window.addEventListener("pagehide", clearKey);
});
onBeforeUnmount(() => {
  window.removeEventListener("blur", hideKey);
  document.removeEventListener("visibilitychange", hideKey);
  window.removeEventListener("pagehide", clearKey);
  controller.abort();
  clearKey();
});
const provider = computed({
  get: () => Object.keys(catalog.presets).find((key) => catalog.presets[key] === draft.value.url) ?? "",
  set: (key: string) => {
    draft.value.url = catalog.presets[key] ?? "";
    draft.value.fullUrl = false;
  },
});
const local = computed(() => {
  try {
    return isLocalProvider(new URL(draft.value.url).hostname);
  } catch {
    return false;
  }
});
const reuse = computed(
  () =>
    props.profile?.hasKey &&
    completionUrl(props.profile.url, props.profile.fullUrl) === completionUrl(draft.value.url, draft.value.fullUrl),
);
const keyHint = computed(() => (reuse.value ? "models.reuse" : local.value ? "models.localKey" : "models.keyHint"));
const offerKey = computed(() => local.value && !!provider.value && !reuse.value && !enterKey.value);

async function showKeyInput() {
  enterKey.value = true;
  await nextTick();
  keyInput.value?.focus();
}

function maskKey(event: FocusEvent) {
  const root = event.currentTarget as HTMLElement;
  if (!(event.relatedTarget instanceof Node) || !root.contains(event.relatedTarget)) revealKey.value = false;
}

function reset() {
  choices.value = [];
  revealKey.value = false;
  enterKey.value = false;
  draft.value = initial();
  adjusting.value = customNumbers.value.length > 0;
  if (keyInput.value) keyInput.value.value = "";
  error.value = "";
}

function updateField(field: keyof typeof MODEL_LIMITS, value: number | undefined) {
  if (value === undefined) delete draft.value[field];
  else draft.value[field] = value;
  error.value = "";
}

function resetNumbers() {
  for (const field of numericFields) updateField(field, undefined);
  adjusting.value = false;
}

async function revealInvalidParameter() {
  advanced.value = true;
  adjusting.value = true;
  await nextTick();
  form.value?.querySelector<HTMLInputElement>("input[type=number]:invalid")?.focus();
}

async function toggleChoices() {
  if (pending.value || !addressInput.value?.reportValidity() || !keyInput.value?.reportValidity()) return;
  revealKey.value = false;
  error.value = "";
  if (choices.value.length) {
    choices.value = [];
  } else {
    pending.value = "models.fetching";
    try {
      choices.value = await discoverModels(
        draft.value,
        keyInput.value.value.trim(),
        props.profile?.id,
        controller.signal,
      );
      if (!draft.value.modelId && choices.value.length === 1) draft.value.modelId = choices.value[0]!;
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : "NO_LIST";
      error.value = t(`models.error.${code}`, t("models.error.NO_LIST"));
    } finally {
      pending.value = "";
    }
  }
  await nextTick();
  modelInput.value?.focus();
}

async function save(verify: boolean) {
  if (pending.value || !form.value?.reportValidity()) return;
  revealKey.value = false;
  error.value = "";
  pending.value = verify ? "models.verifying" : "models.saving";
  try {
    const data = { ...draft.value, name: draft.value.name || draft.value.modelId.slice(0, 100) };
    await saveModel(data, keyInput.value?.value.trim() ?? "", props.profile?.id, verify, controller.signal);
    if (keyInput.value) keyInput.value.value = "";
    emit("saved", verify);
  } catch (reason) {
    const code = reason instanceof Error ? reason.message : "SERVICE";
    error.value = t(`models.error.${code}`, t("models.error.SERVICE"));
  } finally {
    pending.value = "";
  }
}
</script>

<template>
  <form ref="form" class="model-editor model-form" @submit.prevent="save(true)" @input="error = ''">
    <ModelPreview :draft="draft" :provider="provider" :pending="pending" :failed="!!error" :editing="!!profile" />
    <fieldset :disabled="!!pending" class="model-editor__fields">
      <div class="model-editor__row">
        <label for="model-provider">{{ t("models.service") }}</label>
        <div class="model-editor__provider">
          <div class="model-editor__preset">
            <ModelMark :kind="local ? 'local' : provider ? 'cloud' : 'other'" />
            <select
              id="model-provider"
              v-model="provider"
              :aria-label="t('models.provider')"
              data-testid="model-provider"
            >
              <option value="">{{ t("models.other") }}</option>
              <option v-for="(_, key) in catalog.presets" :key="key" :value="key">{{ key }}</option>
            </select>
            <Icon name="chevron-down" />
          </div>
          <small v-if="provider" class="model-editor__location">{{
            t(local ? "models.localService" : "models.cloudService")
          }}</small>
          <button v-if="offerKey" type="button" class="model-editor__add-key" @click="showKeyInput">
            <Icon name="plus" :size="14" />{{ t("models.key") }}
          </button>
        </div>
      </div>
      <div class="model-editor__row model-editor__row--url">
        <label for="model-url"
          ><span class="model-editor__required">{{ t("models.url") }}</span></label
        >
        <div class="model-form__field">
          <input
            id="model-url"
            ref="addressInput"
            v-model.trim="draft.url"
            data-testid="model-url"
            type="url"
            required
            spellcheck="false"
            maxlength="2048"
            autocomplete="off"
            aria-describedby="model-target"
            :placeholder="t(draft.fullUrl ? 'models.exact' : 'models.base')"
          />
          <div class="model-editor__path">
            <small id="model-target" class="model-editor__target">
              <Icon name="chevron-right" :size="14" />
              <span v-if="!draft.fullUrl && draft.url && !/[?#@]/.test(draft.url)">{{ target }}</span>
              <span v-else>{{ t(draft.fullUrl ? "models.direct" : "models.append") }}</span>
            </small>
            <label class="model-form__check" :title="t('models.direct')"
              >{{ t("models.fullUrl") }}<input v-model="draft.fullUrl" type="checkbox" role="switch"
            /></label>
          </div>
        </div>
      </div>
      <div v-show="!offerKey" class="model-editor__row">
        <label for="model-key"
          ><span :class="{ 'model-editor__required': !local && !reuse }">{{ t("models.key") }}</span></label
        >
        <div class="model-editor__source model-editor__source--key" @focusout="maskKey">
          <input
            id="model-key"
            ref="keyInput"
            :type="revealKey ? 'text' : 'password'"
            :required="!local && !reuse"
            autocomplete="new-password"
            spellcheck="false"
            maxlength="4096"
            data-testid="model-key"
            aria-describedby="model-storage"
            :placeholder="t(keyHint)"
            @input="
              choices = [];
              enterKey = true;
            "
          />
          <small id="model-storage" class="model-editor__storage"
            ><Icon name="lock" :size="14" />{{ t(`models.${catalog.storage}`) }}</small
          >
          <button
            type="button"
            class="model-editor__eye"
            :aria-pressed="revealKey"
            :aria-label="t(revealKey ? 'models.hideKey' : 'models.showKey')"
            @click="revealKey = !revealKey"
          >
            <Icon name="eye" />
          </button>
        </div>
      </div>
      <div class="model-editor__row model-editor__row--identity">
        <label for="model-id"
          ><span class="model-editor__required">{{ t("models.modelId") }}</span></label
        >
        <div class="model-editor__source">
          <select
            v-if="choices.length"
            id="model-id"
            ref="modelInput"
            v-model="draft.modelId"
            data-testid="model-id"
            required
          >
            <option value="" disabled>{{ t("models.chooseId") }} ({{ choices.length }})</option>
            <option v-if="draft.modelId && !choices.includes(draft.modelId)" :value="draft.modelId">
              {{ draft.modelId }}
            </option>
            <option v-for="id in choices" :key="id" :value="id">{{ id }}</option>
          </select>
          <input
            v-else
            id="model-id"
            ref="modelInput"
            v-model.trim="draft.modelId"
            data-testid="model-id"
            spellcheck="false"
            autocomplete="off"
            required
            maxlength="256"
            :placeholder="t('models.idHint')"
          />
          <button class="model-editor__fetch" type="button" data-testid="model-discover" @click="toggleChoices">
            <Icon v-if="!choices.length" name="import" :size="14" />{{
              t(choices.length ? "models.manual" : "models.fetch")
            }}
          </button>
        </div>
      </div>
      <div class="model-editor__row model-editor__row--name">
        <label for="model-name">{{ t("models.name") }}</label>
        <div class="model-editor__source">
          <input
            id="model-name"
            v-model.trim="draft.name"
            data-testid="model-name"
            maxlength="100"
            autocomplete="off"
            :placeholder="draft.modelId.slice(0, 100) || t('models.nameHint')"
          />
          <small>{{ t("models.optional") }}</small>
        </div>
      </div>
      <div class="model-editor__advanced">
        <button
          type="button"
          :aria-label="t('models.advanced')"
          :aria-expanded="advanced"
          @click="advanced = !advanced"
        >
          <Icon name="sliders" />{{ t("models.advanced")
          }}<small v-if="!advanced">{{ t("models.advancedHint") }}</small>
          <Icon :name="advanced ? 'chevron-up' : 'chevron-down'" :size="14" />
        </button>
        <div v-show="advanced" class="model-editor__details">
          <div class="model-editor__effort">
            <span :title="t('models.effortHint')">{{ t("models.effort") }}</span>
            <ModelEfforts
              :draft="draft"
              :value="draft.effort"
              @change="
                draft.effort = $event;
                error = '';
              "
            />
          </div>
          <div class="model-editor__row model-editor__sample">
            <span>{{ t("models.sampling") }}</span>
            <div class="model-editor__summary">
              <button
                type="button"
                :aria-expanded="adjusting"
                aria-controls="model-numbers"
                @click="adjusting = !adjusting"
              >
                <span>{{
                  customNumbers.length
                    ? t("models.customCount").replace("{count}", String(customNumbers.length))
                    : t("models.default")
                }}</span>
                <span
                  >{{ t(adjusting ? "models.fold" : "models.adjustNumbers")
                  }}<Icon :name="adjusting ? 'chevron-up' : 'chevron-down'" :size="14"
                /></span>
              </button>
              <button
                v-if="customNumbers.length"
                type="button"
                :aria-label="t('models.resetNumbers')"
                :title="t('models.resetNumbers')"
                @click="resetNumbers"
              >
                <Icon name="reset" />
              </button>
            </div>
          </div>
          <div v-show="adjusting" id="model-numbers" class="model-editor__parameters">
            <ModelParameter
              v-for="field in numericFields"
              :key="field"
              :field="field"
              :value="draft[field]"
              @change="updateField(field, $event)"
              @invalid="revealInvalidParameter"
            />
          </div>
          <div class="model-editor__row model-editor__json">
            <label for="model-json">{{ t("models.output") }}</label>
            <div class="model-form__line">
              <label class="model-form__check"
                ><input
                  id="model-json"
                  v-model="draft.jsonMode"
                  type="checkbox"
                  role="switch"
                  aria-describedby="model-json-note"
                />{{ t("models.json") }}</label
              >
              <small id="model-json-note">{{ t("models.jsonHint") }}</small>
            </div>
          </div>
        </div>
      </div>
    </fieldset>
    <div class="model-form__footer">
      <p v-if="error" class="model-error" role="alert">{{ error }}</p>
      <small v-else-if="pending" role="status"><Icon name="wave" />{{ t(pending) }}</small>
      <div class="model-form__actions">
        <button type="button" :disabled="!!pending" @click="reset">
          <Icon name="reset" :size="14" />{{ t("models.reset") }}
        </button>
        <small v-if="!pending" class="model-editor__note">{{ t("models.verifyNote") }}</small>
        <button type="button" :disabled="!!pending" @click="save(false)">{{ t("models.save") }}</button>
        <button type="submit" class="model-primary" data-testid="model-submit" :disabled="!!pending">
          <Icon name="check" :size="16" />{{ t("models.verify") }}
        </button>
      </div>
    </div>
  </form>
</template>
