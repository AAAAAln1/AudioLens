<script setup lang="ts">
/**
 * 控制台菜单条：应用标记、六个下拉菜单、会话名与阶段、全局工具。
 *
 * 导入文件通过隐藏 input 触发；父组件可用 expose 的 clickImport 打开文件选择。
 */
import { computed, inject, onBeforeUnmount, ref, watch, type Ref } from "vue";
import type { ThemeName } from "../../app/useTheme";
import { MEDIA_ACCEPT } from "../../app/audio-decode";
import { videoKey } from "../../app/video-session";
import { t } from "../i18n/zh-CN";
import LensMark from "../primitives/LensMark.vue";
import IconButton from "../primitives/IconButton.vue";
import StatusPill from "../primitives/StatusPill.vue";
import StartMenu from "./StartMenu.vue";

const props = defineProps<{
  landing?: boolean;
  mobileFinish?: boolean;
  fileName: string | null;
  stage: string;
  theme: ThemeName;
  canUndo: boolean;
  canRedo: boolean;
  undoTitle: string | null;
  hasResult: boolean;
  wide: boolean;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  canApply: boolean;
  processing: boolean;
  agentPendingCount: number;
}>();

const emit = defineEmits<{
  studio: [];
  workspace: [];
  undo: [];
  redo: [];
  "toggle-shortcuts": [];
  "import-file": [file: File];
  "export-wav": [];
  "export-params": [];
  "toggle-theme": [];
  "restore-layout": [];
  "open-settings": [];
  "collapse-left": [];
  "collapse-right": [];
  "toggle-agent": [];
  apply: [];
  preview: [];
  cancel: [];
  "open-presets": [];
  "open-guide": [];
  "open-glossary": [];
  "start-tour": [];
  "show-hints": [];
}>();

/** 菜单项。 */
interface MenuItem {
  /** 唯一标识。 */
  readonly id: string;
  /** 文案。 */
  readonly label: string;
  /** 是否禁用。 */
  readonly disabled: boolean;
  /** 触发动作。 */
  readonly run: () => void;
}

/** 菜单。 */
interface Menu {
  /** 唯一标识。 */
  readonly id: string;
  /** 文案。 */
  readonly label: string;
  /** 菜单项。 */
  readonly items: readonly MenuItem[];
}

const importInput = ref<HTMLInputElement | null>(null);
const live = inject<(() => void) | null>("openLive", null);
const openMenuId = ref<string | null>(null);
const root = ref<HTMLElement | null>(null);
// 聚焦模式只在可见的会话栏展示文件名，收起时交还菜单栏。
const focused = inject<Ref<boolean>>("focusedDiagnosis", ref(false));
const video = inject(videoKey, null);
const showSession = computed(() => !focused.value || props.leftCollapsed);

const menus = computed<readonly Menu[]>(() => [
  {
    id: "file",
    label: t("console.menu.file"),
    items: [
      { id: "import", label: t("console.file.import"), disabled: false, run: clickImport },
      ...(props.mobileFinish
        ? [{ id: "workspace", label: t("workspace.title"), disabled: false, run: () => emit("workspace") }]
        : []),
      ...(video?.source.value
        ? [{ id: "export-video", label: t("video.export"), disabled: !video.available.value, run: video.request }]
        : []),
      {
        id: "export-wav",
        label: t("console.file.exportWav"),
        disabled: !props.hasResult,
        run: () => emit("export-wav"),
      },
      {
        id: "export-params",
        label: t("console.file.exportParams"),
        disabled: !props.hasResult,
        run: () => emit("export-params"),
      },
    ],
  },
  {
    id: "edit",
    label: t("console.menu.edit"),
    items: [
      { id: "undo", label: t("console.edit.undo"), disabled: !props.canUndo, run: () => emit("undo") },
      { id: "redo", label: t("console.edit.redo"), disabled: !props.canRedo, run: () => emit("redo") },
    ],
  },
  {
    id: "view",
    label: t("console.menu.view"),
    items: [
      {
        id: "left",
        label: props.leftCollapsed ? t("workbench.expandLeft") : t("workbench.collapseLeft"),
        disabled: !props.wide,
        run: () => emit("collapse-left"),
      },
      {
        id: "agent",
        label: props.rightCollapsed ? t("workbench.expandRight") : t("workbench.collapseRight"),
        disabled: false,
        run: () => emit("toggle-agent"),
      },
      { id: "theme", label: t("console.view.theme"), disabled: false, run: () => emit("toggle-theme") },
      { id: "layout", label: t("workbench.restoreLayout"), disabled: false, run: () => emit("restore-layout") },
    ],
  },
  {
    id: "process",
    label: t("console.menu.process"),
    items: [
      { id: "preview", label: t("parameter.preview"), disabled: !props.canApply, run: () => emit("preview") },
      { id: "apply", label: t("parameter.apply"), disabled: !props.canApply, run: () => emit("apply") },
      { id: "cancel", label: t("parameter.cancel"), disabled: !props.processing, run: () => emit("cancel") },
    ],
  },
  {
    id: "preset",
    label: t("console.menu.preset"),
    items: [{ id: "manage", label: t("console.preset.manage"), disabled: false, run: () => emit("open-presets") }],
  },
  {
    id: "help",
    label: t("console.menu.help"),
    items: [
      { id: "shortcuts", label: t("console.help.shortcuts"), disabled: false, run: () => emit("toggle-shortcuts") },
      { id: "guide", label: t("console.help.guide"), disabled: false, run: () => emit("open-guide") },
      { id: "glossary", label: t("console.help.glossary"), disabled: false, run: () => emit("open-glossary") },
      { id: "tour", label: t("console.help.tour"), disabled: false, run: () => emit("start-tour") },
      { id: "hints", label: t("console.help.hints"), disabled: false, run: () => emit("show-hints") },
    ],
  },
]);

/**
 * 阶段文案。
 *
 * @param stage 阶段
 * @returns 文案
 */
function stageLabel(stage: string): string {
  return t(`workbench.stage.${stage}`, stage);
}

/**
 * 打开文件选择。
 */
function clickImport(): void {
  importInput.value?.click();
}

/**
 * 处理文件选择。
 *
 * @param event 事件
 */
function onImportChange(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) {
    emit("import-file", file);
  }
}

/**
 * 关闭菜单并移除全局监听。
 */
const mobileMenu = ref(false);
function closeMenu(): void {
  if (openMenuId.value === null) {
    return;
  }
  openMenuId.value = null;
  document.removeEventListener("pointerdown", onDocumentPointerDown, true);
  document.removeEventListener("keydown", onDocumentKeyDown, true);
}

/**
 * 打开指定菜单并挂上全局监听。
 *
 * @param id 菜单标识
 */
function openMenu(id: string): void {
  openMenuId.value = id;
  document.addEventListener("pointerdown", onDocumentPointerDown, true);
  document.addEventListener("keydown", onDocumentKeyDown, true);
}

/**
 * 切换菜单。
 *
 * @param id 菜单标识
 */
function toggleMenu(id: string): void {
  if (openMenuId.value === id) {
    closeMenu();
    return;
  }
  openMenu(id);
}

/**
 * 执行菜单项并关闭菜单。
 *
 * @param item 菜单项
 */
function runItem(item: MenuItem): void {
  mobileMenu.value = false;
  closeMenu();
  if (!item.disabled) {
    item.run();
  }
}

/**
 * 点击外部关闭菜单。
 *
 * @param event 指针事件
 */
function onDocumentPointerDown(event: PointerEvent): void {
  const target = event.target;
  if (root.value && target instanceof Node && root.value.contains(target)) {
    return;
  }
  mobileMenu.value = false;
  closeMenu();
}

/**
 * Escape 关闭菜单并阻止全局快捷键处理。
 *
 * @param event 键盘事件
 */
function onDocumentKeyDown(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    event.stopPropagation();
    root.value?.querySelector<HTMLElement>(".console-menu__trigger[aria-expanded=true]")?.focus();
    closeMenu();
  }
}

/**
 * 菜单列表内的方向键导航。
 *
 * @param event 键盘事件
 */
function onListKeyDown(event: KeyboardEvent): void {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
    return;
  }
  const list = event.currentTarget;
  if (!(list instanceof HTMLElement)) {
    return;
  }
  const items = Array.from(list.querySelectorAll<HTMLButtonElement>("button[role='menuitem']:not(:disabled)"));
  const current = items.indexOf(document.activeElement as HTMLButtonElement);
  const delta = event.key === "ArrowDown" ? 1 : -1;
  const next = items[(current + delta + items.length) % items.length];
  event.preventDefault();
  next?.focus();
}

watch(
  () => [props.fileName, props.stage, props.canUndo, props.canRedo, props.hasResult] as const,
  () => closeMenu(),
);

watch(mobileMenu, (active) => {
  if (active) document.addEventListener("pointerdown", onDocumentPointerDown, true);
  else document.removeEventListener("pointerdown", onDocumentPointerDown, true);
});
onBeforeUnmount(() => {
  closeMenu();
  document.removeEventListener("pointerdown", onDocumentPointerDown, true);
});

defineExpose({ clickImport });
</script>

<template>
  <header
    ref="root"
    class="console__menu"
    :class="{ 'console__menu--sheet': mobileMenu && !props.wide }"
    @keydown.esc="mobileMenu = false"
  >
    <h1 class="start-menu__logo" :class="{ 'console__menu-title': !landing }" :aria-label="t('app.title')">
      <LensMark />
      <span class="visually-hidden">{{ t("app.title") }}</span>
      <svg viewBox="0 0 78 11" width="156" height="22" aria-hidden="true" fill="currentColor" fill-rule="evenodd">
        <path d="M2 0h5v1h1v1h1v9H6V8H3v3H0V2h1V1h1zm1 2v4h3V2zM10 3h3v6h3V3h3v8h-7v-1h-2z" />
        <path d="M26 0h3v11h-7v-1h-2V5h1V4h1V3h4zm-3 5v4h3V5zM30 0h3v2h-3zm0 3h3v8h-3z" />
        <path d="M36 3h5v1h2v6h-2v1h-5v-1h-2V4h2zm1 2v4h3V5zM44 0h3v9h5v2h-8z" />
        <path
          d="M55 3h5v1h1v4h-6v1h6v2h-7v-1h-1V4h2zm0 2v1h4V5zM62 3h7v1h1v7h-3V5h-2v6h-3zM72 3h6v2h-5v1h4v1h1v3h-1v1h-6V9h5V8h-4V7h-1V4h1z"
        />
      </svg>
    </h1>
    <StartMenu
      v-if="landing"
      :theme="theme"
      @studio="emit('studio')"
      @workspace="emit('workspace')"
      @settings="emit('open-settings')"
      @shortcuts="emit('toggle-shortcuts')"
      @theme-toggle="emit('toggle-theme')"
    />
    <template v-else>
      <button
        v-if="!props.wide"
        class="menu-pocket"
        :aria-label="t('ink.menu')"
        :aria-expanded="mobileMenu"
        @click="mobileMenu = !mobileMenu"
      >
        <LensMark />
      </button>
      <button
        v-if="!fileName && ['idle', 'error'].includes(stage)"
        class="console-menu__trigger console-menu__home"
        type="button"
        @click="emit('studio')"
      >
        {{ t("landing.home") }}
      </button>

      <div
        v-for="menu in menus"
        :key="menu.id"
        class="console-menu"
        :class="{ 'console-menu--sheet': mobileMenu && !props.wide }"
      >
        <button
          type="button"
          class="console-menu__trigger"
          :aria-haspopup="'menu'"
          :aria-expanded="openMenuId === menu.id"
          @click="toggleMenu(menu.id)"
        >
          {{ menu.label }}
        </button>
        <ul
          v-if="openMenuId === menu.id"
          class="console-menu__list"
          role="menu"
          :aria-label="menu.label"
          @keydown="onListKeyDown"
        >
          <li v-for="item in menu.items" :key="item.id" role="none">
            <button
              type="button"
              role="menuitem"
              class="console-menu__item"
              :disabled="item.disabled"
              @click="runItem(item)"
            >
              {{ item.label }}
            </button>
          </li>
        </ul>
      </div>

      <span class="console__menu-spacer"></span>
      <button
        v-if="live"
        type="button"
        data-testid="open-live"
        class="studio-live"
        :aria-label="t('live.title')"
        @click="live"
      >
        {{ t(wide ? "live.title" : "live.short") }}
      </button>

      <span v-if="showSession" class="console__menu-file" :title="props.fileName ?? ''">
        {{
          props.fileName && props.fileName.length > 22
            ? props.fileName.slice(0, 10) + "…" + props.fileName.slice(-10)
            : (props.fileName ?? t("workbench.noFile"))
        }}
      </span>
      <StatusPill v-if="showSession && props.stage !== 'done'" variant="neutral">
        {{ stageLabel(props.stage) }}
      </StatusPill>

      <IconButton
        v-if="!mobileFinish"
        icon="undo"
        :label="t('console.edit.undo')"
        :title="props.undoTitle ?? t('app.undo')"
        :disabled="!props.canUndo"
        data-testid="undo-button"
        @click="emit('undo')"
      />
      <IconButton
        v-if="!mobileFinish"
        icon="redo"
        :label="t('console.edit.redo')"
        :disabled="!props.canRedo"
        data-testid="redo-button"
        @click="emit('redo')"
      />
      <IconButton
        icon="help"
        :label="t('app.shortcuts')"
        data-testid="shortcuts-button"
        @click="emit('toggle-shortcuts')"
      />
      <IconButton
        class="menu-settings"
        icon="settings"
        :size="32"
        :label="t('settings.title')"
        @click="emit('open-settings')"
      />
      <span class="console__menu-agent">
        <button
          class="studio-assistant"
          type="button"
          :aria-expanded="!props.rightCollapsed"
          :title="props.rightCollapsed ? t('console.agentToggle.show') : t('console.agentToggle.hide')"
          data-testid="agent-toggle"
          @click="emit('toggle-agent')"
        >
          {{ t("agent.title") }}
        </button>
        <span v-if="props.agentPendingCount > 0 && props.rightCollapsed" class="console__menu-badge" role="status">
          {{ t("console.agentPending").replace("{count}", String(props.agentPendingCount)) }}
        </span>
      </span>
    </template>

    <input
      ref="importInput"
      class="visually-hidden"
      type="file"
      :accept="MEDIA_ACCEPT"
      data-testid="import-input"
      :aria-label="t('dropzone.inputLabel')"
      @change="onImportChange"
    />
  </header>
</template>
