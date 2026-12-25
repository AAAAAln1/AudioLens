<script setup lang="ts">
import LensMark from "../primitives/LensMark.vue";
import PixelIcon from "../primitives/PixelIcon.vue";
import { liveText as l } from "../i18n/catalog/live";
import DawnScene from "./DawnScene.vue";
import "./live.css";
import "./rooftop.css";

defineProps<{ locked: boolean; level: number; compact?: boolean; ribbon?: boolean; title?: string }>();
defineEmits<{ back: [] }>();
function follow(event: PointerEvent) {
  if (event.pointerType !== "mouse") return;
  const banner = event.currentTarget as HTMLElement;
  const box = banner.getBoundingClientRect();
  banner.style.setProperty("--gaze", `${Math.round(6 * ((event.clientX - box.left) / box.width - 0.6))}px`);
}
</script>
<template>
  <div class="lv-top">
    <div class="lv-top__brand" aria-label="AudioLens Live" role="img">
      <LensMark />
      <svg
        class="lv-top__logo"
        viewBox="0 0 78 11"
        aria-hidden="true"
        fill="currentColor"
        fill-rule="evenodd"
        shape-rendering="crispEdges"
      >
        <path d="M2 0h5v1h1v1h1v9H6V8H3v3H0V2h1V1h1zm1 2v4h3V2zM10 3h3v6h3V3h3v8h-7v-1h-2z" />
        <path d="M26 0h3v11h-7v-1h-2V5h1V4h1V3h4zm-3 5v4h3V5zM30 0h3v2h-3zm0 3h3v8h-3z" />
        <path d="M36 3h5v1h2v6h-2v1h-5v-1h-2V4h2zm1 2v4h3V5zM44 0h3v9h5v2h-8z" />
        <path
          d="M55 3h5v1h1v4h-6v1h6v2h-7v-1h-1V4h2zm0 2v1h4V5zM62 3h7v1h1v7h-3V5h-2v6h-3zM72 3h6v2h-5v1h4v1h1v3h-1v1h-6V9h5V8h-4V7h-1V4h1z"
        />
      </svg>
      <b>LIVE</b>
    </div>
    <button class="lv-link lv-top__back" data-testid="live-back" :disabled="locked" :title="l.navigation.back" @click="$emit('back')">
      <PixelIcon name="back" />{{ l.studio }}<PixelIcon name="moon" class="lv-top__moon" />
    </button>
    <slot name="nav" />
  </div>
  <header
    class="lv-hero"
    :class="{ 'lv-hero--compact': compact, 'lv-hero--ribbon': ribbon }"
    @pointermove="follow"
    @pointerleave="($event.currentTarget as HTMLElement).style.removeProperty('--gaze')"
  >
    <DawnScene :level="level" />
    <div class="lv-hero__inner">
      <div class="lv-hero__copy">
        <div class="lv-hero__stage">
          <span><PixelIcon name="flag" /> {{ l.navigation.live }}</span><i /> {{ l.navigation.rooftop }}
        </div>
        <h1 v-if="title && title !== l.title">{{ title }}</h1>
        <h1 v-else>
          <span class="lv-hero__name">{{ l.title }}</span
          ><img src="../art/live-title.png" alt="" width="139" height="30" />
        </h1>
        <slot />
      </div>
    </div>
    <slot name="ribbon" />
  </header>
</template>
