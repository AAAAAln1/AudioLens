<script setup lang="ts">
import { computed } from "vue";

const props = defineProps<{ kind: "local" | "cloud" | "other"; modelId?: string }>();

// 让同一型号在编辑器和选择器有一致的标记，改名不会影响图案。
const stamp = computed(() => {
  let seed = 0;
  for (const char of props.modelId ?? "") seed = (Math.imul(31, seed) + char.charCodeAt(0)) >>> 0;
  const eyes = ["M7 10h2v4H7zM15 10h2v4h-2z", "M6 11h4v2H6zM14 11h4v2h-4z", "M6 10h4v4H6zM14 10h4v4h-4z"];
  const ears = [
    "M4 3h4v4H4zM16 3h4v4h-4z",
    "M6 2h2v2H6zM8 4h2v3H8zM16 2h2v2h-2zM14 4h2v3h-2z",
    "M10 1h4v3h-4zM11 4h2v3h-2z",
  ];
  return { color: seed % 5, eyes: eyes[(seed >>> 6) % eyes.length]!, ears: ears[(seed >>> 12) % ears.length]! };
});
</script>

<template>
  <svg
    class="model-mark"
    :data-kind="kind"
    viewBox="0 0 24 24"
    fill="currentColor"
    shape-rendering="crispEdges"
    aria-hidden="true"
  >
    <g v-if="modelId" class="model-mark__stamp" :data-tone="stamp.color">
      <path :d="stamp.ears" />
      <path d="M4 6h16v2h2v10h-2v2H4v-2H2V8h2z" />
      <path d="M4 8h16v8H4zM0 10h2v6H0zM22 10h2v6h-2zM6 20h4v2H6zM14 20h4v2h-4z" fill="var(--color-inset)" />
      <path :d="stamp.eyes" />
      <path d="M6 20h4v2H6zM14 20h4v2h-4zM0 10h2v6H0zM22 10h2v6h-2z" opacity=".72" />
    </g>
    <g v-else-if="kind === 'local'">
      <path
        d="M4 4h16v16H4zM6 6v12h12V6zM7 1h2v3H7zM11 1h2v3h-2zM15 1h2v3h-2zM7 20h2v3H7zM11 20h2v3h-2zM15 20h2v3h-2zM1 7h3v2H1zM1 11h3v2H1zM1 15h3v2H1zM20 7h3v2h-3zM20 11h3v2h-3zM20 15h3v2h-3z"
        fill-rule="evenodd"
      />
      <path d="M8 11h2v4H8zM11 8h2v7h-2zM14 10h2v5h-2z" />
    </g>
    <path
      v-else-if="kind === 'cloud'"
      d="M8 4h8v2h2v3h3v2h2v7h-2v2H3v-2H1v-7h2V9h3V6h2zM8 6v5H3v7h18v-7h-5V6zM7 13h2v2H7zM11 13h2v2h-2zM15 13h2v2h-2z"
      fill-rule="evenodd"
    />
    <path v-else d="M2 4h20v16H2zM4 6v12h16V6zM7 8h2v2H7zM9 10h2v3H9zM7 13h2v2H7zM12 13h5v2h-5z" fill-rule="evenodd" />
  </svg>
</template>
