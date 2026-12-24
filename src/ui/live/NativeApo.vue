<script setup lang="ts">
import { computed, ref, watch } from "vue";
import ParameterRack from "./ParameterRack.vue";
import type { NativeSnapshot } from "../../app/live/nativeProtocol";
import type { Patch } from "../../core/live/parameters";
import { errors, type ApoReasonCode, type Receipt } from "../../core/live/protocol";
import { nativeText as n } from "../i18n/catalog/native";

const props = defineProps<{
  snapshot: NativeSnapshot;
  receipt?: Receipt | undefined;
  pending: boolean;
  disabled: boolean;
  muting: boolean;
  clearing: boolean;
  error?: string | undefined;
  output: string;
}>();
const emit = defineEmits<{ edit: [patch: Patch]; clear: [] }>();
const t = n.apo;
const apo = computed(() => props.snapshot.apo!);
const confirmClear = ref(false);
watch(
  () => props.snapshot.apo?.emergencyLatched,
  (latched) => {
    if (!latched) confirmClear.value = false;
  },
);
watch(
  () => props.snapshot.sessionId,
  () => {
    confirmClear.value = false;
  },
);
const reason = computed(() => {
  const code = apo.value.reasonCode as ApoReasonCode | null;
  return code ? t.reason[code] : "";
});
const modeText = (mode: 0 | 1 | 2) => t.modes[String(mode) as "0" | "1" | "2"];
const gainText = (db: number) => `${db > 0 ? "+" : ""}${db} dB`;
const actualText = computed(() =>
  apo.value.actualMode === 1 ? `${modeText(1)} · ${gainText(apo.value.actualGainDb)}` : modeText(apo.value.actualMode),
);
const errorText = computed(() => {
  const code = props.error;
  if (!code) return "";
  if (code === "NETWORK" || code === "UNCONFIRMED") return n[code];
  return Object.hasOwn(errors, code) ? errors[code as keyof typeof errors] : code;
});
function clear() {
  if (!confirmClear.value || props.clearing || props.muting || !apo.value.attached || !apo.value.emergencyLatched)
    return;
  emit("clear");
}
</script>
<template>
  <section class="lv-panel apo" data-testid="native-apo">
    <div class="lv-line">
      <h2>{{ t.title }}</h2>
      <strong role="status" data-testid="apo-state">{{ apo.attached ? t.attached : t.notAttached }}</strong>
    </div>
    <p>{{ t.scope }}</p>
    <p data-testid="apo-output">{{ t.target }} · {{ output }}</p>
    <template v-if="!apo.attached">
      <p class="lv-note" role="alert" data-testid="apo-not-attached">{{ t.notAttached }} · {{ reason }}</p>
    </template>
    <template v-else>
      <p data-testid="apo-actual">{{ t.mode }} · {{ actualText }}</p>
      <p>{{ t.actualGain }} · {{ gainText(apo.actualGainDb) }}</p>
      <p>{{ t.version }} · {{ apo.actualVersion }} / {{ apo.desiredVersion }}</p>
      <p>
        {{ t.sampleRate }} {{ apo.sampleRate }} Hz · {{ t.channels }} {{ apo.channels }} · {{ t.processed }}
        {{ apo.actualProcessed }} · {{ t.frame }} {{ apo.actualFrame }}
      </p>
      <p data-testid="apo-lease">{{ t.lease }} · {{ apo.leaseActive ? t.leaseActive : t.leaseExpired }}</p>
      <p data-testid="apo-generation">
        {{ t.generation }} {{ apo.generation }} · {{ t.lockGeneration }} {{ apo.lockGeneration }} · {{ t.componentPid }}
        {{ apo.componentPid }}
      </p>
    </template>
    <p v-if="pending" role="status" class="lv-note" data-testid="apo-pending">{{ t.waiting }}</p>
    <div v-if="apo.attached && !apo.emergencyLatched" data-testid="apo-controls">
      <ParameterRack
        :key="`${snapshot.epoch}-${snapshot.revision}-${!!pending}`"
        :ids="['apo.eqOn', 'apo.eqGainDb']"
        :values="snapshot.params"
        :rate="snapshot.rate"
        :disabled="disabled || pending"
        @edit="emit('edit', $event)"
      />
    </div>
    <div v-if="apo.emergencyLatched" class="lv-note" data-testid="apo-latched" role="alert">
      <strong>{{ t.latched }}</strong>
      <p>{{ t.latchHelp }}</p>
      <label
        ><input
          v-model="confirmClear"
          type="checkbox"
          data-testid="apo-clear-confirm"
          :disabled="clearing || muting"
        />{{ t.confirmClear }}</label
      >
      <div class="lv-line">
        <button
          type="button"
          data-testid="apo-clear"
          :disabled="!confirmClear || clearing || muting || !apo.attached"
          @click="clear"
        >
          {{ clearing ? t.clearing : t.clear }}
        </button>
      </div>
    </div>
    <p v-if="receipt?.apo" data-testid="apo-receipt" role="status">
      {{ t.receipt }} · {{ t.version }} {{ receipt.apo.actualVersion }} / {{ receipt.apo.desiredVersion }} ·
      {{ t.frame }} {{ receipt.appliedFrame }} · {{ t.processed }} {{ receipt.apo.actualProcessed }}
    </p>
    <p v-else data-testid="apo-receipt">{{ t.noReceipt }}</p>
    <p v-if="errorText" class="lv-note" role="alert" data-testid="apo-error">{{ errorText }}</p>
  </section>
</template>
<style scoped>
.apo .lv-line {
  flex-wrap: wrap;
}
.apo label {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  margin: 8px 0;
}
.apo button {
  white-space: normal;
}
</style>
