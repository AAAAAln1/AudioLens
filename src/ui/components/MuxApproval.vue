<script setup lang="ts">
import { computed, ref } from "vue";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";

const props = defineProps<{
  token: string;
  multiple: boolean;
}>();

const emit = defineEmits<{
  approve: [token: string];
  cancel: [];
}>();

const confirmed = ref(false);
// 单轨只需按下确认键。会丢弃额外轨道时，先让用户确认取舍。
const canConfirm = computed(() => !props.multiple || confirmed.value);
</script>

<template>
  <div data-testid="mux-approval">
    <p v-if="props.multiple" class="video-dialog__warning">{{ t("video.multiple") }}</p>
    <label v-if="props.multiple" class="video-dialog__check">
      <input v-model="confirmed" data-testid="mux-check" type="checkbox" />
      <span>{{ t("video.use") }}</span>
    </label>
    <div class="video-dialog__actions">
      <AppButton size="lg" variant="ghost" data-initial-focus @click="emit('cancel')">{{ t("video.back") }}</AppButton>
      <AppButton
        size="lg"
        variant="primary"
        icon="import"
        class="video-key"
        data-testid="mux-confirm"
        :disabled="!canConfirm"
        @click="canConfirm && emit('approve', props.token)"
      >
        {{ t("video.confirm") }}
      </AppButton>
    </div>
  </div>
</template>
