<script setup lang="ts">
import { computed, reactive, watch } from "vue";
import { effectSpecs, effectState, type EffectId, type EffectLevel } from "../../core/live/webEffects";
import type { Patch } from "../../core/live/parameters";
import { liveText as l } from "../i18n/catalog/live";
import { webText as w } from "./webText";

const props = defineProps<{ params: Patch; base: Patch; disabled: boolean }>();
const emit = defineEmits<{ set: [id: EffectId, level: EffectLevel | 0] }>();
const choices = reactive<Record<EffectId, EffectLevel>>({
  clarity: 2,
  bass: 2,
  soft: 2,
  steady: 2,
  wide: 2,
  deess: 2,
});
const rows = computed(() =>
  effectSpecs.map((spec) => ({
    spec,
    state: effectState(spec.id, props.params, props.base),
    choice: choices[spec.id],
  })),
);
watch(
  () => [props.params, props.base],
  () => {
    for (const spec of effectSpecs) {
      const state = effectState(spec.id, props.params, props.base);
      if (state.active && state.level) choices[spec.id] = state.level;
    }
  },
  { immediate: true },
);
function toggle(spec: (typeof effectSpecs)[number], active: boolean) {
  if (props.disabled) return;
  emit("set", spec.id, active ? 0 : choices[spec.id]);
}
function change(spec: (typeof effectSpecs)[number], event: Event) {
  const level = Number((event.target as HTMLSelectElement).value) as EffectLevel;
  choices[spec.id] = level;
  if (props.disabled) return;
  if (effectState(spec.id, props.params, props.base).active) emit("set", spec.id, level);
}
function remove(spec: (typeof effectSpecs)[number]) {
  choices[spec.id] = 2;
  if (!props.disabled) emit("set", spec.id, 0);
}
function status(row: (typeof rows.value)[number]) {
  if (!row.state.active) return w.effectOff;
  if (row.state.custom || !row.state.level) return w.effectCustom;
  return `${w.effectOn} · ${l.levels[row.state.level - 1]}`;
}
</script>

<template>
  <section class="web-effects" data-testid="web-effects">
    <h3>{{ w.effectsTitle }}</h3>
    <p>{{ w.effectsHint }}</p>
    <div class="web-effects__grid">
      <article
        v-for="row in rows"
        :key="row.spec.id"
        class="web-effects__row"
        :class="{ 'web-effects__row--active': row.state.active }"
        :data-testid="`web-effect-${row.spec.id}`"
      >
        <button
          type="button"
          :disabled="disabled"
          :aria-pressed="row.state.active"
          :data-testid="`web-effect-toggle-${row.spec.id}`"
          @click="toggle(row.spec, row.state.active)"
        >
          {{ row.spec.name }}
        </button>
        <small>{{ row.spec.purpose }}</small>
        <output :data-testid="`web-effect-state-${row.spec.id}`">{{ status(row) }}</output>
        <label>
          {{ w.effectLevel }}
          <select
            :value="row.choice"
            :disabled="disabled"
            :aria-label="`${row.spec.name} ${w.effectLevel}`"
            :data-testid="`web-effect-level-${row.spec.id}`"
            @change="change(row.spec, $event)"
          >
            <option v-for="(label, i) in l.levels" :key="label" :value="i + 1">{{ label }}</option>
          </select>
        </label>
        <button
          type="button"
          :disabled="disabled"
          class="lv-link"
          :aria-label="`${w.removeEffect} ${row.spec.name}`"
          :data-testid="`web-effect-remove-${row.spec.id}`"
          @click="remove(row.spec)"
        >
          {{ w.removeEffect }}
        </button>
      </article>
    </div>
  </section>
</template>

<style scoped>
.web-effects__grid {
  display: grid;
  gap: 10px;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  margin: 14px 0 0;
}
.web-effects__row {
  display: grid;
  grid-template-columns: 1fr auto;
  align-items: center;
  gap: 8px;
  padding: 12px;
  background: var(--lv-panel);
  border: 1px solid var(--lv-line);
  box-shadow: inset 3px 0 var(--lv-line);
}
.web-effects__row--active {
  box-shadow: inset 3px 0 var(--lv-cyan);
}
.web-effects__row button:first-child {
  justify-self: start;
}
.web-effects__row small {
  grid-column: 1 / -1;
  color: var(--lv-muted);
  font-size: 13px;
}
.web-effects__row output {
  grid-area: 1 / 2;
  text-align: right;
  font-size: 13px;
  color: var(--lv-muted);
}
.web-effects__row--active output {
  color: var(--lv-cyan);
}
.web-effects__row label {
  gap: 8px;
  font-size: 14px;
}
.web-effects__row button:last-child {
  justify-self: end;
}
@media (max-width: 1020px) {
  .web-effects__grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 695px) {
  .web-effects__grid {
    grid-template-columns: 1fr;
  }
}
</style>
