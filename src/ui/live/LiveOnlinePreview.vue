<script setup lang="ts">
import { dictionary } from "../../core/live/parameters";
import type { LiveModelPreview } from "../../app/live/model";
import { liveText } from "../i18n/catalog/live";

const preview = liveText.onlinePreview;

defineProps<{
  fields: LiveModelPreview["fields"];
  param: string;
  model: string;
  sending: boolean;
  disabled: boolean;
  error: string;
}>();
defineEmits<{ send: []; cancel: [] }>();
</script>

<template>
  <section class="live-preview" data-testid="online-preview" :aria-label="preview.label">
    <header>{{ sending ? preview.sending : error ? preview.ended : preview.pending }}</header>
    <strong>{{ model || preview.chooseModel }}</strong>
    <dl>
      <dt>{{ preview.text }}</dt><dd><span class="lv-sr">text = </span>{{ fields.text }}</dd>
      <dt>{{ preview.level }}</dt><dd><span class="lv-sr">rmsDb = </span>{{ fields.rmsDb }} dBFS</dd>
    </dl>
    <p>{{ preview.scope(param, dictionary.get(param)?.name) }}</p>
    <p v-if="error" role="status">{{ error }}</p>
    <div class="live-dock__buttons">
      <button v-if="model && !sending" class="lv-primary" :disabled="disabled" @click="$emit('send')">{{ preview.send }}</button>
      <button @click="$emit('cancel')">{{ sending ? preview.cancel : liveText.cancel }}</button>
    </div>
  </section>
</template>

<style scoped>
.live-preview {
  padding: 12px;
  border: 1px solid var(--lv-line-2);
  background: var(--lv-raised);
  font-size: 13px;
}
.live-preview header {
  color: var(--lv-sun-ink);
  margin-bottom: 5px;
}
.live-preview dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 5px 12px;
  margin: 10px 0;
  padding: 8px 0;
  border-block: 1px solid var(--lv-line-2);
}
.live-preview dt {
  color: var(--lv-muted);
}
.live-preview dd {
  margin: 0;
  text-align: end;
  font-weight: 600;
}
.live-preview .live-dock__buttons {
  margin: 10px 0 0;
}
</style>
