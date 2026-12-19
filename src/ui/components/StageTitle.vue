<script setup lang="ts">
import { t } from "../i18n/zh-CN";
</script>

<template>
  <h2 class="stage-title">
    <span class="visually-hidden">{{ t("landing.title") }}</span>
    <svg viewBox="0 0 87 46" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true">
      <defs>
        <clipPath id="word-slice"><path d="M-3 6h35v2H-3zm27 10h34v1H24z" /></clipPath>
        <clipPath id="word-base">
          <path clip-rule="evenodd" d="M-5 -1h80v24H-5zM-3 6h35v2H-3zm27 10h34v1H24z" />
        </clipPath>
        <g id="word-audio">
          <path
            d="M4 0h4v2H7v2H6v1H5v2h1V6h1V5h2v4H8v1H7v1H6v2h3v3H1v-3h1v-1h1v-2H0V7h1V6h1V4h1V2h1zM0 18h4v-1h5v3H5v1H0z"
          />
          <path d="M13 0h4v2h1v1h2v1h1v4h-2V7h-2V5h-1V4h-2v1h-1v2h-2v1H9V4h2V3h1V2h1zM11 8h8v3h-8z" />
          <path fill-rule="evenodd" d="M10 12h11v9H10zm3 3v3h5v-3z" />
          <path
            transform="translate(24)"
            d="M8 0h5v2h8v3h-8v1h7v3H1V6h7V5H0V2h8zM2 10h18v8H5v2H4v1H0v-2h1v-2h1zm4 3v2h3v-2zm7 0v2h3v-2z"
            fill-rule="evenodd"
          />
          <path transform="translate(48)" d="M8 0h5v1h7v3H1V1h7zM4 4h4v2h5V4h4v2h4v3H0V6h4z" />
          <path transform="translate(48)" fill-rule="evenodd" d="M2 10h17v11H2zm4 3v1h9v-1zm0 4v1h9v-1z" />
        </g>
      </defs>
      <g class="stage-title__top">
        <use href="#word-audio" clip-path="url(#word-base)" />
        <g clip-path="url(#word-slice)" class="stage-title__slice">
          <use href="#word-audio" x="1" fill="#fe67bf" />
          <use href="#word-audio" x="-2" fill="#50ddff" />
          <use href="#word-audio" x="-1" />
        </g>
        <path fill="#928cff" d="M-6 6h2v1h-2zm75 7h4v1h-4z" />
      </g>
      <g class="stage-title__lower" transform="translate(0 25)">
        <path fill="#61f6ee" d="M-3 7h7v1h-7z" />
        <path d="M7 0h4v3H9v1H8v5h5V0h4v9h4v4h-4v8h-4v-8H8v4H7v2H5v2H0v-3h2v-2h1v-3H0V9h4V5H1V2h4V1h2z" />
        <path
          transform="translate(24)"
          d="M8 0h5v2h2v2h2v1h2v1h2v5h-3v-1h-2V9h-2V7h-2V5H9v2H7v2H5v1H3v1H0V6h2V5h2V4h2V2h2zM8 8h5v13H8z"
        />
        <path
          transform="translate(48)"
          d="M4 0h4v2H7v2H6v1H5v2h1V6h1V5h1v5H7v1H6v1H5v1h3v3H0v-3h1v-1h1v-2h1V9H0V6h1V5h1V3h1V1h1zM0 18h4v-1h3v3H4v1H0z"
        />
        <path
          transform="translate(48)"
          d="M9 0h11v4h-1v2h-1v1h3v4h-1v3h-1v2h-1v1h2v1h1v3h-3v-1h-2v-1h-1v1h-2v1h-2v-3h2v-2h-1v-2h-1v3h-1v3H8v-6h1V9h1V3H9zM13 3v6h1v2h1v2h2v-3h-3V7h1V5h1V3z"
          fill-rule="evenodd"
        />
        <path
          class="stage-title__arrows"
          fill="#63efff"
          d="M76 6h2V4h2V2h2v2h2v2h2v3h-2V7h-2V5h-2v2h-2v2h-2zM80 8h2v6h-2zm0 8h2v2h-2z"
        />
      </g>
    </svg>
  </h2>
</template>
