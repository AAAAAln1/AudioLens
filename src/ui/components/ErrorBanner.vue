<script setup lang="ts">
/**
 * 类型化错误横幅。
 */
import { computed } from "vue";
import { hasMessage, t } from "../i18n/zh-CN";
import type { UiError } from "../types";
import AppButton from "../primitives/AppButton.vue";
import Icon from "../primitives/Icon.vue";

const props = defineProps<{
  error: UiError | null;
}>();

const emit = defineEmits<{
  dismiss: [];
}>();

const title = computed<string>(() => {
  if (!props.error) {
    return t("error.title");
  }
  const key = `error.${props.error.code}`;
  return hasMessage(key) ? t(key) : t("error.title");
});
</script>

<template>
  <div v-if="props.error" class="error-banner" role="alert" aria-live="polite">
    <div class="error-banner__head">
      <p class="error-banner__title">
        <span class="error-banner__icon" aria-hidden="true"><Icon name="warning" :size="14" /></span>
        <span>{{ title }}</span>
      </p>
      <AppButton size="sm" variant="ghost" icon="close" @click="emit('dismiss')">
        {{ t("error.dismiss") }}
      </AppButton>
    </div>
    <p class="error-banner__code">
      <span class="visually-hidden">{{ t("error.codeLabel") }}：</span>{{ props.error.code }}
    </p>
    <p class="error-banner__message">
      {{ props.error.message }}
    </p>
  </div>
</template>
