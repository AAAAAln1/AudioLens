<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { LiveSession } from "../../app/live/session";
import { AutoAdjuster, previewAuto, type AutoScope } from "../../app/live/autoAdjust";
import { dictionary } from "../../core/live/parameters";
import { liveText } from "../i18n/catalog/live";
import { autoAdjustText as t } from "../i18n/catalog/autoAdjust";

const props = defineProps<{ session: LiveSession; visible: boolean; disabled: boolean }>();
const parameter = ref<AutoScope["parameter"]>("input.gainDb");
const limit = ref(3),
  seconds = ref(60),
  version = ref(0),
  error = ref("");
const scope = computed(() => ({
  channel: props.session.selected,
  parameter: parameter.value,
  limit: limit.value,
  seconds: seconds.value,
}));
const update = () => {
  version.value++;
};
let host = new AutoAdjuster(props.session, update);
const status = computed(() => {
  void version.value;
  return { active: host.active, message: host.message, records: host.records, undo: host.canUndo, busy: host.busy };
});
const preview = computed(() => {
  void version.value;
  try {
    const p = previewAuto(props.session, scope.value, host.spent);
    return {
      valid: true,
      text: `RMS ${p.rms.toFixed(1)} / ${liveText.peak} ${p.peak.toFixed(1)} dBFS · ${p.before} → ${p.after} dB`,
    };
  } catch (e) {
    return { valid: false, text: (e as Error).message };
  }
});
function consent(event: Event) {
  const box = event.target as HTMLInputElement;
  error.value = "";
  if (!box.checked) return host.revoke();
  try {
    if (!props.visible || props.disabled) throw Error(t.stopped);
    host.authorize(scope.value, box.checked);
  } catch (e) {
    box.checked = false;
    error.value = (e as Error).message;
  }
}
async function undo() {
  error.value = "";
  try {
    await host.undo();
  } catch (e) {
    error.value = (e as Error).message;
  }
}
watch(
  () => props.session,
  (s) => {
    host.revoke();
    host = new AutoAdjuster(s, update);
    update();
  },
  { flush: "sync" },
);
watch(
  scope,
  () => {
    error.value = "";
    if (host.active) host.revoke(t.changed);
  },
  { flush: "sync" },
);
watch(
  () => props.disabled || !props.visible,
  (stopped) => {
    if (stopped && host.active) host.revoke(t.stopped);
  },
  { flush: "sync" },
);
let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  timer = setInterval(() => {
    if (!props.visible || props.disabled) return;
    update();
    if (host.active) void host.tick();
  }, 1000);
});
onBeforeUnmount(() => {
  clearInterval(timer);
  host.revoke();
});
</script>

<template>
  <section v-if="visible" class="auto-adjust" data-testid="auto-adjust">
    <h3>{{ t.title }}</h3>
    <p>{{ t.help }}</p>
    <div class="auto-adjust__scope">
      <span>{{ t.channel }} · {{ liveText.channels[session.selected] }}</span>
      <label
        >{{ t.parameter }}
        <select v-model="parameter" :disabled="disabled || status.busy">
          <option v-for="id in ['input.gainDb', 'level']" :key="id" :value="id">{{ dictionary.get(id)?.name }}</option>
        </select>
      </label>
      <label
        >{{ t.limit
        }}<input v-model.number="limit" :disabled="disabled || status.busy" type="number" min="0.1" max="6" step="0.1"
      /></label>
      <label
        >{{ t.seconds
        }}<input v-model.number="seconds" :disabled="disabled || status.busy" type="number" min="1" max="300" step="1"
      /></label>
    </div>
    <p>{{ t.preview }} · {{ preview.text }}</p>
    <label class="auto-adjust__consent">
      <input
        type="checkbox"
        :checked="status.active"
        :disabled="disabled || (!status.active && (!preview.valid || status.busy))"
        @change="consent"
      />
      {{ t.consent }}
    </label>
    <p role="status">{{ error || status.message }}</p>
    <button type="button" :disabled="disabled || !status.undo" @click="undo">{{ t.undo }}</button>
    <details v-if="status.records.length">
      <summary>{{ t.audit }}</summary>
      <p v-for="(row, i) in status.records" :key="i">
        {{ row.source }} · {{ liveText.channels[row.channel] }} · {{ dictionary.get(row.key)?.name }} {{ row.before }} →
        {{ row.after }} dB · {{ t.frame }} {{ row.frame }} · {{ row.evidence }}
      </p>
    </details>
  </section>
</template>

<style scoped>
.auto-adjust {
  overflow-wrap: anywhere;
}
.auto-adjust__scope {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
}
.auto-adjust__scope input {
  width: 6rem;
}
.auto-adjust label {
  display: flex;
  gap: 0.5rem;
  align-items: center;
  min-height: 44px;
  flex-wrap: wrap;
}
.auto-adjust__consent input {
  width: 1.25rem;
  height: 1.25rem;
}
.auto-adjust button {
  min-height: 44px;
}
</style>
