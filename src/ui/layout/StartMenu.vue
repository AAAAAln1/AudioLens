<script setup lang="ts">
import { inject, onBeforeUnmount, ref, watch } from "vue";
const live = inject<(() => void) | null>("openLive", null);
import type { ThemeName } from "../../app/useTheme";
import { t } from "../i18n/zh-CN";
import PixelIcon from "../primitives/PixelIcon.vue";

defineProps<{ theme: ThemeName }>();
defineEmits<{ studio: []; workspace: []; shortcuts: []; settings: []; themeToggle: [] }>();
const open = ref(false);
const trigger = ref<HTMLButtonElement | null>(null);

function closeOutside(event: Event): void {
  const target = event instanceof FocusEvent ? event.relatedTarget : event.target;
  if (target instanceof Node && !trigger.value?.parentElement?.contains(target)) open.value = false;
}

function closeMenu(): void {
  if (!open.value) return;
  open.value = false;
  trigger.value?.focus();
}

/** 打开本机版实时调音台静态展示页。 */
function openShowcase(): void {
  window.open("./native-console.html", "_blank", "noopener");
}

watch(open, (shown) => {
  if (shown) document.addEventListener("pointerdown", closeOutside);
  else document.removeEventListener("pointerdown", closeOutside);
});
onBeforeUnmount(() => document.removeEventListener("pointerdown", closeOutside));
</script>

<template>
  <nav class="start-menu" :aria-label="t('workbench.nav')" @keydown.esc="closeMenu" @focusout="closeOutside">
    <button type="button" data-testid="open-studio" @click="$emit('studio')">
      <PixelIcon name="studio" />{{ t("landing.studio") }}
    </button>
    <button v-if="live" class="start-menu__live" type="button" data-testid="open-live" @click="live">
      {{ t("live.title") }}
    </button>
    <button class="start-menu__native" type="button" data-testid="open-native-showcase" @click="openShowcase">
      {{ t("landing.nativeConsole") }}
    </button>
    <button
      ref="trigger"
      class="start-menu__more"
      :aria-expanded="open"
      :aria-label="t('ink.menu')"
      aria-controls="start-tools"
      type="button"
      @click="open = !open"
    >
      <svg aria-hidden="true" width="24" height="18" viewBox="0 0 24 18" fill="currentColor">
        <path d="M0 0h24v3H0zm0 7h24v3H0zm0 7h24v3H0z" />
      </svg>
    </button>
    <div
      id="start-tools"
      class="start-menu__tools"
      :class="{ 'start-menu__tools--open': open }"
      @click.capture="closeMenu"
    >
      <button
        type="button"
        :title="t('landing.workspace')"
        :aria-label="t('landing.workspace')"
        @click="$emit('workspace')"
      >
        <PixelIcon name="folder" /><span>{{ t("landing.workspace") }}</span>
      </button>
      <button
        type="button"
        class="start-menu__shortcuts"
        data-testid="shortcuts-button"
        :aria-label="t('app.shortcuts')"
        :title="t('app.shortcuts')"
        @click="$emit('shortcuts')"
      >
        <PixelIcon name="keyboard" /><span>{{ t("app.shortcuts") }}</span>
      </button>
      <button
        type="button"
        class="start-menu__theme"
        :aria-label="t('app.themeToggle')"
        :title="t('app.themeToggle')"
        @click="$emit('themeToggle')"
      >
        <PixelIcon :name="theme === 'dark' ? 'sun' : 'moon'" /><span>{{ t("app.themeToggle") }}</span>
      </button>
      <button type="button" :aria-label="t('settings.title')" :title="t('settings.title')" @click="$emit('settings')">
        <PixelIcon name="settings" /><span>{{ t("settings.title") }}</span>
      </button>
    </div>
  </nav>
</template>
