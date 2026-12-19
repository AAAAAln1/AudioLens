<script setup lang="ts">
defineProps<{ complete: boolean; exporting: boolean }>();
</script>

<template>
  <svg class="delivery" viewBox="0 0 90 58" aria-hidden="true" shape-rendering="crispEdges">
    <path fill="#ffffff" d="M60 4h2v39h-2z" />
    <path fill="#181441" d="M62 4h11v2h10v15H72v-2H62z" />
    <path :fill="complete ? '#c0ff49' : '#ff81cc'" d="M62 5h10v2h10v13H72v-2H62z" />
    <path fill="#fff" d="M62 5h5v4h-5zm5 4h5v5h-5zm5-2h5v5h-5zm5 5h5v4h-5zm-5 4h5v4h-5zm-10-2h5v4h-5z" />
    <path fill="#7df4fc" d="M7 13h2v4h3v2H9v4H7v-4H4v-2h3zm64 16h2v2h2v2h-2v2h-2v-2h-2v-2h2z" />
    <path fill="#ff8ecd" d="M11 26h3v3h-3zm44-23h2v2h-2zM6 6h2v2H6z" />
    <g class="delivery__cat">
      <image href="../art/cassette-cat.png" width="64" height="56" x="9" y="2" />
      <path fill="#0a0b2d" d="M18 35h46v20H18z" />
      <path fill="#a99bff" d="M19 35h44v18H19z" />
      <path fill="#4d41a8" d="M20 36h42v16H20z" />
      <path fill="#070928" d="M21 37h40v13H21z" />
      <path fill="#8bebff" d="M22 38h4v3h-4zm0 4h4v3h-4zm0 4h4v3h-4z" />
      <path fill="#ff85c7" d="M56 38h4v3h-4zm0 4h4v3h-4zm0 4h4v3h-4z" />
      <path v-if="complete" fill="#c0ff49" d="M35 42h3v2h2v-2h2v-2h2v-2h4v3h-2v2h-2v2h-2v2h-2v2h-2v-2h-2v-2h-1z" />
      <path
        v-else-if="exporting"
        class="delivery__levels"
        fill="#c0ff49"
        d="M33 41h2v5h-2zm4-2h2v9h-2zm4 3h2v3h-2zm4-2h2v7h-2z"
      />
      <path v-else fill="#c0ff49" d="M38 38h2v1h2v2h2v1h2v3h-2v1h-2v2h-2v1h-2z" />
      <path fill="#0a0b2d" d="M23 34h2v-2h7v1h2v2h1v4H23zm23 0h2v-2h7v1h2v2h1v4H46z" />
      <path fill="#fffaff" d="M24 35h2v-2h5v1h2v4h-9zm23 0h2v-2h5v1h2v4h-9z" />
      <path fill="#b8b0ff" d="M26 37h1v1h-1zm3 0h1v1h-1zm20 0h1v1h-1zm3 0h1v1h-1z" />
    </g>
  </svg>
</template>

<style scoped>
.delivery {
  position: absolute;
  width: 48%;
  height: 91%;
  right: 0;
  bottom: 4%;
  image-rendering: pixelated;
}
@media (prefers-reduced-motion: no-preference) {
  .delivery__levels {
    animation: delivery-levels 480ms steps(3) infinite alternate;
    transform-origin: center;
    transform-box: fill-box;
  }
  .video-dialog__scene--done .delivery__cat {
    animation: delivery-hop 460ms steps(5) 2;
  }
  @keyframes delivery-levels {
    to {
      transform: scaleY(0.4);
    }
  }
  @keyframes delivery-hop {
    48% {
      transform: translateY(-3px);
    }
  }
}
</style>
