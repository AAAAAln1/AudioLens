<script setup lang="ts">
/**
 * 意图输入：一句话描述 + 5 个快捷 chips（只填入、不发送）+ 生成 / 取消。
 *
 * 本地保留输入草稿，保证父组件不立即回写时点击 chip 也能看到填入结果。
 */
import { nextTick, ref, watch } from "vue";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";
import Panel from "../primitives/Panel.vue";

/** 快捷 chips：文案键与 testid 后缀。 */
const CHIPS: readonly { id: string; key: string }[] = [
  { id: "clearer", key: "intent.chip.clearer" },
  { id: "harsh", key: "intent.chip.harsh" },
  { id: "quiet", key: "intent.chip.quiet" },
  { id: "noise", key: "intent.chip.noise" },
  { id: "reverb", key: "intent.chip.reverb" },
];

const props = withDefaults(
  defineProps<{
    modelValue: string;
    disabled?: boolean;
    busy?: boolean;
  }>(),
  { disabled: false, busy: false },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
  generate: [];
  cancel: [];
}>();

const textareaRef = ref<HTMLTextAreaElement | null>(null);
const draft = ref<string>(props.modelValue);

watch(
  () => props.modelValue,
  (value) => {
    draft.value = value;
  },
);

/**
 * 输入变化：同步草稿并上抛。
 *
 * @param event 输入事件
 */
function onInput(event: Event): void {
  draft.value = (event.target as HTMLTextAreaElement).value;
  emit("update:modelValue", draft.value);
}

/**
 * 填入 chip 文案并聚焦输入框；不触发生成。
 *
 * @param key 文案键
 */
function fillChip(key: string): void {
  const text = t(key);
  draft.value = text;
  emit("update:modelValue", text);
  void nextTick(() => {
    const textarea = textareaRef.value;
    if (!textarea) {
      return;
    }
    textarea.focus();
    textarea.setSelectionRange(text.length, text.length);
  });
}

/**
 * chip 可访问名。
 *
 * @param key 文案键
 * @returns 可访问名
 */
function chipLabel(key: string): string {
  return t("intent.chipFill").replace("{text}", t(key));
}
</script>

<template>
  <Panel :title="t('parameter.intentTitle')">
    <label class="visually-hidden" for="intent-input-text">{{ t("parameter.intentLabel") }}</label>
    <textarea
      id="intent-input-text"
      ref="textareaRef"
      class="intent-input__textarea"
      :value="draft"
      :placeholder="t('parameter.intentPlaceholder')"
      :disabled="props.disabled"
      aria-describedby="intent-input-note"
      @input="onInput"
    ></textarea>
    <div class="intent-input__chips">
      <AppButton
        v-for="chip in CHIPS"
        :key="chip.id"
        size="sm"
        variant="ghost"
        :disabled="props.disabled"
        :aria-label="chipLabel(chip.key)"
        :data-testid="`intent-chip-${chip.id}`"
        @click="fillChip(chip.key)"
      >
        {{ t(chip.key) }}
      </AppButton>
    </div>
    <div class="intent-input__row">
      <AppButton variant="secondary" :disabled="props.disabled || props.busy" @click="emit('generate')">
        {{ props.busy ? t("parameter.generating") : t("parameter.generate") }}
      </AppButton>
      <AppButton v-if="props.busy" variant="danger" @click="emit('cancel')">
        {{ t("parameter.cancelGenerating") }}
      </AppButton>
      <p id="intent-input-note" class="intent-input__note">{{ t("parameter.intentNote") }}</p>
    </div>
  </Panel>
</template>
