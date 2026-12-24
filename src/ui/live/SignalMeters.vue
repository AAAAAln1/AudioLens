<script setup lang="ts">
import type { Reading } from "../../core/live/analysis";
import { liveText as l } from "../i18n/catalog/live";
defineProps<{ reading: Reading | null }>();
const db = (v: number | null) => (v === null ? "-∞" : v.toFixed(1));
</script>
<template>
  <section class="lv-meters" :aria-label="l.meter">
    <article v-for="(title, i) in l.tap" :key="title" :data-testid="`meter-${i}`">
      <h3>
        {{ title }} <small v-if="reading?.meters[i]?.ready">{{ db(reading.meters[i]!.lufs) }} LUFS · 3s</small>
      </h3>
      <template v-if="reading?.meters[i]">
        <div v-for="(c, j) in reading.meters[i]!.channels" :key="j" class="lv-meters__row">
          <span>{{ j ? "R" : "L" }}</span
          ><meter
            min="-72"
            max="0"
            low="-60"
            high="-3"
            optimum="-12"
            :value="c.levelDb ?? -72"
            :aria-label="`${title} ${j ? 'R' : 'L'} RMS`"
          />
          <output>{{ db(c.levelDb) }} dBFS</output>
          <small>{{ l.peak }} {{ db(c.peakDb) }} · {{ l.hold }} {{ db(c.holdDb) }} {{ c.clipped ? l.clip : "" }}</small>
        </div>
        <div class="lv-meters__bars" aria-hidden="true">
          <i
            v-for="(v, k) in reading.meters[i]!.channels[0]!.spectrum"
            :key="k"
            :style="{ height: Math.min(100, Math.max(0, 100 + 25 * Math.log10(v))) + '%' }"
          />
        </div>
      </template>
      <p v-else>{{ l.idle }}</p>
    </article>
  </section>
</template>
