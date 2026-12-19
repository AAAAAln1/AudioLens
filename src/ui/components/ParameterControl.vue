<script setup lang="ts">
/**
 * 单参数控件容器：按 pickControl 选择控件原语，并统一渲染标签、来源点、次要信息与复位。
 *
 * 控件选择规则由 pickControl 统一给出；
 * 原语只读，本组件不修改其行为，只转发 update / reset。
 */
import { computed, shallowRef, watch, inject, onBeforeUnmount } from "vue";
import { BAND_COUNT } from "../../core/dsp/bands";
import type { ParamDefinition, ParamSource } from "../../core/params/types";
import { t } from "../i18n/zh-CN";
import { pickControl, type ControlKind } from "../params/control-kind";
import AppButton from "../primitives/AppButton.vue";
import BandEditor from "../primitives/BandEditor.vue";
import Fader from "../primitives/Fader.vue";
import Knob from "../primitives/Knob.vue";
import PopoverMenu from "../primitives/PopoverMenu.vue";
import ProvenanceDot from "../primitives/ProvenanceDot.vue";
import SegmentedControl, { type SegmentedOption } from "../primitives/SegmentedControl.vue";
import ToggleSwitch from "../primitives/ToggleSwitch.vue";
import ValueStepper from "../primitives/ValueStepper.vue";

const props = withDefaults(
  defineProps<{
    definition: ParamDefinition;
    value: unknown;
    source: ParamSource;
    reason?: string | null;
    disabled?: boolean;
    label?: string | null;
    invalid?: boolean;
    errorId?: string;
    /** 数值控件尺寸；仅旋钮与推子支持。 */
    size?: "sm" | "md" | "lg";
  }>(),
  { reason: null, disabled: false, label: null, invalid: false, size: "md" },
);

const emit = defineEmits<{
  update: [value: unknown];
  reset: [];
}>();

// 拖动和连滚只更新控件草稿，释放后统一提交一笔历史。
const identity = inject<import("../../app/pipeline-types").UsePipelineReturn["identity"] | null>(
  "audioLensIdentity",
  null,
);
const draft = shallowRef<unknown>();
const editing = shallowRef(false);
if (identity) {
  const token = Symbol();
  watch(
    () => draft.value !== undefined || editing.value,
    (active) => identity.trackDraft(token, active),
    { flush: "sync" },
  );
  onBeforeUnmount(() => identity.trackDraft(token, false));
}
watch(
  () => props.value,
  () => {
    draft.value = undefined;
  },
);
const current = computed(() => draft.value ?? props.value);
function commit() {
  const next = draft.value;
  draft.value = undefined;
  if (next !== undefined && JSON.stringify(next) !== JSON.stringify(props.value)) emit("update", next);
}
/** 数值原语的可选属性：只有 Schema 声明时才传。 */
interface NumericAttrs {
  step?: number;
  errorId?: string;
  size?: "sm" | "md" | "lg";
}

/** 17 段原语的可选属性：只有分频点才限制可编辑段数。 */
interface BandAttrs {
  editableCount?: number;
}

/** 非法态无障碍属性：只输出有值的键。 */
interface InvalidAttrs {
  "aria-invalid"?: "true";
  "aria-describedby"?: string;
}

/** 单位为「—」表示无量纲。 */
const NO_UNIT = "—";

/** 控件类型。 */
const kind = computed<ControlKind>(() => pickControl(props.definition));

/** 显示名：调用方优先于 Schema。 */
const displayLabel = computed<string>(() => props.label ?? props.definition.label);

/** 控件根元素 id：标签的 for 指向它。 */
const inputId = computed<string>(() => `param-${props.definition.key.replace(/\./g, "-")}`);

/** 数值默认值。 */
const numberDefault = computed<number>(() =>
  typeof props.definition.default === "number" ? props.definition.default : 0,
);

/** 当前数值；类型不符时回退到默认值。 */
const numberValue = computed<number>(() => (typeof current.value === "number" ? current.value : numberDefault.value));

/**
 * 数值下限：Schema 未声明时退化为默认值，且不超过上限。
 *
 * @returns 下限
 */
const minValue = computed<number>(() => {
  const { min, max } = props.definition;
  if (min !== undefined) {
    return min;
  }
  return max !== undefined ? Math.min(numberDefault.value, max) : numberDefault.value;
});

/**
 * 数值上限：Schema 未声明时退化为默认值，且不低于下限。
 *
 * @returns 上限
 */
const maxValue = computed<number>(() => {
  const { min, max } = props.definition;
  if (max !== undefined) {
    return max;
  }
  return min !== undefined ? Math.max(numberDefault.value, min) : numberDefault.value;
});

/** 当前字符串值（枚举与文本）。 */
const stringValue = computed<string>(() => (typeof props.value === "string" ? props.value : ""));

/** 当前布尔值。 */
const booleanValue = computed<boolean>(() => props.value === true);

/** 17 段默认值。 */
const arrayDefault = computed<number[]>(() => {
  const source: readonly unknown[] = Array.isArray(props.definition.default) ? props.definition.default : [];
  return Array.from({ length: BAND_COUNT }, (_, index) => {
    const item = source[index];
    return typeof item === "number" ? item : 0;
  });
});

/** 当前 17 段值：缺项用默认值补齐，保证长度固定。 */
const arrayValue = computed<number[]>(() => {
  const source: readonly unknown[] = Array.isArray(current.value) ? current.value : [];
  return Array.from({ length: BAND_COUNT }, (_, index) => {
    const item = source[index];
    return typeof item === "number" ? item : (arrayDefault.value[index] ?? 0);
  });
});

/** 枚举选项：禁用时整组不可选。 */
const enumOptions = computed<readonly SegmentedOption[]>(() =>
  (props.definition.options ?? []).map((option) =>
    props.disabled
      ? { value: option, label: t(`option.${option}`, option), disabled: true }
      : { value: option, label: t(`option.${option}`, option) },
  ),
);

/** 数值原语的可选属性。 */
const numericAttrs = computed<NumericAttrs>(() => {
  const attrs: NumericAttrs = {};
  const step = props.definition.step;
  if (step !== undefined) {
    attrs.step = step;
  }
  if (props.errorId !== undefined) {
    attrs.errorId = props.errorId;
  }
  if (kind.value === "knob" || kind.value === "fader") {
    attrs.size = props.size;
  }
  return attrs;
});

/** 17 段原语的可选属性。 */
const bandAttrs = computed<BandAttrs>(() =>
  props.definition.key === "dynamics.crossoverHz" ? { editableCount: 3 } : {},
);

/** 非法态无障碍属性：invalid 时才输出。 */
const invalidAttrs = computed<InvalidAttrs>(() => {
  const attrs: InvalidAttrs = {};
  if (props.invalid) {
    attrs["aria-invalid"] = "true";
    if (props.errorId !== undefined) {
      attrs["aria-describedby"] = props.errorId;
    }
  }
  return attrs;
});

/** 分段控件属性：可访问名 + 非法态。 */
const segmentedAttrs = computed<{ ariaLabel: string } & InvalidAttrs>(() => ({
  ariaLabel: displayLabel.value,
  ...invalidAttrs.value,
}));

/** 17 段控件属性：可编辑段数 + 非法态。 */
const bandEditorAttrs = computed<BandAttrs & InvalidAttrs>(() => ({
  ...bandAttrs.value,
  ...invalidAttrs.value,
}));

/** 读数文本：数值去浮点噪声，布尔用启用 / 旁通文案。 */
const valueText = computed<string>(() => {
  switch (props.definition.type) {
    case "number":
      return String(Number(numberValue.value.toFixed(6)));
    case "boolean":
      return booleanValue.value ? t("primitives.moduleEnabled") : t("primitives.moduleBypassed");
    case "array17":
      return arrayValue.value.join(" ");
    default:
      return stringValue.value;
  }
});

/** 单位文本：无量纲时为空。 */
const unitText = computed<string>(() => (props.definition.unit === NO_UNIT ? "" : props.definition.unit));

/** 次要信息行：单位 + hint；无量纲时只显示 hint。 */
const metaText = computed<string>(() =>
  props.definition.unit === NO_UNIT ? props.definition.hint : `${props.definition.unit} · ${props.definition.hint}`,
);

/** 范围文本：仅数值参数。 */
const rangeText = computed<string>(() => {
  const { min, max, unit, type } = props.definition;
  if (type !== "number" || min === undefined || max === undefined) {
    return "";
  }
  return `${t("parameter.range")}：${min} – ${max} ${unit}`;
});

/** 悬停提示四行：名 / 值 + 单位 / hint / 影响。 */
const tooltipText = computed<string>(() =>
  [
    displayLabel.value,
    `${valueText.value} ${unitText.value}`.trim(),
    props.definition.hint,
    t("primitives.impact").replace("{impact}", props.definition.impact),
  ].join("\n"),
);

/** 复位按钮可访问名。 */
const resetLabel = computed<string>(() => t("primitives.resetWithLabel").replace("{label}", displayLabel.value));

/** 根节点状态类。 */
const rootClasses = computed<Record<string, boolean>>(() => ({
  "parameter-control--invalid": props.invalid,
  "parameter-control--disabled": props.disabled,
}));

/**
 * 文本输入变化：change 时上抛字符串值；禁用时不派发。
 *
 * @param event 事件
 */
function onTextChange(event: Event): void {
  if (props.disabled) {
    return;
  }
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) {
    return;
  }
  emit("update", target.value);
}
</script>

<template>
  <div
    class="parameter-control"
    :class="rootClasses"
    :data-param-key="props.definition.key"
    :data-kind="kind"
    :title="tooltipText"
    @pointercancel.capture="draft = undefined"
    @input.capture="editing = true"
    @keydown.esc.capture="editing = false"
    @focusout.capture="editing = false"
    @change="editing = false"
  >
    <div v-if="kind !== 'band'" class="parameter-control__head">
      <label class="parameter-control__label" :for="inputId">{{ displayLabel }}</label>
      <ProvenanceDot :source="props.source" :reason="props.reason" :label="displayLabel" />
      <slot name="action" />
    </div>

    <div v-else class="visually-hidden">
      <ProvenanceDot :source="props.source" :reason="props.reason" :label="displayLabel" />
    </div>
    <div class="parameter-control__body">
      <ToggleSwitch
        v-if="kind === 'toggle'"
        :id="inputId"
        :model-value="booleanValue"
        :label="displayLabel"
        :disabled="props.disabled"
        v-bind="invalidAttrs"
        @update:model-value="emit('update', $event)"
      />
      <SegmentedControl
        v-else-if="kind === 'segmented'"
        :id="inputId"
        :model-value="stringValue"
        :options="enumOptions"
        v-bind="segmentedAttrs"
        @update:model-value="emit('update', $event)"
      />
      <span v-else-if="kind === 'menu'" :id="inputId" v-bind="invalidAttrs">
        <PopoverMenu
          :model-value="stringValue"
          :options="enumOptions"
          v-bind="{ ariaLabel: displayLabel }"
          @update:model-value="emit('update', $event)"
        />
      </span>
      <BandEditor
        v-else-if="kind === 'band'"
        :id="inputId"
        :model-value="arrayValue"
        :min="minValue"
        :max="maxValue"
        :unit="unitText"
        :label="displayLabel"
        :default-value="arrayDefault"
        :disabled="props.disabled"
        v-bind="bandEditorAttrs"
        @update:model-value="draft = $event"
        @commit="commit"
        @reset="emit('reset')"
      />
      <input
        v-else-if="kind === 'text'"
        :id="inputId"
        class="parameter-control__input"
        type="text"
        :value="stringValue"
        :disabled="props.disabled"
        v-bind="invalidAttrs"
        @change="onTextChange"
      />
      <Knob
        v-else-if="kind === 'knob'"
        :id="inputId"
        :model-value="numberValue"
        :min="minValue"
        :max="maxValue"
        :default-value="numberDefault"
        :unit="unitText"
        :label="displayLabel"
        :disabled="props.disabled"
        :invalid="props.invalid"
        :modified="props.source !== 'default'"
        :source="props.source"
        v-bind="numericAttrs"
        @update:model-value="draft = $event"
        @commit="commit"
        @reset="emit('reset')"
      />
      <Fader
        v-else-if="kind === 'fader'"
        :id="inputId"
        :model-value="numberValue"
        :min="minValue"
        :max="maxValue"
        :default-value="numberDefault"
        :unit="unitText"
        :label="displayLabel"
        :disabled="props.disabled"
        :invalid="props.invalid"
        :modified="props.source !== 'default'"
        :source="props.source"
        v-bind="numericAttrs"
        @update:model-value="draft = $event"
        @commit="commit"
        @reset="emit('reset')"
      />
      <ValueStepper
        v-else
        :id="inputId"
        :model-value="numberValue"
        :min="minValue"
        :max="maxValue"
        :default-value="numberDefault"
        :unit="unitText"
        :label="displayLabel"
        :disabled="props.disabled"
        :invalid="props.invalid"
        :modified="props.source !== 'default'"
        :source="props.source"
        v-bind="numericAttrs"
        @update:model-value="draft = $event"
        @commit="commit"
      />
    </div>

    <details class="parameter-help">
      <summary>{{ t("ink.help") }}</summary>
      <p>{{ displayLabel }} · {{ valueText }} {{ unitText }}</p>
      <p class="parameter-control__meta">{{ metaText }}</p>
      <p v-if="rangeText" class="parameter-control__range">{{ rangeText }}</p>
      <p v-if="props.reason" class="parameter-control__reason">{{ t("parameter.reason") }}：{{ props.reason }}</p>
      <p>{{ t("primitives.impact").replace("{impact}", props.definition.impact) }}</p>
    </details>
    <div class="parameter-control__footer">
      <AppButton size="sm" variant="ghost" :disabled="props.disabled" :aria-label="resetLabel" @click="emit('reset')">
        {{ t("parameter.reset") }}
      </AppButton>
    </div>
  </div>
</template>
