<script setup lang="ts">
/**
 * 术语表：Dialog 中列出 10 条术语与解释。
 */
import { t } from "../i18n/zh-CN";
import Dialog from "../primitives/Dialog.vue";
import type { GlossaryKey } from "./GlossaryTerm.vue";

const props = defineProps<{
  /** 是否打开。 */
  open: boolean;
}>();

const emit = defineEmits<{
  close: [];
}>();

/** 展示顺序同设计稿。 */
const TERMS: readonly GlossaryKey[] = [
  "lufs",
  "truePeak",
  "sibilance",
  "noiseFloor",
  "reverb",
  "dynamics",
  "eq",
  "clipping",
  "compression",
  "stereoWidth",
];
</script>

<template>
  <Dialog :open="props.open" :title="t('glossary.title')" size="md" @close="emit('close')">
    <dl class="guide-glossary">
      <div v-for="term in TERMS" :key="term" class="guide-glossary__item">
        <dt class="guide-glossary__term">{{ t(`glossary.name.${term}`) }}</dt>
        <dd class="guide-glossary__text">{{ t(`glossary.${term}`) }}</dd>
      </div>
    </dl>
  </Dialog>
</template>
