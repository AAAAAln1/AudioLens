<script setup lang="ts">
/**
 * 图标：统一 16×16 视图框、1.5px 描边、颜色跟随父级 currentColor。
 *
 * 只包含自绘路径，不引用任何外部资源。
 */
import { computed } from "vue";

/** 图标名。 */
export type IconName =
  | "play"
  | "pause"
  | "stop"
  | "loop"
  | "undo"
  | "redo"
  | "import"
  | "export"
  | "settings"
  | "sun"
  | "moon"
  | "help"
  | "chevron-up"
  | "chevron-down"
  | "chevron-left"
  | "chevron-right"
  | "plus"
  | "minus"
  | "reset"
  | "zoom-in"
  | "zoom-out"
  | "fit"
  | "eye"
  | "speaker"
  | "muted"
  | "agent"
  | "bypass"
  | "lock"
  | "check"
  | "close"
  | "warning"
  | "info"
  | "search"
  | "folder"
  | "file"
  | "wave"
  | "spectrum"
  | "sliders"
  | "more";

const props = withDefaults(
  defineProps<{
    /** 图标名。 */
    name: IconName;
    /** 尺寸（像素）。 */
    size?: 14 | 16 | 20;
    /** 可访问名；缺省时对读屏隐藏。 */
    label?: string;
  }>(),
  { size: 16 },
);

/** 实心图标（无描边）。 */
const FILLED: ReadonlySet<IconName> = new Set<IconName>(["play", "pause", "stop", "agent", "bypass"]);

/** 图标路径表。 */
const PATHS: Readonly<Record<IconName, string>> = {
  play: "M4 2.5 L13 8 L4 13.5 Z",
  speaker: "M1 6h3l4-3.5v11L4 10H1z M10.5 5.5a4 4 0 0 1 0 5 M13 3a8 8 0 0 1 0 10",
  muted: "M1 6h3l4-3.5v11L4 10H1z M10.5 6l4 4m0-4-4 4",
  pause: "M4.5 2.5 h2.5 v11 h-2.5 Z M9 2.5 h2.5 v11 h-2.5 Z",
  stop: "M3.5 3.5 h9 v9 h-9 Z",
  loop: "M3 8 a5 5 0 0 1 8.5 -3.5 M13 8 a5 5 0 0 1 -8.5 3.5 M11.5 2.5 v2.2 h-2.2 M4.5 13.5 v-2.2 h2.2",
  undo: "M6 4 L3 7 L6 10 M3 7 h6.5 a3.5 3.5 0 0 1 0 7 H7",
  redo: "M10 4 L13 7 L10 10 M13 7 h-6.5 a3.5 3.5 0 0 0 0 7 H9",
  import: "M8 2.5 v7 M5 6.5 L8 9.5 L11 6.5 M3 12.5 h10",
  export: "M8 9.5 v-7 M5 5.5 L8 2.5 L11 5.5 M3 12.5 h10",
  settings:
    "M6.7 1h2.6l.4 1.8 1.2.5 1.6-1 1.8 1.8-1 1.6.5 1.2L15 7v2l-1.8.4-.5 1.2 1 1.6-1.8 1.8-1.6-1-1.2.5L9 15H7l-.4-1.8-1.2-.5-1.6 1L2 11.9l1-1.6-.5-1.2L1 9V7l1.8-.4.5-1.2-1-1.6 1.8-1.8 1.6 1 1.2-.5Z M10.5 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0",
  moon: "M13.8 9.8A6 6 0 0 1 6.2 2.2a6 6 0 1 0 7.6 7.6Z",
  sun: "M8 5.8 a2.2 2.2 0 1 0 0 4.4 a2.2 2.2 0 1 0 0 -4.4 M8 1.5 v1.6 M8 12.9 v1.6 M1.5 8 h1.6 M12.9 8 h1.6 M3.4 3.4 l1.1 1.1 M11.5 11.5 l1.1 1.1 M3.4 12.6 l1.1 -1.1 M11.5 4.5 l1.1 -1.1",
  help: "M8 2 a6 6 0 1 0 0 12 a6 6 0 1 0 0 -12 M6.3 6.3 a1.8 1.8 0 1 1 2.4 1.7 v1 M8 11.6 v0.1",
  "chevron-up": "M4 10 L8 6 L12 10",
  "chevron-down": "M4 6 L8 10 L12 6",
  "chevron-left": "M10 4 L6 8 L10 12",
  "chevron-right": "M6 4 L10 8 L6 12",
  plus: "M8 3 v10 M3 8 h10",
  minus: "M3 8 h10",
  reset: "M3.5 8 a4.5 4.5 0 1 0 1.6 -3.4 M3.4 2.6 v2.4 h2.4",
  "zoom-in": "M7 2.5 a4.5 4.5 0 1 0 0 9 a4.5 4.5 0 1 0 0 -9 M10.4 10.4 L13.5 13.5 M7 5 v4 M5 7 h4",
  "zoom-out": "M7 2.5 a4.5 4.5 0 1 0 0 9 a4.5 4.5 0 1 0 0 -9 M10.4 10.4 L13.5 13.5 M5 7 h4",
  fit: "M2.5 6 V2.5 H6 M10 2.5 h3.5 V6 M13.5 10 v3.5 H10 M6 13.5 H2.5 V10",
  eye: "M1.5 8 s2.5 -4.5 6.5 -4.5 s6.5 4.5 6.5 4.5 s-2.5 4.5 -6.5 4.5 s-6.5 -4.5 -6.5 -4.5 M8 5.8 a2.2 2.2 0 1 0 0 4.4 a2.2 2.2 0 1 0 0 -4.4",
  agent: "M8 1.5 L9.6 6.4 L14.5 8 L9.6 9.6 L8 14.5 L6.4 9.6 L1.5 8 L6.4 6.4 Z",
  bypass: "M8 2 a6 6 0 1 0 0 12 a6 6 0 1 0 0 -12 M8 4.5 v3.8",
  lock: "M4.5 7 V5 a3.5 3.5 0 0 1 7 0 v2 M3.5 7 h9 v6 h-9 Z",
  check: "M3.5 8.5 L6.5 11.5 L12.5 5",
  close: "M4 4 L12 12 M12 4 L4 12",
  warning: "M8 2 L14.5 13.5 H1.5 Z M8 6.5 v3.5 M8 11.8 v0.1",
  info: "M8 2 a6 6 0 1 0 0 12 a6 6 0 1 0 0 -12 M8 7.2 v4 M8 4.9 v0.1",
  search: "M7 2.5 a4.5 4.5 0 1 0 0 9 a4.5 4.5 0 1 0 0 -9 M10.4 10.4 L13.5 13.5",
  folder: "M1.5 4 h4.5 l1.5 1.5 h7 v7.5 h-13 Z",
  file: "M3.5 1.5 h6 l3 3 v10 h-9 Z M9.5 1.5 v3 h3",
  wave: "M1.5 8 h2 l1.5 -4 l2 8 l2 -9 l2 9 l1.5 -4 h2",
  spectrum: "M2 13.5 v-3 M5 13.5 v-6 M8 13.5 v-9 M11 13.5 v-5 M14 13.5 v-2",
  sliders: "M2.5 4.5 h11 M2.5 8 h11 M2.5 11.5 h11 M5 3 v3 M10 6.5 v3 M7 10 v3",
  more: "M3.5 8 v0.1 M8 8 v0.1 M12.5 8 v0.1",
};

const path = computed<string>(() => PATHS[props.name]);
const filled = computed<boolean>(() => FILLED.has(props.name));

/**
 * 无障碍属性：有可访问名时作为图片暴露，否则对读屏隐藏。
 *
 * @returns 属性表
 */
const ariaAttrs = computed<Record<string, string>>(() =>
  props.label ? { role: "img", "aria-label": props.label } : { "aria-hidden": "true" },
);
</script>

<template>
  <svg
    class="al-icon"
    :width="props.size"
    :height="props.size"
    viewBox="0 0 16 16"
    v-bind="ariaAttrs"
    focusable="false"
  >
    <path
      :d="path"
      :fill="filled ? 'currentColor' : 'none'"
      :stroke="filled ? 'none' : 'currentColor'"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
</template>
