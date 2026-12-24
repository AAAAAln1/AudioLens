<script setup lang="ts">
defineProps<{ pose: "listen" | "replace" | "reset" | "overwrite" }>();
</script>

<template>
  <svg class="studio-cat" :data-pose="pose" viewBox="0 0 40 36" shape-rendering="crispEdges" aria-hidden="true">
    <g fill="#0a0b36">
      <path d="M6 3h7v2h3v2h8V5h3V3h7v12h2v9h-3v3h-4v2H11v-2H7v-3H4v-9h2z" />
      <path fill="var(--studio-cat-rim, #a594ff)" d="M8 5h4v2h3v2h10V7h3V5h4v10h2v8h-3v2h-4v2H12v-2H9v-2H6v-8h2z" />
      <path fill="var(--studio-cat-coat, #fffaff)" d="M9 6h2v2h3v2h12V8h3V6h2v10h1v6h-3v2H11v-2H8v-6h1z" />
      <path fill="#ff91cb" d="M10 9h2v2h2v1h-4zm20 0h-2v2h-2v1h4zM10 19h4v2h-4zm16 0h4v2h-4z" />
      <path fill="var(--studio-cat-stripes, #b9baff)" d="M16 10h2v3h-2zm4 0h3v2h-3z" />
      <g v-if="pose === 'listen'" fill="var(--studio-cat-eyes, #0a0b36)">
        <path d="M12 16h2v1h3v1h-5zm16 0h-2v1h-3v1h5zM17 20h2v1h2v-1h2v1h-1v1h-4v-1h-1z" />
        <path fill="#67e5ff" d="M35 3h5v2h-3v5h-3V8h1zM1 6h3v1H2v5H0v-2h1z" />
      </g>
      <g v-else-if="pose === 'reset'" fill="var(--studio-cat-eyes, #0a0b36)">
        <path d="M12 14h3v-1h2v2h-5zm16 0h-3v-1h-2v2h5zM13 16h3v3h-3zm11 0h3v3h-3zm-6 5h4v2h-4z" />
        <path fill="#ffce73" d="M18 1h4v5h-4zm0 6h4v2h-4z" />
      </g>
      <g v-else fill="var(--studio-cat-eyes, #0a0b36)">
        <path d="M13 15h3v4h-3zm11 0h3v4h-3zm-7 5h2v1h2v-1h2v1h-1v1h-4v-1h-1z" />
        <path fill="#67e5ff" d="M13 15h2v2h-2zm11 0h2v2h-2z" />
      </g>
      <path d="M4 13h4v11H3v-2H1v-7h3zm28 0h4v2h3v7h-2v2h-5z" />
      <path fill="#7661ee" d="M4 14h3v9H4v-2H3v-5h1zm29 0h3v2h1v5h-1v2h-3z" />
      <path fill="#bdff46" d="M4 16h1v5H4zm31 0h1v5h-1z" />
      <g v-if="pose !== 'listen'">
        <path d="M8 24h24v11H8z" />
        <path fill="#9689ff" d="M9 25h22v9H9z" />
        <path d="M12 26h16v5H12zm4 6h8v2h-8z" />
        <path fill="#ff8ece" d="M14 27h3v3h-3z" />
        <path fill="#67e5ff" d="M23 27h3v3h-3z" />
        <path v-if="pose === 'reset'" fill="#ffce73" d="M18 27h1v3h-1zm3 0h1v3h-1z" />
        <path v-if="pose === 'replace'" fill="#67e5ff" d="M16 2h6V0h1v1h1v1h1v2h-1v1h-1v1h-1V4h-6z" />
      </g>
      <path v-else fill="#bdff46" d="M14 31h2v2h-2zm4-3h2v7h-2zm4 1h2v5h-2zm4 2h2v2h-2z" />
      <path d="M5 26h6v1h2v5H5zm24 0h6v6h-8v-5h2z" />
      <path fill="var(--studio-cat-coat, #fffaff)" d="M6 27h4v1h2v3H6zm24 0h4v4h-6v-3h2z" />
    </g>
  </svg>
</template>
