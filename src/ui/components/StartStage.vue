<script setup lang="ts">
import { t } from "../i18n/zh-CN";
import PixelIcon from "../primitives/PixelIcon.vue";
import StageTitle from "./StageTitle.vue";

defineProps<{ disabled: boolean; dragging: boolean }>();
defineEmits<{ choose: []; demo: []; warm: [] }>();
</script>

<template>
  <div class="start-stage__copy">
    <div class="start-stage__eyebrow">
      <PixelIcon name="flag" />
      <span lang="en">STAGE 01</span><i aria-hidden="true"></i>{{ t("landing.product") }}
    </div>
    <StageTitle />
    <p class="start-stage__lead">
      {{ t("landing.description") }}<br /><span class="video-lead">{{ t("landing.fineTune") }}</span>
    </p>
    <div class="start-stage__actions">
      <button type="button" class="stage-key stage-key--select" :disabled="disabled" @click="$emit('choose')">
        <PixelIcon name="upload" />{{ dragging ? t("import.dropActive") : t("import.title") }}
      </button>
      <button
        type="button"
        class="stage-key stage-key--demo"
        data-testid="showcase"
        :disabled="disabled"
        @pointerenter="$emit('warm')"
        @focus="$emit('warm')"
        @touchstart="$emit('warm')"
        @click="$emit('demo')"
      >
        <PixelIcon name="play" />{{ t("landing.demo") }}
      </button>
    </div>
    <div id="drop-zone-hint" class="start-stage__formats">
      <span class="visually-hidden">{{ t("import.dropHint") }}</span>
      <span class="start-stage__drag">{{ t("landing.drop") }}</span>
      {{ t("import.formats") }}
    </div>
  </div>
  <div class="stage-scene">
    <div class="stage-scene__sky"></div>
    <svg class="stage-scene__signal" viewBox="0 0 112 48" aria-hidden="true" fill="none" shape-rendering="crispEdges">
      <path
        d="M0 24h4m3 0h16v-2h4v4h4v-2h3v-5h4v13h4V14h3v10h5v-4h5v9h4V9h4v30h4V2h4v44h4V13h4v12h4v-6h4v11h4V21h3v3h8m2 0h8"
      />
    </svg>
    <div class="stage-scene__set">
      <div class="stage-scene__ledge"></div>
      <button
        type="button"
        class="stage-scene__deck"
        :disabled="disabled"
        @pointerenter="$emit('warm')"
        @focus="$emit('warm')"
        @touchstart="$emit('warm')"
        @click="$emit('demo')"
      >
        <span class="stage-scene__label">{{ t("import.sample.melodic") }}</span>
        <span class="stage-scene__meter" aria-hidden="true"><i v-for="bar in 13" :key="bar" /></span>
      </button>
      <PixelIcon class="stage-scene__note stage-scene__note--left" name="note" />
      <PixelIcon class="stage-scene__note stage-scene__note--right" name="single" />
      <PixelIcon class="stage-scene__note stage-scene__note--high" name="note" />
      <PixelIcon class="stage-scene__star" name="star" />
    </div>
  </div>
  <div v-if="dragging" class="start-stage__target" aria-live="polite">
    <PixelIcon name="upload" />{{ t("import.dropActive") }}
  </div>
</template>
