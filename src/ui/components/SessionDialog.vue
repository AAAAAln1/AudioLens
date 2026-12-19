<script setup lang="ts">
import { computed } from "vue";
import type { Confirmation } from "../../app/useConfirmation";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";
import Dialog from "../primitives/Dialog.vue";
import Icon from "../primitives/Icon.vue";
import StudioCat from "./StudioCat.vue";

const props = defineProps<{ request: Confirmation | null }>();
const emit = defineEmits<{ answer: [confirmed: boolean] }>();
const kind = computed(() => props.request?.kind ?? "replace");
</script>

<template>
  <Dialog
    :open="!!request"
    :title="t(`session.${kind}.title`)"
    panel-class="session-dialog"
    @close="emit('answer', false)"
  >
    <template v-if="request">
      <div class="session-dialog__message" :data-kind="kind">
        <StudioCat :pose="kind" />
        <div>
          <p v-if="request.previousName" class="session-dialog__previous">
            <span>{{ t("session.current") }}</span>
            <bdi :title="request.previousName">{{ request.previousName }}</bdi>
          </p>
          <p v-if="request.name" class="session-dialog__file">
            <span v-if="kind === 'replace'">{{ t("session.next") }}</span>
            <Icon v-else :name="kind === 'reset' ? 'reset' : 'file'" />
            <bdi :title="request.name">{{ request.name }}</bdi>
          </p>
        </div>
      </div>
      <p class="session-dialog__warning"><Icon name="warning" />{{ t(`session.${kind}.detail`) }}</p>
    </template>
    <template #footer>
      <AppButton size="lg" data-initial-focus data-testid="session-cancel" @click="emit('answer', false)">
        {{ t("parameter.cancel") }}
      </AppButton>
      <AppButton size="lg" variant="danger" data-testid="session-confirm" @click="emit('answer', true)">
        {{ t(`session.${kind}.action`) }}
      </AppButton>
    </template>
  </Dialog>
</template>
