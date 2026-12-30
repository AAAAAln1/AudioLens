<script setup lang="ts">
import { computed } from "vue";
import { bandEdgesHz } from "../../../../config/reference-curve.json";
import type { EffectiveChange } from "../../../core/agent/vnext/candidates";
import { PARAM_SCHEMA_MAP } from "../../../core/params/schema";
import { studioAgent as s } from "../../i18n/catalog/studioAgent";
const props = defineProps<{ change: EffectiveChange; technical: boolean }>();
const definition = computed(() => PARAM_SCHEMA_MAP[props.change.key]);
const curve = computed(() => {
  const { before, after } = props.change;
  if (definition.value?.type !== "array17" || !Array.isArray(before) || !Array.isArray(after)) return null;
  const delta = after.map((value, index) => value - before[index]);
  const extent = Math.max(1, ...delta.map(Math.abs));
  const points = delta.map((d, i) => `${5 + i * 10},${18 - (d * 15) / extent}`).join(" ");
  const edits = delta.flatMap((d, i) =>
    d === 0
      ? []
      : [
          {
            range: `${bandEdgesHz[i]}–${bandEdgesHz[i + 1]} Hz`,
            from: before[i],
            to: after[i],
          },
        ],
  );
  return { points, edits };
});
function label(value: unknown) {
  if (typeof value === "boolean") return value ? s.enabled : s.disabled;
  const unit = definition.value?.unit;
  return typeof value === "number" && unit && unit !== "—" ? `${value} ${unit}` : String(value);
}
</script>
<template>
  <li v-if="curve" class="agent-pending__row curve-change">
    <div>
      <strong>{{ change.key === "eq.target" ? s.eqDiff : definition?.label }}</strong
      ><small>{{ s.bands(curve.edits.length) }}</small>
    </div>
    <svg viewBox="0 0 170 36" role="img" :aria-label="s.proValues" preserveAspectRatio="none">
      <path d="M0 18H170" stroke="var(--color-border-strong)" stroke-dasharray="2 2" />
      <polyline :points="curve.points" stroke="currentColor" stroke-width="2" fill="none" />
    </svg>
    <details :open="technical">
      <summary>{{ s.proValues }}</summary>
      <code>{{ change.key }}</code>
      <div v-for="band in curve.edits" :key="band.range">
        <span>{{ band.range }}</span
        ><span>{{ band.from }} → {{ band.to }} dB</span>
      </div>
    </details>
  </li>
  <li v-else class="agent-pending__row">
    <span
      >{{ definition?.label }}<small>{{ change.key }}</small></span
    ><span>{{ label(change.before) }}</span
    ><span>→</span><span>{{ label(change.after) }}</span>
  </li>
</template>
<style scoped>
.agent-round__diff .agent-pending__row.curve-change {
  grid-template-columns: minmax(100px, auto) minmax(0, 1fr);
  column-gap: 12px;
  row-gap: 0;
}
.curve-change svg {
  width: 100%;
  height: 40px;
  color: var(--deck-signal);
  background: var(--color-inset);
}
.curve-change details {
  grid-column: 1/-1;
  color: var(--color-text-secondary);
}
.curve-change details div {
  display: flex;
  justify-content: space-between;
  font-family: var(--font-mono);
}
</style>
