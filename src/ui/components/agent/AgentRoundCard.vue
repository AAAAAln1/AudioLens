<script setup lang="ts">
import { computed, ref, watch } from "vue";
import AuditionChange from "./AuditionChange.vue";
import { studioAgent as s } from "../../i18n/catalog/studioAgent";
import AppButton from "../../primitives/AppButton.vue";
import PixelIcon from "../../primitives/PixelIcon.vue";
import StudioCat from "../StudioCat.vue";
import AuditionWaveform from "./AuditionWaveform.vue";
import { useAudition, type AuditionProps } from "./useAudition";
import "../../styles/audition.css";

const props = defineProps<
  AuditionProps & {
    detail: "concise" | "standard" | "technical";
    blindLabels: "on" | "off";
    busy?: boolean;
    confirm?: boolean;
  }
>();
const emit = defineEmits<{
  claim: [];
  select: [candidateId: string];
  withdraw: [];
  continue: [mode: "explore" | "lighter" | "stronger" | "half"];
  reject: [reason: "none" | "inaudible" | "original_better"];
  commit: [candidateId: string];
  listen: [id: string, seconds: number];
  actual: [roundId: string, actual: boolean];
}>();
const {
  current,
  playing,
  blocked,
  pending,
  loop,
  actual,
  note,
  late,
  position,
  duration,
  heard,
  play,
  pauseAudition,
  seek,
  toggleLoop,
  toggleActual,
} = useAudition(
  props,
  () => emit("claim"),
  (id, seconds) => emit("listen", id, seconds),
);
const expanded = ref(false);
const revealed = ref(false);
const ready = computed(() =>
  props.round.candidates.filter((c) => c.status === "ready").sort((a, b) => a.slot - b.slot),
);
const failed = computed(() => props.round.candidates.filter((c) => c.status === "failed"));
const selected = computed(() => ready.value.find((c) => c.id === props.round.selectedId));
const tracks = computed(() => [
  { id: "original", slot: "original", label: s.original },
  ...ready.value.map((c) => ({ id: c.id, slot: c.slot, label: s.option(c.slot) })),
]);
const blind = computed(() => props.blindLabels === "on" && !revealed.value && !selected.value);
const equalReason = computed(() =>
  actual.value
    ? s.reasons["LOUDNESS_MODE"]
    : (s.reasons[props.round.equalLoudnessReason ?? ""] ?? props.round.equalLoudnessReason),
);
const modes = ["explore", "lighter", "stronger", "half"] as const;
const reasons = ["none", "inaudible", "original_better"] as const;
const playback = computed(() => {
  if (playing.value) return s.listening;
  if (position.value >= duration.value) return s.atEnd;
  return heard.value.size ? s.paused : s.unheard;
});
function time(samples: number) {
  const seconds = Math.floor(samples / props.round.sampleRate);
  const tenths =
    duration.value < props.round.sampleRate * 10 ? `.${Math.floor((samples * 10) / props.round.sampleRate) % 10}` : "";
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}${tenths}`;
}
function toggleHistory() {
  expanded.value = !expanded.value;
  if (!expanded.value) pauseAudition();
}
function changeGain() {
  toggleActual();
  if (props.isActive) emit("actual", props.round.roundId, actual.value);
}
watch(
  () => props.isActive,
  () => {
    expanded.value = false;
  },
);
defineExpose({ pauseAudition });
</script>
<template>
  <article class="agent-round audition-deck" :data-testid="`agent-round-${round.roundNumber}`" :data-active="isActive">
    <header class="agent-round__head audition-deck__head">
      <StudioCat v-if="isActive" :pose="playing ? 'listen' : selected ? 'replace' : 'overwrite'" />
      <div class="audition-deck__title">
        <strong>{{ isActive ? s.clipTitle : s.round(round.roundNumber) }}</strong>
        <span>{{ round.rangeLabel }}</span>
      </div>
      <div class="audition-deck__state">
        <b v-if="isActive">{{ s.round(round.roundNumber) }}</b>
        <span>{{ round.appliedToWhole ? s.appliedLabel : isActive ? s.unchanged : s.history }}</span>
      </div>
    </header>
    <p v-if="round.commitState === 'failed'" role="alert">{{ s.failed }}</p>
    <p v-else-if="round.stale && !round.appliedToWhole">{{ s.stale }}</p>
    <button
      v-if="!isActive"
      type="button"
      class="agent-round__summary"
      data-testid="agent-replay"
      :aria-expanded="expanded"
      @click="toggleHistory"
    >
      {{ selected ? s.picked(selected.slot) : s.noneSelected }} · {{ s.replay }}
    </button>
    <div v-if="isActive || expanded" class="agent-round__body">
      <div class="agent-round__tracks audition-deck__keys" role="group" :aria-label="s.tracks" :title="s.playingHint">
        <button
          v-for="track in tracks"
          :key="track.id"
          type="button"
          class="agent-round__track"
          :aria-pressed="current === track.id"
          :data-testid="`agent-track-${track.slot}`"
          @click="play(track.id)"
        >
          <PixelIcon v-if="current === track.id && playing" name="headphones" />
          <PixelIcon v-else name="play" />{{
            typeof track.slot === "number" ? s.auditionTrack(track.slot) : track.label
          }}
          <span v-if="heard.has(track.id)" class="agent-round__heard" :title="s.played" :aria-label="s.played" />
        </button>
      </div>
      <div class="agent-round__controls">
        <div class="agent-round__transport">
          <button
            v-if="pending"
            type="button"
            class="agent-round__unlock"
            data-testid="agent-pause-main"
            @click="play(current, true)"
          >
            {{ s.pauseMain }}
          </button>
          <button
            v-else-if="blocked"
            type="button"
            class="agent-round__unlock"
            data-testid="agent-enable-audio"
            @click="play(current)"
          >
            {{ s.enable }}
          </button>
          <button
            v-else
            type="button"
            class="agent-round__play"
            data-testid="agent-play"
            :aria-label="playing ? s.pause : s.play"
            :title="playing ? s.pause : s.play"
            @click="playing ? pauseAudition() : play(current)"
          >
            <PixelIcon :name="playing ? 'pause' : 'play'" />
          </button>
          <AuditionWaveform
            :track="current"
            :get-audio="getAudio"
            :duration="duration"
            :position="position"
            :sample-rate="round.sampleRate"
            :time-text="s.timeAt(time(position), time(duration))"
            @seek="seek"
          />
        </div>
        <div class="agent-round__readout">
          <span>{{ playback }} · {{ tracks.find((track) => track.id === current)?.label }}</span>
          <time
            ><b>{{ time(position) }}</b> / {{ time(duration) }}</time
          >
        </div>
      </div>
      <div class="agent-round__monitor">
        <button type="button" :aria-pressed="loop" data-testid="agent-loop" @click="toggleLoop">
          <PixelIcon name="reset" />{{ s.loop }}
        </button>
        <button
          type="button"
          :aria-pressed="actual"
          :aria-label="actual ? s.useEqual : s.useActual"
          :title="s.sameVolume"
          data-testid="agent-actual-loudness"
          @click="changeGain"
        >
          <PixelIcon name="studio" />{{ actual || !round.equalLoudnessGroup ? s.actual : s.equal }}
        </button>
      </div>
      <p v-if="note" role="status">{{ note }}</p>
      <p v-if="late" role="status">{{ late }}</p>
      <p v-if="equalReason">{{ equalReason }}</p>
      <p v-if="round.singleVersionReason">{{ round.singleVersionReason }}</p>
      <p v-for="c in failed" :key="c.id">
        {{ s.option(c.slot) }} {{ s.unavailableOption }} · {{ c.failureMessage ?? c.failureCode }}
      </p>
      <details
        v-if="ready.length || round.notes.length"
        class="agent-round__details"
        data-testid="agent-candidate-details"
        :open="confirm || detail === 'technical'"
      >
        <summary>
          {{ s.details }}<span v-if="round.notes.length">{{ s.notesCount(round.notes.length) }}</span>
          <span v-else-if="!blind">{{ round.directionLabel }}</span>
        </summary>
        <p v-if="round.notes.length" class="agent-round__notes">{{ round.notes.join(" · ") }}</p>
        <p v-if="!blind && round.notes.length">{{ round.directionLabel }}</p>
        <button
          v-if="blindLabels === 'on' && !selected"
          type="button"
          data-testid="agent-reveal-labels"
          @click="revealed = !revealed"
        >
          {{ revealed ? s.hide : s.reveal }}
        </button>
        <div v-for="c in ready" :key="c.id" class="agent-round__item">
          <strong>{{ s.option(c.slot) }}</strong> · {{ blind ? s.blind : c.changeLabel }}
          <p v-if="!blind && detail !== 'concise' && c.summary.remeasure">
            {{ s.loudness }} {{ c.summary.remeasure.variant.lufs.toFixed(1) }} LUFS · {{ s.peak }}
            {{ c.summary.remeasure.variant.truePeakDbtp.toFixed(1) }} dBTP · {{ s.sibilance }}
            {{ c.summary.remeasure.variant.sibilanceRatio.toFixed(2) }}
          </p>
        </div>
      </details>
      <div v-if="isActive && !round.stale && !round.appliedToWhole" class="agent-round__decision">
        <p v-if="round.commitState === 'committing'" role="status">{{ s.committing }}</p>
        <template v-else-if="selected">
          <strong>{{ s.chosen(selected.slot) }} {{ heard.has(selected.id) ? "" : s.unheard }}</strong>
          <ul
            class="agent-round__diff"
            data-testid="agent-local-diff"
            tabindex="-1"
            :aria-label="s.parameters(selected.summary.effectiveChanges.length)"
          >
            <AuditionChange
              v-for="change in selected.summary.effectiveChanges"
              :key="change.key"
              :change="change"
              :technical="detail === 'technical'"
            />
          </ul>
          <details class="agent-round__fine" :open="detail === 'technical'">
            <summary>{{ s.tweak }}</summary>
            <div class="agent-round__tweak">
              <AppButton
                v-for="mode in modes"
                :key="mode"
                size="sm"
                variant="secondary"
                :disabled="Boolean(busy)"
                :data-testid="mode === 'explore' ? 'agent-continue' : `agent-${mode}`"
                @click="emit('continue', mode)"
              >
                {{ s[mode] }}
              </AppButton>
            </div>
          </details>
          <p class="agent-round__notes">{{ s.hint }}</p>
          <div class="agent-round__actions audition-deck__commit">
            <AppButton
              size="sm"
              variant="ghost"
              data-testid="agent-withdraw"
              :disabled="Boolean(busy)"
              @click="emit('withdraw')"
            >
              {{ s.withdraw }}
            </AppButton>
            <AppButton
              size="sm"
              variant="primary"
              data-testid="agent-apply-whole"
              :disabled="busy || !round.canCommit"
              @click="emit('commit', selected.id)"
            >
              {{ s.apply(selected.slot) }}
            </AppButton>
          </div>
        </template>
        <template v-else>
          <div class="agent-round__question">
            <strong>{{ s.chooseTitle }}</strong
            ><span>{{ s.chooseHint }}</span>
          </div>
          <div class="agent-round__actions audition-deck__keys">
            <AppButton
              v-for="c in ready"
              :key="c.id"
              size="sm"
              variant="secondary"
              :disabled="Boolean(busy)"
              :data-testid="`agent-select-${c.slot}`"
              @click="emit('select', c.id)"
            >
              <PixelIcon v-if="playing && current === c.id" name="headphones" />
              {{ s.choose(c.slot) }}
            </AppButton>
          </div>
          <div class="agent-round__feedback">
            <AppButton
              v-for="reason in reasons"
              :key="reason"
              size="sm"
              variant="ghost"
              :disabled="Boolean(busy)"
              :data-testid="`agent-reject-${reason === 'original_better' ? 'original' : reason}`"
              @click="emit('reject', reason)"
            >
              {{ s[reason] }}
            </AppButton>
          </div>
        </template>
      </div>
      <p v-else-if="round.appliedToWhole">{{ s.committed }}</p>
    </div>
  </article>
</template>
