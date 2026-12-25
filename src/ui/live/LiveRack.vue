<script setup lang="ts">
import type { Patch } from "../../core/live/parameters";
import { tuningControlsText as tc } from "../i18n/catalog/tuningControls";
import ParameterRack from "./ParameterRack.vue";

defineProps<{ values: Patch; rate: number; disabled: boolean }>();
defineEmits<{ edit: [patch: Patch] }>();

const groups = [
  { ...tc.levelPan, color: "var(--lv-cyan)", ids: ["input.gainDb", "level", "pan", "mute", "solo"] },
  { ...tc.cleanup, color: "var(--lv-blue)", ids: ["hpfOn", "hpf", "gateOn", "gate", "noise", "essOn", "ess"] },
  { ...tc.compression, color: "var(--lv-sun)", ids: ["compOn", "threshold", "ratio", "attack", "release", "makeup"] },
  { ...tc.tone, color: "var(--lv-pink)", ids: ["speech", "bass", "treble", "width", "auto", "target"] },
  {
    ...tc.ducking,
    color: "var(--lv-cyan)",
    ids: ["side", "duck", "duckThreshold", "duckDepth", "duckAttack", "hold", "duckRelease"],
  },
  { ...tc.sends, color: "var(--lv-blue)", ids: ["pre", "send0", "send1", "send2"] },
];
</script>

<template>
  <div class="lv-strips lv-levels__grid">
    <details v-for="(group, index) in groups" :key="group.title" class="lv-level lv-strips__group" :style="{ '--tone': group.color }">
      <summary class="lv-level__sum">
        <span class="lv-level__no" aria-hidden="true">0{{ index + 1 }}</span>
        <span class="lv-level__body">
          <strong class="lv-level__name">{{ group.title }}</strong>
          <span class="lv-level__hint">{{ group.hint }}</span>
        </span>
        <span class="lv-level__go" aria-hidden="true">{{ tc.enter }}</span>
      </summary>
      <section class="lv-level__panel">
        <ParameterRack :ids="group.ids" :values="values" :rate="rate" :disabled="disabled" @edit="$emit('edit', $event)" />
      </section>
    </details>
  </div>
</template>
