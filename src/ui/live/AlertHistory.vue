<script setup lang="ts">
import { computed, shallowRef, triggerRef, watch } from "vue";
import { recovery, type Alarm } from "../../core/live/alerts";
import type { Reading } from "../../core/live/analysis";
import { liveText } from "../i18n/catalog/live";
const t = liveText.alerts;

const props = defineProps<{ reading: Reading | null }>();
const emit = defineEmits<{ locate: [frame: string] }>();
const rows = shallowRef<Alarm[]>([]);
const page = shallowRef(0);
let rate = 0;
// Worker 只传历史尾部。保留已收到的区间，过期读数不清空历史。
watch(
  () => props.reading,
  (r) => {
    if (!r) return;
    rate = r.rate;
    const updates = r.added.length > r.recent.length ? r.added : r.recent;
    const offset = r.historyCount - updates.length;
    if (r.historyCount < rows.value.length) rows.value = [];
    let changed = false;
    for (const [i, item] of [...updates, ...r.changed].entries()) {
      const index = item.sequence ?? offset + i;
      const previous = rows.value[index];
      if (previous?.frame === item.frame && previous.end === item.end && previous.recovered === item.recovered)
        continue;
      rows.value[index] = item;
      changed = true;
    }
    if (changed) triggerRef(rows);
    if (page.value * 12 >= rows.value.length) page.value = 0;
  },
  { immediate: true },
);
const history = computed(() => rows.value.filter(Boolean).reverse());
const visible = computed(() => history.value.slice(page.value * 12, page.value * 12 + 12));
const active = (item: Alarm) => props.reading?.alerts.some((a) => a.id === item.id && a.frame === item.frame);
</script>

<template>
  <section class="alert-history" :aria-label="t.title">
    <h3>{{ t.title }} · {{ history.length }}</h3>
    <p v-if="!reading?.meters[0]">{{ t.missing }}</p>
    <p v-else-if="!history.length">{{ t.empty }}</p>
    <p v-if="reading?.failure">{{ reading.failure }}</p>
    <dl v-if="reading?.result">
      <dt>{{ t.snr }}</dt>
      <dd>
        {{ reading.result.noise?.toFixed(1) ?? "−∞" }} dBFS /
        {{ reading.result.snr === null ? t.unknown : `${reading.result.snr.toFixed(1)} dB` }}
      </dd>
      <dt>{{ t.voice }}</dt>
      <dd>{{ (reading.result.ratio * 100).toFixed(1) }}% / {{ reading.result.headroom.toFixed(1) }} dB</dd>
      <dt>{{ t.bands }}</dt>
      <dd>
        {{ reading.result.low?.toFixed(1) ?? "−∞" }} / {{ reading.result.high?.toFixed(1) ?? "−∞" }} dBFS /
        {{ reading.result.dynamic.toFixed(1) }} dB
      </dd>
    </dl>
    <ol>
      <li v-for="item in visible" :key="item.sequence ?? `${item.channel}-${item.id}-${item.frame}`">
        <strong>{{ item.message }}</strong> · {{ item.recovered ? t.recovered : active(item) ? t.active : t.past }}
        <p>{{ item.evidence }} · {{ recovery[item.id] }}{{ t.clear }}</p>
        <span
          >{{ (Number(item.frame) / rate).toFixed(3) }} {{ t.start }} {{ item.frame
          }}{{ item.end ? t.end(item.end) : "" }}</span
        >
        <button type="button" @click="emit('locate', item.frame)">{{ t.locate(item.frame) }}</button>
      </li>
    </ol>
    <template v-if="history.length > 12">
      <button type="button" :disabled="!page" @click="page--">{{ t.newer }}</button>
      <button type="button" :disabled="(page + 1) * 12 >= history.length" @click="page++">{{ t.older }}</button>
    </template>
  </section>
</template>

<style scoped>
.alert-history {
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.alert-history li {
  margin-block: 1rem;
}
.alert-history button {
  min-height: 44px;
  margin: 0.25rem;
}
.alert-history dd {
  margin: 0 0 0.5rem;
}
</style>
