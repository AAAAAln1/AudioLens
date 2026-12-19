<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
defineProps<{ title: string }>();
const root = ref<HTMLDetailsElement | null>(null);
function close() {
  if (root.value?.open) {
    root.value.open = false;
    root.value.querySelector("summary")?.focus({ preventScroll: true });
  }
}
function outside(e: Event) {
  if (root.value && e.target instanceof Node && !root.value.contains(e.target)) root.value.open = false;
}
onMounted(() => document.addEventListener("pointerdown", outside));
onBeforeUnmount(() => document.removeEventListener("pointerdown", outside));
</script>
<template>
  <details ref="root" class="tray" @keydown.esc.stop="close">
    <summary :aria-label="title">{{ title }}</summary>
    <div class="tray__body"><slot /></div>
  </details>
</template>
