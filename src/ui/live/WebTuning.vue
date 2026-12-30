<script setup lang="ts">
import { computed, ref } from "vue";
import { preset } from "../../core/live/parameters";
import { presetGoal, webPresetOrder } from "../../core/live/webListening";
import { tuningControlsText as tc } from "../i18n/catalog/tuningControls";
import { liveText as l } from "../i18n/catalog/live";
import PixelIcon from "../primitives/PixelIcon.vue";
import type { useLive } from "./live-actions";
import { webText as w } from "./webText";
import ParameterRack from "./ParameterRack.vue";
import WebCurve from "./WebCurve.vue";
import WebEffects from "./WebEffects.vue";
import WebSoundBook from "./WebSoundBook.vue";
import "./web-tuning.css";

const props = defineProps<{ controls: ReturnType<typeof useLive> }>();
const {
  session: s,
  audition: { temporary, uncertain },
  busy,
  current,
  strength,
  listenPreset,
  cue,
  presetInfo,
  movePreset,
  edit,
  curveGesture,
  effectBase,
  setEffect,
  applySound,
  restoreBuiltin,
} = props.controls;
const more = ref(false);
const disabled = computed(() => busy.value || !s.current);
const selected = computed(() => cue.value?.id ?? (s.params.bypass ? "flat" : current.value));
const intensity = computed(() => cue.value?.intensity ?? strength.value);
const display = computed(() => (cue.value ? { ...s.params, ...preset(cue.value.id, cue.value.intensity) } : s.params));
function choose(id: string, amount: number) {
  if (busy.value || !id) return;
  if (!s.current) {
    cue.value = id === "flat" && current.value === "flat" ? undefined : { id, intensity: amount };
    return;
  }
  void listenPreset(id, amount);
}
</script>
<template>
  <section class="tone">
    <div class="tone__bar" :class="{ 'tone__bar--loaded': s.current }">
      <h2><span class="lv-kicker">01</span>{{ l.preset }}</h2>
      <select
        class="tone__select"
        :value="selected"
        :disabled="busy"
        :aria-label="l.preset"
        @change="choose(($event.target as HTMLSelectElement).value, intensity)"
      >
        <option value="" disabled>{{ l.custom }}</option>
        <option v-for="(id, i) in webPresetOrder" :key="id" :value="id">{{ l.presets[i] }}</option>
      </select>
      <span v-if="!s.current && !cue" class="tone__hint">{{ w.preselect }}</span>
      <span
        v-else-if="cue || presetInfo"
        class="tone__hint"
        data-testid="web-preset-info"
        :title="cue ? '' : (presetInfo?.diff ?? '')"
      >
        {{ cue ? `${w.preview} · ${presetGoal(cue.id)}` : presetInfo?.goal }}
      </span>
      <label class="tone__level"
        >{{ l.strength }}
        <select
          :value="intensity"
          :disabled="busy || !selected || selected === 'flat'"
          :aria-label="l.strength"
          @change="choose(selected, Number(($event.target as HTMLSelectElement).value))"
        >
          <option v-for="(label, i) in l.levels" :key="label" :value="(i + 1) / 2">{{ label }}</option>
        </select>
      </label>
      <button
        v-if="s.current"
        class="tone__compare"
        data-testid="live-bypass"
        :aria-pressed="!!s.params.bypass"
        :disabled="disabled"
        @click="edit({ bypass: Number(!s.params.bypass) })"
      >
        {{ s.params.bypass ? w.resume : w.compare }}
      </button>
      <div class="tone__history" role="group" :aria-label="tc.history">
        <button class="lv-link" :disabled="busy || !s.history.length" @click="movePreset()">{{ l.undo }}</button>
        <button class="lv-link" :disabled="busy || !s.redo.length" @click="movePreset(true)">{{ l.redo }}</button>
      </div>
    </div>
    <div class="tone__keys" role="group" :aria-label="l.preset">
      <button
        v-for="(id, i) in webPresetOrder"
        :key="id"
        class="tone__key"
        :disabled="busy"
        :title="presetGoal(id)"
        :aria-pressed="selected === id"
        :aria-label="l.presets[i] ?? w.shortNames[i] ?? id"
        @click="choose(id, intensity)"
      >
        <i aria-hidden="true" :style="{ backgroundPositionX: `${(i * 100) / 9}%` }" />{{ w.shortNames[i] }}
      </button>
    </div>
    <div class="tone__desk">
      <div class="tone__faders">
        <div class="tone__bar">
          <h2><PixelIcon name="studio" />{{ w.quick }}</h2>
          <button class="lv-link" :aria-expanded="more" @click="more = !more">
            {{ w.more }} <b>{{ more ? "−" : "+" }}</b>
          </button>
        </div>
        <ParameterRack
          :ids="['speech', 'bass', 'treble', 'width']"
          :disabled="disabled"
          :values="display"
          :rate="s.rate"
          @edit="edit"
        />
      </div>
      <WebCurve :params="display" :rate="s.rate" :disabled="disabled || temporary" :gesture="curveGesture" />
    </div>
    <div v-show="more" class="lv-panel tone__more">
      <WebEffects :params="s.params" :base="effectBase" :disabled="disabled" @set="setEffect" />
    </div>
    <details class="lv-panel tone__save">
      <summary>{{ w.soundBook }}</summary>
      <WebSoundBook
        :params="s.params"
        :disabled="disabled || temporary || uncertain"
        :can-restore="!!s.current"
        @apply="applySound"
        @restore="restoreBuiltin"
      />
    </details>
  </section>
</template>
