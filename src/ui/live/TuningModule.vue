<script setup lang="ts">
import { computed } from "vue";
import type { Patch } from "../../core/live/parameters";
import TuningInstrument from "./TuningInstrument.vue";

const props = defineProps<{
  card: { index: number; title: string; ids: string[]; changed: boolean };
  params: Patch;
  expanded: boolean;
}>();
const db = (value?: number) => value === undefined ? "—" : `${value > 0 ? "+" : ""}${value} dB`;
const summary = computed(() => {
  const p = props.params;
  if (!props.card.ids.length) return "设备不支持";
  switch (props.card.index) {
    case 0:
      return `输入 ${db(p["input.gainDb"])} · 总音量 ${db(p.level)}`;
    case 1: {
      const count = p.graphic31 ? 31 : 10;
      const adjusted = props.card.ids.some((id) => id.startsWith(`g${count}.`) && p[id]);
      return `${count} 段 · ${p.eqOff ? "已旁路" : adjusted ? "已调节" : "平直"}`;
    }
    case 2: {
      const enabled = props.card.ids.filter((id) => id.endsWith(".on") && p[id]).length;
      return p.peOff ? "已旁路" : `已启用 ${enabled} / 8 段`;
    }
    case 3: {
      const enabled = ["hpfOn", "gateOn", "essOn"].filter((id) => p[id]).length;
      return `降噪 ${db(p.noise)} · ${enabled} 项开启`;
    }
    case 4:
      if (p.compOn) return `阈值 ${p.threshold} dBFS · ${p.ratio}:1`;
      return p.auto ? `自动音量 · ${p.target} LUFS` : "压缩关闭";
    default: {
      const pan = p.pan;
      const position = pan === undefined ? "—" : pan === 0 ? "居中" : `${pan < 0 ? "左" : "右"} ${Math.round(Math.abs(pan) * 100)}%`;
      return `${position} · ${p.mute ? "已静音" : `节目 ${p.send0 ?? "—"}%`}`;
    }
  }
});
</script>

<template>
  <button
    class="tuning-module"
    :class="{ 'tuning-module--changed': card.changed }"
    :data-testid="`tuning-module-${card.index + 1}`"
    type="button"
    :aria-expanded="expanded"
    :aria-label="[card.title, summary, card.changed && '已调整'].filter(Boolean).join('，')"
    aria-controls="lv-level-detail"
  >
    <span class="tuning-module__face">
      <span class="tuning-module__index" aria-hidden="true">
        0{{ card.index + 1 }}<span v-if="card.changed">已调整</span>
      </span>
      <span class="tuning-module__art"><TuningInstrument :index="card.index" :params="params" /></span>
      <span class="tuning-module__copy">
        <strong>{{ card.title }}<i v-if="card.changed" aria-hidden="true" /></strong>
        <span class="tuning-module__summary">
          <template v-for="(part, index) in summary.split(' · ')" :key="index">
            <span v-if="index" class="tuning-module__divider"> · </span><span>{{ part }}</span>
          </template>
        </span>
      </span>
      <svg class="tuning-module__arrow" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2 8h12m-5-5 5 5-5 5" fill="none" stroke="currentColor" stroke-width="2" />
      </svg>
    </span>
  </button>
</template>

<style scoped>
.lv button.tuning-module {
  --signal: var(--lv-sun);
  container-type: size;
  padding: 0;
  display: grid;
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
  place-items: stretch;
  min-height: 64px;
  text-align: left;
  color: var(--lv-ink);
  border: 1px solid var(--lv-line-2);
  border-radius: 3px;
  background: var(--lv-raised);
}
.lv button.tuning-module--changed {
  --signal: var(--lv-cyan);
  border-color: #41738c;
}
.lv button.tuning-module:hover:not(:disabled),
.lv button.tuning-module[aria-expanded='true'],
.lv button.tuning-module:focus-visible {
  background: var(--lv-hover);
  border-color: var(--lv-sun);
  outline-offset: -2px;
}
.tuning-module__face {
  position: relative;
  align-self: stretch;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  padding: 4px 10px;
  min-width: 0;
  overflow: hidden;
}
.tuning-module__index {
  display: none;
  align-items: center;
  gap: 8px;
  color: var(--signal);
  font: 700 14px/1 Consolas, monospace;
  letter-spacing: 0.08em;
}
.tuning-module__index span {
  font: 600 12px/1.4 'Microsoft YaHei UI', sans-serif;
  letter-spacing: 0;
}
.tuning-module--changed .tuning-module__face::before {
  content: '';
  position: absolute;
  left: 0;
  top: 21%;
  height: 58%;
  width: 3px;
  background: var(--signal);
}
.tuning-module__art {
  flex: none;
  width: 32%;
  max-width: 132px;
  height: 100%;
}
.tuning-module__copy {
  display: grid;
  min-width: 0;
  gap: 5px;
}
.tuning-module__copy strong {
  font-size: 15px;
  line-height: 1.25;
  font-weight: 700;
}
.tuning-module__copy i {
  display: inline-block;
  width: 8px;
  height: 4px;
  margin: 0 0 4px 7px;
  border: solid var(--signal);
  border-width: 0 0 2px 2px;
  transform: rotate(-45deg);
}
.tuning-module__summary {
  color: var(--lv-muted);
  font-weight: 500;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  line-height: 1.45;
  text-wrap: balance;
}
.tuning-module__arrow {
  flex: none;
  margin-left: auto;
  width: 16px;
  color: var(--lv-faint);
}
.tuning-module--changed .tuning-module__summary { color: #98e6f9; }
.tuning-module:is(:hover, :focus-visible, [aria-expanded='true']) .tuning-module__arrow {
  color: var(--lv-sun);
}
@media (prefers-reduced-motion: no-preference) {
  .tuning-module__arrow { transition: transform 140ms ease-out; }
  .tuning-module:hover .tuning-module__arrow { transform: translateX(3px); }
}
/* 高度充足时用左侧铭牌配右侧设备，缩短窗口时切回紧凑图标行。 */
@container (min-width: 295px) and (min-height: 120px) {
  .tuning-module__face {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 49%;
    grid-template-rows: auto 1fr;
    gap: 4px 0;
    padding: clamp(12px, 4cqw, 28px);
    background: linear-gradient(115deg, transparent 54%, #131633 54%, #10132d 100%);
  }
  .tuning-module__index { display: flex; min-height: 18px; }
  .tuning-module__copy i { display: none; }
  .tuning-module__art {
    position: relative;
    grid-column: 2;
    grid-row: 1 / 3;
    width: 100%;
    max-width: none;
    min-height: 0;
    height: 100%;
    align-self: center;
  }
  .tuning-module__copy { gap: clamp(6px, 2cqw, 16px); }
  .tuning-module__copy strong { font-size: clamp(17px, 4.6cqw, 26px); }
  .tuning-module__summary { font-size: clamp(12px, 3.2cqw, 17px); }
  .tuning-module__arrow {
    position: absolute;
    right: 4%;
    top: 8%;
    width: clamp(16px, 3.4cqw, 24px);
  }
}
@container (max-width: 285px) {
  .tuning-module__face { padding-inline: 6px; gap: 5px; }
  .tuning-module__art { width: 30%; }
  .tuning-module__copy strong { font-size: 14px; }
  .tuning-module__summary { font-size: 11.5px; }
  .tuning-module__arrow { display: none; }
}
@container (max-width: 215px) {
  .tuning-module__copy { gap: 2px; }
  .tuning-module__copy strong { font-size: 13px; }
  .tuning-module__summary { font-size: 11px; line-height: 1.25; display: grid; }
  .tuning-module__divider { display: none; }
}
@container (max-width: 158px) {
  .tuning-module__art { width: 25%; }
  .tuning-module__summary { display: none; }
}
@container (max-width: 124px) {
  .tuning-module__face { justify-content: center; }
  .tuning-module__art { display: none; }
}
</style>
