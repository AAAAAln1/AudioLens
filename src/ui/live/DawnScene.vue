<script setup lang="ts">
import { useId } from "vue";
import sky from "../art/daybreak.png";
import cat from "../art/dawn-cat.png";
import mixer from "../art/dawn-mixer.png";
import midnight from "../art/midnight.png";
import StudioCat from "../components/StudioCat.vue";

defineProps<{ level?: number; direction?: "dawn" | "night" }>();
// 转场和控制台并存时，光线渐变只引用各自的场景。
const id = useId();
</script>
<template>
  <svg
    viewBox="0 0 760 196"
    preserveAspectRatio="xMidYMax slice"
    class="dawn"
    :data-direction="direction"
    aria-hidden="true"
    shape-rendering="crispEdges"
  >
    <defs>
      <linearGradient :id="`${id}-sky`" x2="0" y2="1">
        <stop stop-color="#0e102b" />
        <stop offset="1" stop-color="#323271" />
      </linearGradient>
      <linearGradient :id="`${id}-shade`">
        <stop stop-color="#080b21" />
        <stop offset="1" stop-color="#080b21" stop-opacity="0" />
      </linearGradient>
    </defs>
    <path :fill="`url(#${id}-sky)`" d="M0 0H760V196H0Z" />
    <g v-if="direction" class="dawn__night">
      <image class="dawn__moon" :href="midnight" width="760" height="196" preserveAspectRatio="xMidYMid slice" />
      <g class="dawn__white"><StudioCat pose="listen" x="455" y="48" width="160" height="148" /></g>
    </g>
    <g class="dawn__sun">
      <image :href="sky" width="760" height="196" />
      <path class="dawn__warm" fill="#fff3da" d="M416 74h45v1h-45zM631 95h31v1h-31zM623 39h19v1h-19z" />
      <g v-if="!direction" class="dawn__trails" fill="none" stroke-width="1.4">
        <path stroke="#8cf9fa" d="M202 33h16v-2h6v-3h10v-2h8v-4h12v-3h8v-3h4m6-1h3M388 56h14v-3h38v-3h22m-5 3h7" />
        <path stroke="#ff799e" d="M307 129h15v-2h8v-4h14v1h9m10 0h10M641 97h20v4h32m-11 3h22v4h16" />
        <path
          fill="#fff3bb"
          d="M261 11h2v4h4v2h-4v4h-2v-4h-4v-2h4zm162 59h2v4h4v2h-4v4h-2v-4h-4v-2h4zm237 4h2v3h3v2h-3v3h-2v-3h-3v-2h3z"
        />
      </g>
      <image :href="mixer" x="394" y="35" width="270" height="161" />
      <!-- 设备面板只显示收到的峰值。没有读数时保留熄灭的刻度。 -->
      <g v-for="i in 9" :key="i" :transform="`translate(${487 + i * 6},164)`">
        <path
          d="M0 0h2v2H0zM3 0h2v2H3zM0 4h2v2H0zM3 4h2v2H3z"
          :fill="level && level > i / 10 ? '#bcff97' : '#373965'"
        />
      </g>
    </g>
    <g class="dawn__cat">
      <g class="dawn__head">
        <image :href="cat" x="394" y="35" width="270" height="161" />
        <path fill="#73ffdf" d="M573 91h2v5h-2zm3-3h2v10h-2zm3-3h2v16h-2zm3 4h2v8h-2zm3 2h2v4h-2z" />
        <g class="dawn__blink">
          <path fill="#11152f" d="M486 83h16v18h-16zM524 83h16v18h-16z" />
          <path fill="none" stroke="#ffd780" stroke-width="2" d="M488 92l3 2h6l3-2m26 0 3 2h6l3-2" />
        </g>
      </g>
      <path
        class="dawn__note"
        fill="#75fff0"
        d="M440 82h4v-1h4v-1h4v13h-2v2h-5v-4h3v-1h1v-6l-6 1v11h-2v1h-5v-4h2v-1h2z"
      />
      <path class="dawn__note dawn__note--high" fill="#ff82ac" d="M618 49h3v2h3v2h2v4h-3v-2h-2v8h-2v2h-5v-5h4z" />
    </g>
    <path :fill="`url(#${id}-shade)`" d="M0 0H376V196H0Z" />
  </svg>
</template>
<style scoped>
.dawn {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  image-rendering: pixelated;
  pointer-events: none;
}
.dawn__note {
  filter: drop-shadow(0 2px #251447);
}
.dawn__blink {
  opacity: 0;
}
@media (prefers-reduced-motion: no-preference) {
  .dawn:not([data-direction]) .dawn__head {
    transform: translateX(var(--gaze, 0));
    transition: transform 160ms steps(3);
  }
  .dawn:not([data-direction]) .dawn__trails {
    animation: glint 6s steps(3) infinite;
  }
  .dawn:not([data-direction]) .dawn__blink {
    animation: blink 5.6s steps(1) infinite;
  }
  .dawn:not([data-direction]) .dawn__note {
    animation: float-note 3s steps(5) infinite alternate;
  }
  .dawn:not([data-direction]) .dawn__note--high {
    animation-delay: -2.2s;
  }
  .dawn[data-direction="night"] {
    --play-direction: reverse;
  }
  .dawn[data-direction] :is(.dawn__sun, .dawn__cat, .dawn__white) {
    animation: sunrise var(--crossing) steps(12) var(--play-direction, normal) both;
  }
  .dawn[data-direction] .dawn__cat {
    animation-name: arrive;
  }
  .dawn[data-direction] .dawn__white {
    animation-name: depart;
  }
}
@keyframes glint {
  0%,
  100% {
    opacity: 0.55;
  }
  48% {
    opacity: 1;
    transform: translateX(-3px);
  }
}
@keyframes blink {
  49%,
  80% {
    opacity: 1;
  }
  52%,
  82% {
    opacity: 0;
  }
}
@keyframes float-note {
  to {
    transform: translate(2px, -5px);
  }
}
@keyframes sunrise {
  0%,
  25% {
    transform: translateY(70px);
    opacity: 0;
  }
  70%,
  100% {
    transform: translateY(0);
    opacity: 1;
  }
}
@keyframes depart {
  0%,
  12% {
    transform: translateY(0);
    opacity: 1;
  }
  19% {
    transform: translateY(-8px);
  }
  38%,
  100% {
    transform: translateY(128px);
    opacity: 0;
  }
}
@keyframes arrive {
  0%,
  55% {
    transform: translateY(104px);
    opacity: 0;
  }
  80% {
    transform: translateY(-6px);
    opacity: 1;
  }
  92%,
  100% {
    transform: translateY(0);
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .dawn[data-direction="night"] :is(.dawn__sun, .dawn__cat) {
    opacity: 0;
  }
}
</style>
