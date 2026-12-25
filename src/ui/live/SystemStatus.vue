<script setup lang="ts">
import { computed } from "vue";
import type { NativeSnapshot } from "../../app/live/nativeProtocol";
import type { NativeDevice } from "../../app/live/nativeSources";
import type { AuditionMode } from "../../app/live/systemEqualizer";
import { shortDeviceId } from "../../core/live/diagnosticsAdapters";
import { tuningControlsText as tc } from "../i18n/catalog/tuningControls";
import { nativeText as n } from "../i18n/catalog/native";
import { computerText as computer } from "../i18n/catalog/computerPlayback";

const props = defineProps<{
  snapshot: NativeSnapshot;
  sources: NativeDevice[];
  levels: NativeSnapshot["levels"];
  busy: boolean;
}>();
const emit = defineEmits<{ audition: [mode: AuditionMode] }>();
const t = n.quick;
const canSwitch = computed(
  () =>
    !props.busy &&
    props.snapshot.state === "running" &&
    !props.snapshot.emergency &&
    props.snapshot.recording === "off",
);
const system = computed(() => props.snapshot.mode === "loopback");
function name(id: string | null) {
  if (!id) return n.unknown;
  const label = props.sources.find((d) => d.id === id)?.label.trim();
  if (!label || label === id) return `${n.unknown} ${shortDeviceId(id)}`;
  // 耳机名后的驱动括号留给「设备与诊断」，状态条只显示叫得出的设备名。
  const shown = label.replace(/\s*\([^()]*(?:\([^()]*\)[^()]*)*\)\s*$/, "").trim() || label;
  return props.sources.filter((d) => d.label.trim() === label).length > 1
    ? `${shown} ${shortDeviceId(id)}`
    : shown;
}
// 状态条面向普通听众：虚拟声卡只说已接通，其余路由名原样保留。
function routeName(id: string | null) {
  const shown = name(id);
  return /cable|vb-audio/i.test(shown) ? tc.connected : shown;
}
// 读数过期时清空表头，静音的实测零值与缺测分别显示。
const meters = computed(() =>
  t.meters.map((label, i) => {
    const row = props.levels?.[i];
    if (!row) return { label, value: undefined, text: t.noReading };
    const peak = Math.max(row[2]!, row[3]!);
    const db = 20 * Math.log10(peak);
    return { label, value: Math.min(0, Math.max(-60, db)), text: `${peak ? db.toFixed(1) : "−∞"} dBFS` };
  }),
);
</script>
<template>
  <section class="lv-panel status" data-testid="system-status">
    <div class="status__route">
      <div>
        <h3>{{ system ? t.loopback : t.monitoring }}</h3>
        <span>{{ routeName(snapshot.inputId) }}</span>
      </div>
      <div>
        <h3>{{ t.output }}</h3>
        <span>{{ snapshot.outputSuppressed ? t.noOutput : name(snapshot.outputId) }}</span>
      </div>
      <div v-if="system">
        <h3>{{ t.mic }}</h3>
        <span v-if="snapshot.micId">{{ name(snapshot.micId) }} · {{ snapshot.micGainDb }} dB</span>
        <span v-else>{{ t.micOff }}</span>
      </div>
    </div>
    <div v-if="system && snapshot.outputSuppressed" class="lv-note" data-testid="silent-route">
      <strong>{{ t.suppressed }}</strong>
      <p v-if="snapshot.canRecord">{{ t.offlineCompare }}</p>
      <template v-if="snapshot.state === 'running' && !snapshot.emergency">
        <p>
          {{ t.transfer }} <span v-if="snapshot.micId">{{ t.micReminder }}</span>
        </p>
        <div class="lv-line">
          <button
            class="lv-primary"
            data-testid="switch-output"
            :disabled="!canSwitch"
            @click="emit('audition', 'loopback')"
          >
            {{ t.listenSwitch }}
          </button>
          <button data-testid="switch-file" :disabled="!canSwitch" @click="emit('audition', 'file')">
            {{ t.fileSwitch }}
          </button>
        </div>
      </template>
    </div>
    <template v-else-if="snapshot.takeover">
      <p v-if="snapshot.state === 'running' && !snapshot.emergency">{{ computer.running }}</p>
    </template>
    <p v-else>{{ system ? t.original : t.monitor }}</p>
    <p v-if="snapshot.micId">{{ t.mix }}</p>
    <div class="status__route">
      <div v-for="meter in meters" :key="meter.label" class="status__meter">
        <span>{{ meter.label }}</span
        ><output aria-live="off">{{ meter.text }}</output>
        <meter
          v-if="meter.value !== undefined"
          :aria-label="meter.label"
          :value="meter.value"
          min="-60"
          max="0"
          low="-12"
          high="-3"
          optimum="-18"
        />
      </div>
    </div>
  </section>
</template>
<style scoped>
.status {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 16px;
}
.status .lv-note {
  margin: 12px 0;
  flex-basis: 100%;
}
.status button {
  white-space: normal;
}
/* 单行 HUD：路由、说明、电平读数排成一条状态带，不再压住首屏插画 */
.status__route {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 16px;
  flex: 1 1 auto;
  min-width: 0;
}
.status__route > div:not(.status__meter) {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 6px;
  min-width: 0;
  padding-left: 8px;
  border-left: 2px solid var(--lv-cyan);
}
.status__route h3 {
  margin: 0;
  color: #a9c2dd;
  font:
    700 13px/1.6 Consolas,
    "Microsoft YaHei UI",
    monospace;
  letter-spacing: 0.04em;
}
.status__route > div > span {
  color: var(--lv-ink);
  font-size: 14.5px;
  font-weight: 700;
}
.status > p {
  flex: 1 1 170px;
  margin: 0;
  color: #b6cde5;
  font-size: 13px;
}
.status__route + .status__route {
  margin: 0;
  padding: 0 0 0 14px;
  border-top: 0;
  border-left: 1px dashed #2c5878;
}
.status__meter {
  display: grid;
  grid-template-columns: auto auto;
  align-items: baseline;
  gap: 1px 8px;
  min-height: 0;
  font-size: 12px;
  color: var(--lv-muted);
  font-variant-numeric: tabular-nums;
}
.status__meter > span {
  font-weight: 600;
  color: #a9c2de;
  font-size: 12px;
  white-space: nowrap;
}
.status__meter output {
  white-space: nowrap;
  color: var(--lv-cyan);
  font:
    700 13px Consolas,
    monospace;
}
.status__meter meter {
  width: 100%;
  grid-column: 1 / -1;
  height: 8px;
  appearance: none;
  background: transparent;
}
.status__meter meter::-webkit-meter-bar {
  height: 8px;
  background: #0a2238;
  border: 1px solid #265676;
  border-radius: 0;
}
.status__meter meter::-webkit-meter-optimum-value {
  background: repeating-linear-gradient(90deg, var(--lv-cyan) 0 6px, #0a1f32 6px 8px);
}
.status__meter meter::-webkit-meter-suboptimum-value {
  background: repeating-linear-gradient(90deg, #8fb2ff 0 6px, #0a1f32 6px 8px);
}
@media (max-width: 1060px) {
  .status__route {
    flex: 1 1 100%;
  }
  .status__route + .status__route {
    padding-left: 0;
    border-left: 0;
    flex-basis: 100%;
  }
}
</style>
