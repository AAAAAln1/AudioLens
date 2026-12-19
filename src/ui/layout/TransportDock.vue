<script setup lang="ts">
/**
 * 传输条坞：底部通栏高度由布局持有，内部提供 `#console-transport` 传送目标。
 *
 * 从 App.vue 抽出（保证应用壳 ≤500 行）；本组件不持有状态。
 */
import { LAYOUT_LIMITS } from "../../app/layout";
import { t } from "../i18n/zh-CN";
import PanelSeparator from "../components/PanelSeparator.vue";

const props = defineProps<{
  /** 当前高度（px）。 */
  height: number;
}>();

const emit = defineEmits<{
  height: [value: number];
  commit: [];
}>();
</script>

<template>
  <div
    class="console__transport"
    role="contentinfo"
    :style="{ height: `${props.height}px` }"
    :aria-label="t('workbench.audioArea')"
  >
    <PanelSeparator
      class="console__transport-sep"
      orientation="horizontal"
      reverse
      :value="props.height"
      :min="LAYOUT_LIMITS.player.min"
      :max="LAYOUT_LIMITS.player.max"
      :default-value="LAYOUT_LIMITS.player.default"
      :label="t('console.resizeTransport')"
      @update:value="emit('height', $event)"
      @commit="emit('commit')"
    />
    <div id="console-transport" class="console__transport-slot"></div>
  </div>
</template>
