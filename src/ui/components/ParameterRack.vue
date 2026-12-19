<script setup lang="ts">
/**
 * 参数机架：15 个模块单元与控件栅格。
 *
 * 从 ParameterPanel 抽出：处理中只切换父级忙碌样式，本组件 props 不变，
 * 因此参数控件不会被重复渲染（流式处理阶段长任务治理）。
 */
import type { ParamDefinition, ParamModule, ParamState } from "../../core/params/types";
import { t } from "../i18n/zh-CN";
import { MODULE_ENABLE_KEY, isModuleEnabled } from "../params/module-enable";
import type { ModuleGroup } from "../params/module-groups";
import AppButton from "../primitives/AppButton.vue";
import ModuleUnit from "../primitives/ModuleUnit.vue";
import ParameterControl from "./ParameterControl.vue";

/** 界面模式。 */
type PanelMode = "simple" | "pro";

const props = withDefaults(
  defineProps<{
    /** 模块分组。 */
    groups: readonly ModuleGroup[];
    /** 参数状态。 */
    params: ParamState;
    /** 界面模式。 */
    mode?: PanelMode;
    /** 已挂载控件的模块数。 */
    mountedUnits: number;
    /** 选中的模块。 */
    selectedModule?: ParamModule | null;
  }>(),
  { mode: "simple", selectedModule: null },
);

const emit = defineEmits<{
  update: [key: string, value: unknown];
  "reset-param": [key: string];
  "select-module": [module: ParamModule];
  "explain-module": [module: ParamModule];
  "ask-agent": [module: ParamModule];
  "update:mode": [mode: PanelMode];
}>();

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
 * 模块名。
 *
 * @param module 模块
 * @returns 文案
 */
function moduleTitle(module: ParamModule): string {
  return t(`parameter.module.${module}`, module);
}

/**
 * 判断参数在当前模式下是否可见。
 *
 * @param group 模块分组
 * @param definition 参数定义
 * @returns 是否可见
 */
function isVisible(group: ModuleGroup, definition: ParamDefinition): boolean {
  return props.mode === "pro" || group.simpleKeys.includes(definition.key);
}

/**
 * 判断某模块的控件是否已挂载。
 *
 * @param index 模块序号
 * @returns 是否已挂载
 */
function isUnitMounted(index: number): boolean {
  return index < props.mountedUnits;
}

/**
 * 切换模块总开关。
 *
 * @param module 模块
 */
function toggleModule(module: ParamModule): void {
  const key = MODULE_ENABLE_KEY[module];
  if (key === undefined) {
    return;
  }
  emit("update", key, !isModuleEnabled(module, props.params));
}
</script>

<template>
  <div class="parameter-panel__rack">
    <ModuleUnit
      v-for="(group, index) in props.groups"
      :key="group.module"
      :data-module="group.module"
      :title="moduleTitle(group.module)"
      :enabled="isModuleEnabled(group.module, props.params)"
      :has-toggle="MODULE_ENABLE_KEY[group.module] !== undefined"
      :param-count="group.definitions.length"
      :selected="props.selectedModule === group.module"
      @toggle="toggleModule(group.module)"
      @open-change="emit('select-module', group.module)"
      @explain="emit('explain-module', group.module)"
      @ask-agent="emit('ask-agent', group.module)"
    >
      <p v-if="props.mode === 'simple'" class="parameter-panel__what">
        {{ t(`guide.module.${group.module}.what`, "") }}
      </p>
      <!-- 切换模式会改变参数顺序，列表从顶部开始，保留模块折叠状态。 -->
      <div :key="props.mode" class="parameter-panel__grid">
        <template v-for="definition in group.definitions" :key="definition.key">
          <ParameterControl
            v-if="(isUnitMounted(index) || group.module === props.selectedModule) && isVisible(group, definition)"
            :definition="definition"
            :value="valueOf(definition.key)"
            :source="sourceOf(definition.key)"
            :reason="reasonOf(definition.key)"
            @update="emit('update', definition.key, $event)"
            @reset="emit('reset-param', definition.key)"
          />
        </template>
      </div>
      <AppButton v-if="props.mode === 'simple'" size="sm" variant="ghost" @click="emit('update:mode', 'pro')">
        {{ t("primitives.showAllParams") }}
      </AppButton>
    </ModuleUnit>
  </div>
</template>
