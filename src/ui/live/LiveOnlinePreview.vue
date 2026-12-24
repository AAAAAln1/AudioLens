<script setup lang="ts">
import { dictionary } from "../../core/live/parameters";
import type { LiveModelPreview } from "../../app/live/model";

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
  <section class="live-preview" data-testid="online-preview" aria-label="在线建议预览">
    <header>{{ sending ? '正在请求建议' : error ? '本次请求已结束' : '待确认，未发送' }}</header>
    <strong>{{ model || '请先选择模型' }}</strong>
    <dl>
      <dt>发送短句</dt><dd><span class="lv-sr">text = </span>{{ fields.text }}</dd>
      <dt>输入电平</dt><dd><span class="lv-sr">rmsDb = </span>{{ fields.rmsDb }} dBFS</dd>
    </dl>
    <p>{{ param === 'speech' ? '只调人声，低音保持不变。' : `只调${dictionary.get(param)?.name}。` }}不发送原文或音频。</p>
    <p v-if="error" role="status">{{ error }}</p>
    <div class="live-dock__buttons">
      <button v-if="model && !sending" class="lv-primary" :disabled="disabled" @click="$emit('send')">同意本次外发并请求建议</button>
      <button @click="$emit('cancel')">{{ sending ? '取消在线请求' : '取消' }}</button>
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
