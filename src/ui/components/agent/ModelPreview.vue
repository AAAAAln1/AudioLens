<script setup lang="ts">
import { computed, inject } from "vue";
import { CUSTOM_EFFORTS, type ModelDraft } from "../../../core/llm/models";
import { t } from "../../i18n/zh-CN";
import StudioCat from "../StudioCat.vue";
import ModelMark from "./ModelMark.vue";

const props = defineProps<{
  draft: ModelDraft;
  provider: string;
  pending: string;
  failed: boolean;
  editing: boolean;
}>();
const title = computed(() => props.draft.name || props.draft.modelId.slice(0, 100) || t("models.unnamed"));
const host = computed(() => {
  try {
    return new URL(props.draft.url).host;
  } catch {
    return "";
  }
});
const status = computed(() => {
  if (props.failed) return "models.review";
  if (props.pending) return props.pending;
  if (!host.value) return "models.addAddress";
  if (!props.draft.modelId) return "models.addId";
  return props.editing ? "models.editing" : "models.pendingCheck";
});
const strength = computed(() => Object.keys(CUSTOM_EFFORTS).indexOf(props.draft.effort));
const live = inject("liveAssistant", false);
const towers = [23, 37, 27, 32, 24, 17, 21, 17, 19, 26, 24, 39, 29];
</script>

<template>
  <aside
    class="model-preview"
    :data-state="failed ? 'error' : pending ? 'loading' : 'idle'"
    :aria-label="t('models.preview')"
  >
    <div class="model-preview__strip">
      <span>{{ t("models.preview") }}</span>
      <span class="model-preview__state">{{ t(status) }}</span>
    </div>
    <div class="model-preview__identity">
      <ModelMark kind="other" :model-id="draft.modelId" />
      <div>
        <strong :title="title">{{ title }}</strong>
        <span :title="draft.modelId"
          >{{ provider || host || t("models.other")
          }}<template v-if="draft.modelId && draft.name && draft.name !== draft.modelId">
            · {{ draft.modelId }}</template
          ></span
        >
      </div>
    </div>
    <div class="model-preview__readout">
      <span>{{ t("models.effort") }}</span>
      <div aria-hidden="true"><i v-for="n in 5" :key="n" :class="{ lit: n <= strength }" /></div>
      {{ CUSTOM_EFFORTS[draft.effort] }}
    </div>
    <div class="model-preview__landscape" aria-hidden="true">
      <svg viewBox="0 0 104 105" shape-rendering="crispEdges">
        <g v-if="live">
          <path fill="#ffb26d" d="M64 16h14v2h4v2h3v4h3v5h2v13H52V29h2v-5h3v-4h3v-2h4z" />
          <path fill="#fff1bd" d="M65 17h12v2h4v2h3v4h3v4H55v-4h3v-4h3v-2h4zM54 30h34v4H54zM53 36h36v2H53z" />
          <path fill="#ffcf9c" d="M0 34h10v-2h8v-2h8v3h6v2h9v1H0zm71-8h14v-2h8v-2h4v1h7v4H71z" />
          <path fill="#ff9083" d="M0 37h48v1H0zm84-9h20v1H84zM45 41h59v2H45z" />
        </g>
        <path
          v-else
          fill="#cbc5ff"
          d="M21 15h5v1h-3v2h-2v3h-1v5h2v2h2v1h4v-1h3v-2h1v4h-2v2h-3v1h-7v-1h-3v-2h-2v-3h-1v-6h1v-2h2v-2h4z"
        />
        <path
          fill="#9687ff"
          d="M5 34h1v1H5zM83 12h1v1h-1zM39 7h1v1h-1zM34 36h1v1h-1zM73 30h2v1h-2zM62 9h1v1h-1zM88 42h1v1h-1zM43 23h2v1h-2z"
        />
        <path fill="#83edff" d="M54 16h1v5h-1zM52 18h5v1h-5zM92 23h1v3h-1zM91 24h3v1h-3zM42 44h1v3h-1zM41 45h3v1h-3z" />
        <path fill="#ffaade" d="M8 13h1v1H8zM31 42h1v1h-1zM78 21h1v1h-1zM65 34h1v1h-1z" />
        <path
          :fill="live ? '#ad5681' : '#594cc2'"
          d="M0 45h6v3h4v5h7v-9h3v-4h1v4h3v5h5v9h5v-4h8v-4h5v-6h6v11h6v-7h5v-3h3v-4h2v4h3v7h4v-5h6v8h4v-7h5v-6h3v5h5v-8h5v46H0z"
        />
        <g v-for="(height, i) in towers" :key="i" :transform="`translate(${8 * i} ${84 - height})`">
          <rect width="8" :height="height" :fill="i % 2 ? '#222161' : '#312b86'" />
          <path fill="#11143a" d="M0 0h8v1H0zM1 2h6v1H1z" />
          <path :fill="i % 3 ? (live ? '#ffb375' : '#846ef9') : '#5db9ef'" d="M1 4h2v1H1zM5 4h1v1H5zM5 7h1v1H5zM1 10h2v1H1zM5 13h1v1H5z" />
        </g>
        <path fill="#121135" d="M0 69h6v-6h8v4h6v6h12v4h40v-7h6v-9h8v8h6v-5h8v-5h4v46H0z" />
        <path stroke="#8775ff" d="M0 83h104M0 86h104" />
        <g class="model-preview__meters">
          <path
            v-for="(n, i) in [2, 3, 1, 4, 3, 5, 6, 3, 4, 2, 3, 4, 1, 3, 5, 2, 3, 6, 4, 8, 5, 3, 5, 2, 4]"
            :key="i"
            class="model-header__peak"
            :d="`M${4 * i + 4} 104v-${n * 2}`"
            stroke-dasharray="1 1"
            stroke-width="2"
            :stroke="i % 3 ? '#8b7aff' : '#83edff'"
            :style="{ animationDelay: `${-i * 137}ms` }"
          />
        </g>
      </svg>
      <StudioCat :pose="failed ? 'reset' : live && !pending ? 'overwrite' : 'listen'" />
      <ModelMark v-if="draft.modelId" kind="other" :model-id="draft.modelId" />
    </div>
  </aside>
</template>

<style scoped>
.model-preview {
  display: none;
}
@media (min-width: 860px) {
  .model-preview {
    display: flex;
    flex-direction: column;
    position: relative;
    isolation: isolate;
    overflow: hidden;
    padding: 24px;
    background: linear-gradient(#101436 30%, #201a58 70%, #4936a0);
    color: #f7f7ff;
    --color-inset: #0a0c22;
    --color-signal-diff: #c0acff;
    --color-signal-processed: #ff8ece;
    --color-status-ok: #87dbac;
    --color-status-warn: #f6d483;
    --color-signal-original: #67e5ff;
    grid-row: 1/3;
    min-height: 415px;
  }
  .model-preview__strip,
  .model-preview__readout,
  .model-preview__identity {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .model-preview__strip {
    justify-content: space-between;
    color: #bcbfe9;
    font-size: 12px;
  }
  .model-preview__state {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .model-preview__state::before {
    content: "";
    width: 6px;
    height: 6px;
    background: #b4a6ea;
  }
  [data-state="error"] .model-preview__state::before {
    background: #ffa8a4;
  }
  [data-state="loading"] .model-preview__state::before {
    background: #67e5ff;
  }
  .model-preview__identity {
    margin-block: 22px;
  }
  .model-preview__identity .model-mark {
    width: 40px;
    height: 40px;
  }
  .model-preview__identity div {
    min-width: 0;
  }
  .model-preview__identity strong,
  .model-preview__identity span {
    display: block;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .model-preview__identity strong {
    font: 600 19px/1.45 var(--font-sans);
  }
  .model-preview__identity span {
    color: #bec5ee;
    font-size: 13px;
    margin-top: 3px;
  }
  .model-preview__readout {
    gap: 8px;
    border-top: 1px solid #aeb4ff30;
    padding-top: 15px;
    color: #89e6ff;
    font-size: 13px;
  }
  .model-preview__readout span {
    margin-right: auto;
    color: #c4c9ee;
  }
  .model-preview__readout div {
    display: flex;
    gap: 3px;
    transform: skewX(-12deg);
  }
  .model-preview__readout i {
    width: 5px;
    height: 11px;
    background: #474b79;
  }
  .model-preview__readout .lit {
    background: currentColor;
  }
  .model-preview__landscape {
    position: absolute;
    bottom: 0;
    inset-inline: 0;
    z-index: -1;
    background: radial-gradient(ellipse at 60% 72%, #a05ffb80, transparent 61%);
  }
  .dawn-theme .model-preview {
    background: #121632;
  }
  .dawn-theme .model-preview__landscape {
    background:
      radial-gradient(ellipse at 68% 40%, #ffbb6280, transparent 47%),
      linear-gradient(#121632, #49366c 13%, #df6485 35%, #ffb573 47%, #202058 69%);
  }
  .dawn-theme .model-preview__readout {
    color: #ffbf8a;
  }
  .dawn-theme .model-preview:not([data-state="error"]) .model-header__peak:nth-child(3n) {
    stroke: #ffab73;
  }
  .model-preview__landscape > svg:first-child {
    display: block;
    width: 100%;
  }
  .model-preview__landscape .studio-cat {
    position: absolute;
    width: 41%;
    bottom: 21%;
    left: 21%;
  }
  .model-preview__landscape .model-mark {
    position: absolute;
    width: 17%;
    height: auto;
    bottom: 24%;
    left: 63%;
  }
  [data-state="error"] .model-header__peak {
    stroke: #ffa8a4;
  }
}
@media (prefers-reduced-motion: no-preference) {
  [data-state="loading"] .model-header__peak {
    animation: model-loading 0.46s steps(5) infinite alternate;
    transform-origin: center bottom;
    transform-box: fill-box;
  }
  [data-state="loading"] .model-preview__landscape .model-mark {
    animation: monitor-bob 0.55s steps(3) infinite alternate;
  }
  @keyframes monitor-bob {
    to {
      transform: translateY(-9px);
    }
  }
}
</style>
