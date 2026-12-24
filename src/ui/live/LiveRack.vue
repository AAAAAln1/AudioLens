<script setup lang="ts">
import type { Patch } from "../../core/live/parameters";
import ParameterRack from "./ParameterRack.vue";

defineProps<{ values: Patch; rate: number; disabled: boolean }>();
defineEmits<{ edit: [patch: Patch] }>();

const groups = [
  { title: "电平 / 声像", color: "var(--lv-cyan)", ids: ["input.gainDb", "level", "pan", "mute", "solo"] },
  { title: "语音清理", color: "var(--lv-blue)", ids: ["hpfOn", "hpf", "gateOn", "gate", "noise", "essOn", "ess"] },
  { title: "压缩", color: "var(--lv-sun)", ids: ["compOn", "threshold", "ratio", "attack", "release", "makeup"] },
  { title: "响度音色", color: "var(--lv-pink)", ids: ["speech", "bass", "treble", "width", "auto", "target"] },
  {
    title: "闪避",
    color: "var(--lv-cyan)",
    ids: ["side", "duck", "duckThreshold", "duckDepth", "duckAttack", "hold", "duckRelease"],
  },
  { title: "发送", color: "var(--lv-blue)", ids: ["pre", "send0", "send1", "send2"] },
];
const hints = [
  "输入增益、推子、左右位置、静音与独听",
  "高通、噪声门、降噪与齿音抑制",
  "阈值、压缩比、启动与释放",
  "人声、低音、高音、空间与自动音量",
  "说话时压低背景音乐的音量",
  "推子前、节目、耳机与录制总线的发送量",
];
</script>

<template>
  <div class="lv-strips lv-levels__grid">
    <details v-for="(group, index) in groups" :key="group.title" class="lv-level lv-strips__group" :style="{ '--tone': group.color }">
      <summary class="lv-level__sum">
        <span class="lv-level__no" aria-hidden="true">0{{ index + 1 }}</span>
        <span class="lv-level__body">
          <strong class="lv-level__name">{{ group.title }}</strong>
          <span class="lv-level__hint">{{ hints[index] }}</span>
        </span>
        <span class="lv-level__go" aria-hidden="true">进入</span>
      </summary>
      <section class="lv-level__panel">
        <ParameterRack :ids="group.ids" :values="values" :rate="rate" :disabled="disabled" @edit="$emit('edit', $event)" />
      </section>
    </details>
  </div>
</template>
