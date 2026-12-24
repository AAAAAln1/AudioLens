<script setup lang="ts">
import { ref, watch } from "vue";
import { liveText as l } from "../i18n/catalog/live";
import DawnScene from "./DawnScene.vue";

const props = defineProps<{ live: boolean }>();
const duration = 1600;
const end = ref<() => void>();
const skip = ref<HTMLButtonElement>();

// 只观察已生效的切换。确认、文件交接和音频释放仍由各自的会话负责。
watch(
  () => props.live,
  (live, _, onCleanup) => {
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (motion?.matches) return;
    const timeout = window.setTimeout(finish, duration);
    function finish() {
      if (skip.value && document.activeElement === skip.value) {
        const target = live ? ".lv" : '[data-testid="open-live"]';
        document.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
      }
      cleanup();
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish();
      }
    }
    function interact(event: Event) {
      if (event.target !== skip.value) cleanup();
    }
    function cleanup() {
      end.value = undefined;
      window.clearTimeout(timeout);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", interact, true);
      motion?.removeEventListener?.("change", finish);
    }
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", interact, true);
    motion?.addEventListener?.("change", finish);
    onCleanup(cleanup);
    end.value = finish;
  },
);
</script>

<template>
  <div
    v-if="end"
    :key="String(live)"
    class="crossing"
    data-testid="mode-transition"
    :style="{ '--crossing': `${duration}ms` }"
  >
    <DawnScene :direction="live ? 'dawn' : 'night'" />
    <div class="crossing__label">
      <!-- 与 WorkbenchHeader 的 AudioLens 像素字形一致。 -->
      <svg viewBox="0 0 78 11" aria-hidden="true" fill="currentColor" fill-rule="evenodd" shape-rendering="crispEdges">
        <path d="M2 0h5v1h1v1h1v9H6V8H3v3H0V2h1V1h1zm1 2v4h3V2zM10 3h3v6h3V3h3v8h-7v-1h-2z" />
        <path d="M26 0h3v11h-7v-1h-2V5h1V4h1V3h4zm-3 5v4h3V5zM30 0h3v2h-3zm0 3h3v8h-3z" />
        <path d="M36 3h5v1h2v6h-2v1h-5v-1h-2V4h2zm1 2v4h3V5zM44 0h3v9h5v2h-8z" />
        <path
          d="M55 3h5v1h1v4h-6v1h6v2h-7v-1h-1V4h2zm0 2v1h4V5zM62 3h7v1h1v7h-3V5h-2v6h-3zM72 3h6v2h-5v1h4v1h1v3h-1v1h-6V9h5V8h-4V7h-1V4h1z"
        />
      </svg>
      <strong>{{ live ? l.title : l.studio }}</strong>
      <button ref="skip" type="button" aria-keyshortcuts="Escape" @mousedown.prevent @click="end?.()">
        {{ l.skip }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.crossing {
  position: fixed;
  z-index: 20;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
  background: #060a1cef;
  display: grid;
  align-items: center;
  justify-items: center;
  animation: crossing-out var(--crossing) steps(6) both;
}
.crossing::before {
  content: "";
  position: absolute;
  width: 100%;
  height: clamp(184px, 27vw, 375px);
  background: #0c1134;
  border-block: 2px solid #849cf2;
  box-shadow:
    0 10px #101b40,
    0 -10px #101b40;
}
.crossing .dawn {
  inset: 50% auto auto 50%;
  transform: translate(-50%, -50%);
  width: clamp(714px, 100%, 1454px);
  height: clamp(184px, 27vw, 375px);
  max-width: none;
}
.crossing__label {
  position: relative;
  display: grid;
  justify-items: start;
  align-content: center;
  gap: 8px;
  height: clamp(184px, 27vw, 375px);
  width: min(100%, 1454px);
  padding-left: 6%;
  box-sizing: border-box;
  background: linear-gradient(90deg, #080e26f7, #080e26cf 25%, transparent 60%);
  color: #fff4e5;
}
.crossing__label svg {
  width: clamp(104px, 19vw, 182px);
}
.crossing__label strong {
  color: #ffd19e;
  font-size: 16px;
  letter-spacing: 0.12em;
}
.crossing__label button {
  pointer-events: auto;
  cursor: pointer;
  min-height: 44px;
  padding: 0 14px;
  background: #191939;
  color: white;
  border: 1px solid #bfb4dc;
  border-radius: 2px;
  font-size: 14px;
  box-shadow: 0 3px #465481;
}
@keyframes crossing-out {
  0%,
  86% {
    opacity: 1;
  }
  100% {
    opacity: 0;
  }
}
@media (max-width: 600px) {
  .crossing .dawn {
    left: calc(73% - 125px);
  }
}
.crossing__label button:focus-visible {
  outline: 3px solid #ffda97;
  outline-offset: 2px;
}
@media (prefers-reduced-motion: reduce) {
  .crossing {
    display: none;
  }
}
</style>
