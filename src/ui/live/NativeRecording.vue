<script setup lang="ts">
import { computed } from "vue";
import { canSendRecording, type NativeSnapshot, type RecordingOperation } from "../../app/live/nativeProtocol";
import { shortDeviceId } from "../../core/live/diagnostics";
import { errors } from "../../core/live/protocol";
import { nativeText as n } from "../i18n/catalog/native";

const props = defineProps<{
  snapshot: NativeSnapshot;
  quick?: boolean;
  mediaBusy?: boolean;
  pending: { operation: RecordingOperation; challenge: string } | undefined;
  error: keyof typeof errors | "NETWORK" | "UNCONFIRMED" | "";
}>();
defineEmits<{ record: [operation: RecordingOperation] }>();
const t = n.record;
const info = computed(() => props.snapshot.recordingInfo);
const actions: RecordingOperation[] = ["startRecording", "pauseRecording", "resumeRecording", "stopRecording"];
const available = computed(() => actions.filter((operation) => canSendRecording(props.snapshot, operation)));
// 仅累计引擎快照中的实际录制帧，不计暂停、等待审批或断线时间。
const elapsed = computed(() => {
  const seconds = BigInt(info.value?.frames ?? "0") / BigInt(props.snapshot.rate);
  return [seconds / 3600n, (seconds / 60n) % 60n, seconds % 60n].map((v) => String(v).padStart(2, "0")).join(":");
});
const space = computed(() => {
  const bytes = props.snapshot.recordFreeBytes;
  if (!bytes) return n.unknown;
  try {
    const value = BigInt(bytes);
    if (value >= 1n << 30n) return `${(Number((value * 10n) / (1n << 30n)) / 10).toFixed(1)} GB`;
    if (value >= 1n << 20n) return `${Number((value + (1n << 19n)) / (1n << 20n))} MB`;
    return `${value.toLocaleString()} B`;
  } catch {
    return n.unknown;
  }
});
const failure = computed(() => {
  const code = props.error;
  return code && code !== "NETWORK" && code !== "UNCONFIRMED" ? `${code} · ${errors[code]}` : t.unconfirmed;
});
</script>
<template>
  <section class="lv-panel native-record" data-testid="native-record">
    <div class="lv-record__head">
      <h2><i class="lv-quest-no" aria-hidden="true">04</i>{{ t.title }}</h2>
      <span class="lv-record__state" :class="{ 'is-on': snapshot.recording !== 'off' }">{{
        t.states[snapshot.recording]
      }}</span>
    </div>
    <span v-if="snapshot.recording !== 'off'" class="lv-record__elapsed">
      {{ t.elapsed }} <b>{{ elapsed }}</b>
    </span>
    <div class="lv-line lv-record__actions">
      <button
        v-for="operation in available"
        :key="operation"
        :data-testid="`native-${operation}`"
        :disabled="
          (mediaBusy && operation === 'startRecording') ||
          (!!pending && (operation !== 'stopRecording' || pending.operation === operation))
        "
        @click="$emit('record', operation)"
      >
        {{ t[operation] }}
      </button>
    </div>
    <p v-if="pending" role="status">
      {{ t[pending.operation] }} · {{ pending.challenge ? (quick ? n.quick.waiting : t.approve) : t.pending }}
      <strong v-if="pending.challenge && !quick" data-testid="native-record-challenge"
        >RECORD {{ pending.challenge }}</strong
      >
    </p>
    <p v-if="error" role="alert">{{ failure }}</p>
    <details class="lv-record__more" :open="!quick">
      <summary>{{ t.details }}</summary>
      <p class="lv-record__meta">
        <span>{{ t.elapsed }} <b>{{ elapsed }}</b></span>
        <span>{{ t.free }} <b>{{ space }}</b></span>
      </p>
      <p>
        {{ t.source[snapshot.mode] }}
        <template v-if="!quick && snapshot.inputId"> · {{ shortDeviceId(snapshot.inputId) }}</template>
        <template v-if="snapshot.mode === 'loopback' && snapshot.micId">{{ t.included }}</template>
      </p>
      <p>{{ quick ? t.saved : t.tracks }}</p>
      <template v-if="info">
        <p>
          {{ info.id }} · {{ info.frames }} {{ n.frames }} · {{ t.start }} {{ info.startFrame }} · {{ t.applied }}
          {{ info.appliedFrame }}
        </p>
        <p>
          {{ t.queue }} {{ info.queueFrames }} / {{ info.capacityFrames }} {{ n.frames }} · {{ t.peak }}
          {{ info.highWaterFrames }} {{ n.frames }}
        </p>
      </template>
      <p v-if="info?.failure" role="alert">{{ t.failure }} · {{ info.failure }}</p>
    </details>
  </section>
</template>
<style scoped>
.native-record {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 14px;
  padding: 9px 14px;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.native-record strong {
  display: block;
  font: bold 1.3rem monospace;
  color: var(--accent);
}
.lv-record__head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.lv-record__head h2 {
  margin: 0;
  font-size: 16px;
}
.lv-record__state {
  padding: 1px 8px;
  color: #cfe4fb;
  background: #0d2942;
  border: 1px solid #2b5a7c;
  font:
    700 12px/1.6 Consolas,
    "Microsoft YaHei UI",
    monospace;
}
.lv-record__state.is-on {
  color: #2a0a15;
  background: var(--lv-pink);
  border-color: #ffd6e5;
}
.lv-record__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 12px;
  margin: 4px 0;
  color: var(--lv-muted);
  font-size: 12px;
  min-width: 0;
}
.lv-record__elapsed {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  flex: none;
  color: var(--lv-muted);
  font-size: 12px;
  white-space: nowrap;
}
.lv-record__elapsed b,
.lv-record__meta b {
  color: var(--lv-cyan);
  font:
    700 12px Consolas,
    monospace;
}
.lv-record__actions {
  flex: none;
  gap: 6px;
  margin: 0;
}
.lv-record__actions button {
  flex: none;
  min-height: 40px;
  padding: 0 12px;
  font-size: 13px;
}
.native-record > p {
  flex-basis: 100%;
  margin: 4px 0 0;
  font-size: 12px;
}
.lv-record__more {
  flex: 0 1 auto;
  margin: 0;
  border-top: 0;
}
.lv-record__more > summary {
  min-height: 40px;
  font-size: 12px;
  color: #9db9d6;
}
.lv-record__more[open] {
  flex-basis: 100%;
  padding-top: 6px;
  border-top: 1px solid var(--lv-line);
}
.lv-record__more p {
  font-size: 12px;
}
@media (max-width: 670px) {
  .lv-record__actions {
    flex: 1 1 100%;
  }
  .lv-record__actions button {
    flex: 1 1 90px;
    min-height: 44px;
  }
  .lv-record__more {
    flex: 1 1 100%;
  }
}
</style>
