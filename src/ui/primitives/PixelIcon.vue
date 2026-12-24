<script setup lang="ts">
const shapes = {
  studio: "M1 3h2v10H1zm4-2h2v14H5zm4 4h2v6H9zm4-3h2v12h-2zM0 6h4v4H0zm4 4h4v3H4zm4-7h4v4H8zm4 5h4v3h-4z",
  folder: "M1 2h6v1h1v1h7v2H7V5H6V4H2v8h1V7h13v3h-1v2h-1v2H0V2zm4 7v3h7v-1h1V9z",
  keyboard: "M0 3h16v11H0zm1.5 1.5v8h13v-8zM3 6h1.5v1.5H3zm3 0h1.5v1.5H6zm3 0h1.5v1.5H9zm3 0h1v1.5h-1zM4 10h8v1.5H4z",
  settings:
    "M6 0h4v2h2V1h2v2h1v2h-1v1h2v4h-2v1h1v2h-1v2h-2v-1h-2v2H6v-2H4v1H2v-2H1v-2h1v-1H0V6h2V5H1V3h1V1h2v1h2zm1 3H5v1H4v2H3v4h1v2h2v1h4v-1h2v-2h1V6h-1V4h-2V3zM6 6h4v4H6z",
  sun: "M7 0h2v3H7zm0 13h2v3H7zM0 7h3v2H0zm13 0h3v2h-3zM2 2h2v2H2zm10 0h2v2h-2zM2 12h2v2H2zm10 0h2v2h-2zM6 4h4v1h1v1h1v4h-1v1h-1v1H6v-1H5v-1H4V6h1V5h1zm0 2v4h4V6z",
  moon: "M6 1h4v1H8v3H7v3h1v2h2v1h3v-1h2v2h-2v2h-3v1H5v-1H3v-2H1V9H0V6h1V4h2V2h3z",
  upload: "M7 1h2v2h2v2h2v2h-3V6H9v5H7V6H6v1H3V5h2V3h2zM1 10h2v3h10v-3h2v5H1z",
  play: "M3 1h2v1h2v1h2v2h2v1h2v1h2v2h-2v1h-2v1H9v2H7v1H5v1H3z",
  note: "M5 4h3V3h3V2h4v10h-1v1h-3v-1h-1v-2h1V9h2V5h-3v1H7v8H6v1H2v-1H1v-3h1v-1h3z",
  single: "M7 1h2v2h3v2h2v3h-2V7H9v6H8v1H7v1H3v-1H2v-3h1v-1h1V9h3z",
  star: "M7 1h2v4h2v2h4v2h-4v2H9v4H7v-4H5V9H1V7h4V5h2z",
  flag: "M2 1h2v1h5v1h5v7H9V9H4v5h2v1H1v-1h1z",
  lock: "M5 1h6v2h2v4h1v8H2V7h1V3h2zm0 2v4h6V3zm2 6v4h2V9z",
  back: "M6 1h3v2H7v2H5v2h10v2H5v2h2v2h2v2H6v-2H4v-2H2V9H0V7h2V5h2V3h2z",
  headphones:
    "M5 1h6v1h2v2h2v3h1v7h-2v1h-4V8h4V6h-2V4h-2V3H6v1H4v2H2v2h4v7H2v-1H0V7h1V4h2V2h2zM2 10v3h2v-3zm10 0v3h2v-3z",
  mic: "M6 0h4v1h1v8h-1v1H6V9H5V1h1zM2 6h2v4h2v1h4v-1h2V6h2v5h-2v1h-2v1H9v1h3v2H4v-2h3v-1H6v-1H4v-1H2z",
  tab: "M0 1h16v14H0zm2 5v7h12V6zm0-3v1h2V3zm4 0v1h2V3z",
  mute: "M0 6h3V5h1V4h1V3h1V2h2v12H6v-1H5v-1H4v-1H3v-1H0zm10-1h2v2h2V5h2v2h-2v2h2v2h-2V9h-2v2h-2V9h2V7h-2z",
  curve: "M0 10h2V7h2V5h2v2h2v2h2V7h2V4h2V2h2v4h-2v3h-2v2h-2v1H8v-1H6V9H4v3H0z",
  pause: "M3 2h4v12H3zm6 0h4v12H9z",
  reset: "M5 2h7v2h2v2h1v5h-2v2h-2v1H5v-2H3v-2h2v1h2v1h3v-1h2V9h1V7h-1V5h-2V4H6v2h2v2H1V1h2v3h2z",
};

defineProps<{ name: keyof typeof shapes }>();
</script>

<template>
  <svg class="pixel-icon" width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <path :d="shapes[name]" :fill-rule="name === 'studio' ? 'nonzero' : 'evenodd'" />
  </svg>
</template>
