<script setup lang="ts">
/**
 * 参数面板：L1 快捷旋钮条、模块机架、专家抽屉、粘性动作条、来源图例与 Preset 管理。
 *
 * 可见参数集合由处理链与 Schema 推导；简单模式只显示主控参数（用 v-show 保留 DOM）。
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { PresetMeta } from "../../app/usePreset";
import type { ParamModule, ParamState } from "../../core/params/types";
import type { ProcessChain } from "../../core/process/chain-profile";
import { t } from "../i18n/zh-CN";
import { useParamFilter } from "../params/useParamFilter";
import { countInactiveParams } from "../params/module-groups";
import GlossaryTerm from "../guide/GlossaryTerm.vue";
import AppButton from "../primitives/AppButton.vue";
import Panel from "../primitives/Panel.vue";
import ProvenanceDot from "../primitives/ProvenanceDot.vue";
import ToggleSwitch from "../primitives/ToggleSwitch.vue";
import type { ProgressInfo } from "../types";
import ParameterControl from "./ParameterControl.vue";
import ParameterRack from "./ParameterRack.vue";
import PresetManager from "./PresetManager.vue";
import ProgressOverlay from "./ProgressOverlay.vue";
import ProvenanceBadge from "./ProvenanceBadge.vue";

/** 界面模式。 */
type PanelMode = "simple" | "pro";

const props = withDefaults(
  defineProps<{
    params: ParamState;
    processing?: boolean;
    progress?: ProgressInfo | null;
    invalidMessage?: string | null;
    presets?: readonly PresetMeta[];
    deferDetails?: boolean;
    chain?: ProcessChain;
    mode?: PanelMode;
    selectedModule?: ParamModule | null;
  }>(),
  {
    processing: false,
    progress: null,
    invalidMessage: null,
    presets: () => [],
    chain: "product",
    mode: "simple",
    selectedModule: null,
  },
);

const emit = defineEmits<{
  update: [key: string, value: unknown];
  "reset-param": [key: string];
  "reset-group": [keys: string[]];
  apply: [];
  preview: [];
  cancel: [];
  "preset-save": [name: string, note: string];
  "preset-export": [name: string, note: string];
  "preset-load": [name: string];
  "preset-remove": [name: string];
  "preset-import": [file: File];
  "update:mode": [mode: PanelMode];
  "select-module": [module: ParamModule];
  "explain-module": [module: ParamModule];
  "ask-agent": [module: ParamModule];
}>();

const expertOpen = ref<boolean>(false);

/** 已挂载控件的模块数量：分批挂载，避免进入参数视图时产生长任务。 */
const mountedUnits = ref<number>(0);

/** 每批挂载的模块数。 */
const MOUNT_BATCH = 2;
const rackReady = ref(false);
// 有预设库时先显示预设、主控和生成按钮。直接进入指定模块或专业模式时保持完整导航。
const detailsReady = computed(
  () => !props.deferDetails || rackReady.value || !!props.selectedModule || props.mode === "pro",
);

let mountTimer: ReturnType<typeof setTimeout> | null = null;

const { term, changed, clear, active, l1Entries, moduleGroups, expertDefinitions, matches } = useParamFilter(props);
watch([term, changed], () => {
  if (active.value) expertOpen.value = true;
});
const inactiveCount = computed(() => countInactiveParams(props.chain));
const normalizing = computed(() => !!valueOf("loudness.enabled") && !!valueOf("loudness.normalize"));
const resetKeys = computed(() => {
  const keys = matches.value;
  return props.chain === "product" && keys.includes("loudness.targetLufs") && !keys.includes("loudness.preserveInput")
    ? [...keys, "loudness.preserveInput"]
    : keys;
});

watch(
  () => props.mode,
  (mode, previous) => {
    expertOpen.value = mode === "pro";
    // 用户主动切到专业模式时立即挂载全部控件（初次挂载仍分批，避免长任务）。
    if (mode === "pro" && previous !== undefined) {
      mountedUnits.value = moduleGroups.value.length;
    }
  },
  { immediate: true },
);

/**
 * 分批挂载机架控件。
 */
function scheduleMount(): void {
  if (mountTimer !== null) {
    return;
  }
  mountTimer = setTimeout(() => {
    mountTimer = null;
    rackReady.value = true;
    if (props.processing) return;
    if (mountedUnits.value < moduleGroups.value.length) {
      mountedUnits.value = Math.min(moduleGroups.value.length, mountedUnits.value + MOUNT_BATCH);
      scheduleMount();
    }
  }, 8);
}
watch(
  () => props.processing,
  (active) => {
    if (!active) scheduleMount();
  },
);

const identity = inject<import("../../app/pipeline-types").UsePipelineReturn["identity"] | null>(
  "audioLensIdentity",
  null,
);
const cannotApply = computed(
  () => props.processing || props.invalidMessage !== null || identity?.editing.value === true,
);
const actionSlot = ref<HTMLElement | null>(null);
onMounted(() => {
  actionSlot.value = document.getElementById("task-actions");
  scheduleMount();
});

onBeforeUnmount(() => {
  if (mountTimer !== null) {
    clearTimeout(mountTimer);
    mountTimer = null;
  }
});

/**
 * 读取参数值。
 *
 * @param key 参数键
 * @returns 当前值
 */
function valueOf(key: string): unknown {
  return props.params[key]?.value;
}

/**
 * 读取参数来源。
 *
 * @param key 参数键
 * @returns 来源
 */
function sourceOf(key: string): "default" | "derived" | "model" | "user" {
  return props.params[key]?.source ?? "default";
}

/**
 * 读取参数理由。
 *
 * @param key 参数键
 * @returns 理由
 */
function reasonOf(key: string): string | null {
  return props.params[key]?.reason ?? null;
}

/**
 * 透传模块选中事件（保持监听器引用稳定，避免机架子组件重复渲染）。
 *
 * @param module 模块
 */
function forwardSelectModule(module: ParamModule): void {
  emit("select-module", module);
}

/**
 * 透传模块讲解事件。
 *
 * @param module 模块
 */
function forwardExplain(module: ParamModule): void {
  emit("explain-module", module);
}

/**
 * 透传模块级 Agent 求助事件。
 *
 * @param module 模块
 */
function forwardAskAgent(module: ParamModule): void {
  emit("ask-agent", module);
}

/**
 * 透传模式切换事件。
 *
 * @param mode 目标模式
 */
function forwardMode(mode: PanelMode): void {
  emit("update:mode", mode);
}

/**
 * 处理中忽略参数编辑（控件整体禁用由根样式承担，避免全部控件同步重渲染）。
 *
 * @param key 参数键
 * @param value 目标值
 */
function onUpdate(key: string, value: unknown): void {
  if (!props.processing) {
    emit("update", key, value);
  }
}

/**
 * 处理中忽略单项复位。
 *
 * @param key 参数键
 */
function onReset(key: string): void {
  if (!props.processing) {
    emit("reset-param", key);
  }
}
</script>

<template>
  <div
    class="parameter-panel"
    :class="{ 'parameter-panel--busy': props.processing }"
    :aria-busy="props.processing"
    :data-mounting="!active && mountedUnits < moduleGroups.length ? '' : undefined"
  >
    <div v-if="props.mode === 'pro'" class="rack-filter">
      <input v-model="term" type="search" :placeholder="t('ink.search')" :aria-label="t('ink.search')" />
      <label><input v-model="changed" type="checkbox" /> {{ t("ink.modified") }}</label>
      <output>{{ matches.length }}</output>
      <AppButton size="sm" :disabled="!active" @click="clear">{{ t("ink.clear") }}</AppButton>
      <AppButton size="sm" :disabled="!matches.length || props.processing" @click="emit('reset-group', resetKeys)">
        {{ t("ink.reset") }}
      </AppButton>
      <AppButton size="sm" variant="ghost" @click="forwardMode('simple')">
        {{ t("primitives.showMainParams") }}
      </AppButton>
    </div>
    <p v-if="!matches.length" role="status">{{ t("ink.none") }}</p>
    <section v-if="l1Entries.length" class="parameter-panel__section masters" aria-labelledby="parameter-l1-title">
      <h2 id="parameter-l1-title" class="parameter-panel__section-title">{{ t("parameter.l1Title") }}</h2>
      <div class="parameter-panel__l1" data-tour="l1-strip">
        <div v-for="entry in l1Entries" :key="entry.definition.key" class="parameter-panel__l1-item">
          <ParameterControl
            :definition="entry.definition"
            :value="valueOf(entry.definition.key)"
            :source="sourceOf(entry.definition.key)"
            :reason="reasonOf(entry.definition.key)"
            :label="t(entry.labelKey)"
            size="lg"
            @update="onUpdate(entry.definition.key, $event)"
            @reset="onReset(entry.definition.key)"
          >
            <template v-if="props.chain === 'product' && entry.definition.key === 'loudness.targetLufs'" #action>
              <label
                class="parameter-panel__preserve"
                data-param-key="loudness.preserveInput"
                :title="t(normalizing ? 'parameter.l1.preserveHint' : 'parameter.l1.inactiveVolumeHint')"
              >
                {{ t("parameter.l1.preserve") }}
                <ToggleSwitch
                  size="sm"
                  :label="t('parameter.l1.preserve')"
                  :model-value="normalizing && valueOf('loudness.preserveInput') !== false"
                  :disabled="props.processing || !normalizing"
                  @update:model-value="onUpdate('loudness.preserveInput', $event)"
                />
                <ProvenanceDot
                  :source="sourceOf('loudness.preserveInput')"
                  :reason="reasonOf('loudness.preserveInput')"
                  :label="t('parameter.l1.preserve')"
                />
              </label>
            </template>
          </ParameterControl>
        </div>
      </div>
    </section>

    <section
      v-if="detailsReady && moduleGroups.length"
      class="parameter-panel__section modules"
      aria-labelledby="parameter-l2-title"
    >
      <h2 id="parameter-l2-title" class="parameter-panel__section-title">{{ t("parameter.rack.title") }}</h2>
      <p v-if="inactiveCount > 0" class="parameter-panel__hint" data-testid="inactive-params">
        {{ t("parameter.inactiveParams").replace("{count}", String(inactiveCount)) }}
      </p>
      <ParameterRack
        :groups="rackReady || props.selectedModule || props.mode === 'pro' ? moduleGroups : moduleGroups.slice(0, 3)"
        :params="props.params"
        :mode="props.mode"
        :mounted-units="active ? moduleGroups.length : mountedUnits"
        :selected-module="props.selectedModule"
        @update="onUpdate"
        @reset-param="onReset"
        @select-module="forwardSelectModule"
        @explain-module="forwardExplain"
        @ask-agent="forwardAskAgent"
        @update:mode="forwardMode"
      />
    </section>

    <Panel v-if="detailsReady && expertDefinitions.length" :title="t('parameter.expertTitle')">
      <AppButton
        size="sm"
        variant="secondary"
        :aria-expanded="expertOpen"
        aria-controls="parameter-l3-panel"
        @click="expertOpen = !expertOpen"
      >
        {{ t("parameter.expert") }}
      </AppButton>
      <p class="parameter-panel__hint">{{ t("parameter.expertHint") }}</p>
      <div v-show="expertOpen" id="parameter-l3-panel" class="parameter-panel__grid">
        <ParameterControl
          v-for="definition in expertOpen ? expertDefinitions : []"
          :key="definition.key"
          :definition="definition"
          :value="valueOf(definition.key)"
          :source="sourceOf(definition.key)"
          :reason="reasonOf(definition.key)"
          @update="onUpdate(definition.key, $event)"
          @reset="onReset(definition.key)"
        />
      </div>
    </Panel>

    <div v-if="detailsReady" class="parameter-terms">
      <GlossaryTerm term="lufs" /><GlossaryTerm term="truePeak" /><GlossaryTerm term="dynamics" /><GlossaryTerm
        term="eq"
      />
    </div>
    <Panel v-if="detailsReady" :title="t('parameter.legend')">
      <div class="parameter-panel__legend">
        <ProvenanceBadge source="default" />
        <ProvenanceBadge source="derived" />
        <ProvenanceBadge source="model" />
        <ProvenanceBadge source="user" />
      </div>
    </Panel>

    <PresetManager
      v-if="detailsReady"
      :presets="props.presets"
      @save="(name, note) => emit('preset-save', name, note)"
      @export="(name, note) => emit('preset-export', name, note)"
      @load="(name) => emit('preset-load', name)"
      @remove="(name) => emit('preset-remove', name)"
      @import="(file) => emit('preset-import', file)"
    />

    <Teleport :to="actionSlot" :disabled="!actionSlot">
      <div class="parameter-panel__actions" role="group" :aria-label="t('ink.tune')" :aria-busy="props.processing">
        <p v-if="props.invalidMessage" class="parameter-panel__error" role="status" aria-live="polite">
          {{ t("parameter.invalid") }}：{{ props.invalidMessage }}
        </p>
        <AppButton variant="secondary" size="lg" icon="play" :disabled="cannotApply" @click="emit('preview')">
          {{ t("parameter.preview") }}
        </AppButton>
        <AppButton variant="primary" size="lg" icon="wave" :disabled="cannotApply" @click="emit('apply')">
          {{ t("parameter.apply") }}
        </AppButton>
        <AppButton v-if="props.processing" variant="danger" @click="emit('cancel')">
          {{ t("parameter.cancel") }}
        </AppButton>
      </div>
    </Teleport>
    <ProgressOverlay
      v-if="props.processing && props.progress"
      :progress="props.progress"
      cancellable
      @cancel="emit('cancel')"
    />
  </div>
</template>
