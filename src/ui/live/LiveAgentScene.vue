<script setup lang="ts">
import { computed } from "vue";
import { liveText } from "../i18n/catalog/live";
import StudioCat from "../components/StudioCat.vue";
import PixelIcon from "../primitives/PixelIcon.vue";

const props = defineProps<{
  target: string;
  tip: string;
  caption: string;
  db: number | null;
  levels: readonly (number | null)[];
  compare: string;
  canCompare: boolean;
  action: string;
  disabled: boolean;
}>();
defineEmits<{ compare: []; tune: [] }>();
const skyline = [21, 32, 19, 17, 26, 12, 22, 13, 16, 20, 15, 24, 14, 18, 30, 21];
const towers = [5, 7, 4, 10, 13, 8, 6, 12, 9, 4];
// 两条电平线来自实际左右声道 RMS。没有读数时留空，不用模拟波形代替。
const meters = computed(() => [0, 1].map((channel) => {
  const amplitude = props.levels[channel];
  if (!amplitude || !Number.isFinite(amplitude) || amplitude <= 0) return 0;
  return Math.min(1, Math.max(0, 1 + 20 * Math.log10(amplitude) / 60));
}));
const readout = computed(() => props.db !== null && Number.isFinite(props.db) ? `${props.db.toFixed(1)} dBFS` : liveText.conversation.waiting);
</script>

<template>
  <section class="cat-level cat-level--ready dawn-scene" data-testid="live-agent-scene">
    <div class="cat-level__tip">
      <div class="cat-level__bubble">
        {{ tip }}
        <div class="cat-bands">
          <span>{{ caption }}</span>
          <PixelIcon name="headphones" />
        </div>
      </div>
    </div>
    <div class="cat-level__screen" aria-hidden="true">
      <svg viewBox="0 0 160 88" preserveAspectRatio="none" shape-rendering="crispEdges">
        <path fill="#ffba73" d="M114 8h15v2h5v3h3v4h3v5h2v14h-3v5h-4v4h-29v-4h-3v-5h-2V22h2v-5h3v-4h3v-3h5z" />
        <path fill="#fff1bf" d="M115 9h13v2h5v3h3v4h3v5h2v2h-39v-2h2v-5h3v-4h3v-3h5zM102 26h39v5h-39zm2 7h35v2h-35z" />
        <path fill="#ff9773" d="M103 36h38v2h-38zM106 40h32v2h-32z" />
        <path fill="#ffdeaf" d="M0 27h11v-3h7v-3h8v2h5v2h5v3h11v1H0zm83-9h10v-2h6v-2h7v2h5v2h12v1H83zM128 30h10v-2h6v-3h8v2h8v4h-32z" />
        <path fill="#f78b90" d="M0 30h52v1H0zm20 4h18v1H20zm115-2h25v1h-25z" />
        <path class="cat-level__stars" fill="#fffac9" d="M15 11h1v5h-1zM13 13h5v1h-5zM38 7h1v1h-1zM56 17h1v3h-1zM55 18h3v1h-3zM147 6h1v1h-1zM153 13h1v3h-1zM152 14h3v1h-3zM89 7h1v1h-1z" />
        <path fill="#a05a91" d="M0 41h7v-6h7v7h12v-5h5v-4h2v4h7v10h5v-7h9v6h42v-9h4v-3h1v3h4v9h6v-5h8v-3h6v7h8v-7h4v-6h2v6h3v6h9v-9h9v30H0z" />
        <g v-for="(height, i) in skyline" :key="i" :transform="`translate(${i * 10} ${65 - height})`">
          <path fill="#292458" d="M2 1v-5h2v-4h1v4h2v5z" />
          <rect width="10" :height="height" :fill="i % 2 ? '#252250' : '#413270'" />
          <path :fill="i % 3 ? '#9584de' : '#ffb483'" d="M1 2h3v1H1zM6 2h1v1H6zM2 6h1v1H2zM6 6h2v1H6zM1 9h2v1H1z" />
        </g>
        <path fill="#100f34" d="M0 64h160v24H0z" />
        <path stroke="#494281" fill="none" d="M0 67h160M0 71h160M0 77h160M0 85h160M56 65 6 88m61-23L39 88m41-23v23m13-23 28 23m-17-23 50 23" />
        <g v-for="(level, channel) in meters" :key="channel" :transform="channel ? 'translate(160 0) scale(-1 1)' : ''">
          <path fill="#100f34" d="M0 65h49v5H0zM0 61h8v-4h12v4h22v6H0z" />
          <path
v-for="(height, index) in towers" :key="index" :stroke="index % 3 ? '#72eaff' : '#ffb578'"
            stroke-width="3" stroke-dasharray="2 1" :d="`M${index * 5 + 1} 64v-${Math.round(height * (0.5 + level))}`" />
        </g>
        <path fill="#101031" d="M45 63h70v4h5v10h-4v4H44v-4h-4V67h5z" />
        <path fill="#aa90ee" d="M46 63h68v3h4v4H42v-4h4z" />
        <path fill="#ffdfa1" d="M42 68h76v2H42z" />
        <path fill="#5946a8" d="M43 71h74v5h-3v2H46v-2h-3z" />
        <path fill="#121338" d="M60 71h40v6H60z" />
        <path fill="#ffad69" d="M62 73h3v2h-3zm5 0h3v2h-3zm5 0h3v2h-3zm5 0h3v2h-3zm5 0h3v2h-3z" />
        <path fill="#6afaff" d="M46 72h8v2h-8zm60 0h8v2h-8z" />
      </svg>
      <StudioCat :pose="canCompare ? 'overwrite' : 'listen'" />
      <span class="cat-level__badge">LIVE <b>{{ liveText.conversation.diagnosis }}</b></span>
    </div>
    <div class="cat-deck">
      <div class="cat-deck__file">
        <PixelIcon name="note" /><span :title="target">{{ target }}</span><small>{{ readout }}</small>
      </div>
      <button type="button" :disabled="!canCompare" @click="$emit('compare')"><PixelIcon name="play" />{{ compare }}</button>
      <div class="dawn-scene__meters" :aria-label="liveText.conversation.levels">
        <span v-for="(value, i) in meters" :key="i"><i :style="{ width: `${value * 100}%` }" /></span>
      </div>
    </div>
    <div class="cat-mission">
      <button type="button" class="cat-mission__key" :disabled="disabled" @click="$emit('tune')">
        <PixelIcon name="studio" />{{ action }}<PixelIcon name="back" />
      </button>
    </div>
  </section>
</template>

<style scoped>
.dawn-scene {
  flex: none;
  --ice: #73ecff;
}
.dawn-scene .cat-level__tip {
  place-items: center;
  background: linear-gradient(var(--lv-panel), #28204c);
  font-size: 15px;
  padding: 10px 10px 0;
}
.dawn-scene .cat-level__bubble {
  width: min(100%, 236px);
  padding: 9px 14px 8px;
  background: #fff6e9;
  box-shadow: -4px 0 #fff6e9, 4px 0 #fff6e9, 0 4px #ffac70, 4px 4px #6e3a63;
}
.dawn-scene .cat-level__bubble::after {
  background: #fff6e9;
}
.dawn-scene .cat-bands {
  font-weight: 600;
  color: #72425c;
}
.dawn-scene .cat-level__screen {
  position: relative;
  flex: none;
  height: clamp(130px, 20vh, 202px);
  overflow: hidden;
  background: radial-gradient(ellipse at 76% 33%, #ffb661ad, transparent 34%),
    linear-gradient(#28204c, #664278 17%, #ed8286 37%, #ffc782 54%, #403168 69%);
  box-shadow: 0 2px #f49c78, 0 4px #090a1d;
}
.dawn-scene .cat-level__screen .studio-cat {
  width: 36%;
  height: 64%;
  bottom: 20%;
  left: 32%;
  filter: drop-shadow(0 2px #171432);
}
.dawn-scene .cat-level__badge {
  font-size: 10px;
  padding: 3px 5px;
  background: #121331;
  color: var(--lv-sun);
  box-shadow: -2px 0 var(--lv-sun);
}
.dawn-scene .cat-deck {
  padding-block: 13px 2px;
}
.dawn-scene .cat-deck__file {
  font-size: 13px;
}
.dawn-scene .cat-deck button {
  padding: 0 9px;
  min-height: 34px;
  color: var(--ice);
  border-color: #516299;
  background: #242954;
}
.dawn-scene__meters {
  display: grid;
  gap: 4px;
  padding: 6px;
  background: #090c25;
}
.dawn-scene__meters span {
  height: 8px;
  background: #333958;
  -webkit-mask: repeating-linear-gradient(90deg, #000 0 3px, transparent 3px 5px);
  mask: repeating-linear-gradient(90deg, #000 0 3px, transparent 3px 5px);
}
.dawn-scene__meters i {
  display: block;
  height: 100%;
  background: var(--ice);
}
.dawn-scene .cat-mission__key {
  min-height: 44px;
  color: #161c29;
  font-size: 15px;
  background: var(--color-accent);
  border-color: #ffdda8;
  box-shadow: inset 0 2px #fff6, 0 3px #aa5639, 0 5px #080927;
}
.dawn-scene .cat-mission__key:active:enabled {
  transform: translateY(2px);
  box-shadow: 0 1px #aa5639;
}
@container assistant (max-height: 680px) {
  .dawn-scene .cat-level__screen { height: 124px; }
  .dawn-scene .cat-level__tip { padding-top: 4px; }
  .dawn-scene .cat-level__bubble { padding-block: 5px; }
  .dawn-scene .cat-mission__key { min-height: 36px; }
}
</style>
