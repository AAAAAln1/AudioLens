<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, watch } from "vue";
import type { equalizerGesture } from "../../app/live/equalizerGesture";
import { controls, maxHz, type Parameter, type Patch } from "../../core/live/parameters";
import { tuningControlsText as tc } from "../i18n/catalog/tuningControls";
import PixelIcon from "../primitives/PixelIcon.vue";
import { liveText as l } from "../i18n/catalog/live";
const props = defineProps<{
  ids: string[];
  values: Patch;
  rate: number;
  disabled: boolean;
  gesture?: ReturnType<typeof equalizerGesture>;
}>();
const emit = defineEmits<{ edit: [patch: Patch] }>();
const local = shallowRef<{ id: string; value: number }>();
const draft = computed(() => props.gesture?.position.value ?? local.value);
const shown = (id: string) => draft.value?.id === id ? draft.value.value : props.values[id];
// 预览回执会短暂锁住其他控件，当前拖动的滑块必须保持原节点和指针焦点。
const locked = (id: string) => props.gesture?.held.value ? draft.value?.id !== id : props.disabled;
const rows = computed(() => controls.filter((c) => props.ids.includes(c.id)));
// 把内部叫法换成小白能懂的输出名；参数 id 不变。
const label = (c: Parameter) => (c.id === "level" ? tc.masterVolume : c.name);
const upperLimit = (c: Parameter) => (c.id.endsWith(".hz") ? maxHz(props.rate) : c.max);
function position(c: Parameter, value = shown(c.id) ?? c.default) {
  const span = upperLimit(c) - c.min;
  return `${span > 0 ? Math.min(100, Math.max(0, ((value - c.min) * 100) / span)) : 0}%`;
}

// 只提示当前处理节点的实际状态，不擅自开启压缩、门限或解除旁路。
function inactive(id: string) {
  if (!props.gesture || id.endsWith(".type")) return "";
  const p = props.values;
  if (p.bypass && !["pan", "level", "send0", "send2"].includes(id)) return tc.dryBypass;
  if (/^g(10|31)\./.test(id) && p.eqOff) return tc.graphicBypass;
  if (/^p\d\./.test(id)) {
    if (p.peOff) return tc.parametricBypass;
    if (!p[`${id.split('.')[0]}.on`]) return tc.bandOff;
  }
  if (["threshold", "ratio", "attack", "release", "makeup"].includes(id) && !p.compOn) return tc.compressorOff;
  if (id === "hpf" && !p.hpfOn) return tc.highPassOff;
  if (id === "gate" && !p.gateOn) return tc.gateOff;
  if (id === "ess" && !p.essOn) return tc.deEsserOff;
  if (id === "target" && !p.auto) return tc.autoOff;
  return "";
}
let owned = "";
let discarded = false;
function preview(id: string, event: Event) {
  const input = event.target as HTMLInputElement;
  if (discarded || locked(id)) {
    input.valueAsNumber = shown(id)!;
    return;
  }
  const value = input.valueAsNumber;
  if (props.gesture) {
    props.gesture.preview(id, value);
    if (props.gesture.held.value && draft.value?.id === id) owned = id;
  } else local.value = { id, value };
}
function finish(cancel = false) {
  if (!owned) return;
  owned = "";
  discarded = cancel;
  props.gesture?.finish(cancel);
}
function change(id: string, event: Event) {
  if (props.gesture) return finish();
  const value = (event.target as HTMLInputElement).valueAsNumber;
  local.value = undefined;
  if (!props.disabled && !discarded) emit("edit", { [id]: value });
}
function cancel(event?: Event) {
  if (owned || local.value) event?.stopPropagation();
  local.value = undefined;
  finish(true);
}
watch(() => props.gesture?.interrupted.value, (failed) => {
  if (failed && owned) {
    owned = "";
    discarded = true;
  }
});
onBeforeUnmount(cancel);
</script>
<template>
  <div class="lv-rack">
    <div v-for="c in rows" :key="c.id" class="lv-rack__row" :class="{ 'lv-rack__row--active': draft?.id === c.id }">
      <button
        v-if="c.min === 0 && c.max === 1"
        :disabled="disabled"
        :aria-pressed="!!values[c.id]"
        :data-off="tc.off"
        :data-on="tc.on"
        @click="$emit('edit', { [c.id]: Number(!values[c.id]) })"
      >
        {{ label(c) }}
      </button>
      <label v-else-if="c.id.endsWith('.type')"
        >{{ label(c)
        }}<select
          :value="values[c.id]"
          :disabled="disabled"
          @change="$emit('edit', { [c.id]: Number(($event.target as HTMLSelectElement).value) })"
        >
          <option v-for="(name, i) in l.filterNames" :key="name" :value="i">{{ name }}</option>
        </select></label
      >
      <label v-else>
        <span>{{ label(c) }}</span
        ><output>{{ shown(c.id) }} {{ c.unit }}</output>
        <input
          type="range"
          :data-testid="`live-${c.id}`"
          :aria-label="label(c)"
          :aria-valuetext="`${shown(c.id)} ${c.unit} ${inactive(c.id)}`.trim()"
          :value="shown(c.id)"
          :min="c.min"
          :max="upperLimit(c)"
          :style="{ '--position': position(c) }"
          :step="c.step"
          :disabled="locked(c.id)"
          @pointerdown="discarded = false"
          @keydown="discarded = false"
          @keydown.esc="cancel"
          @input="preview(c.id, $event)"
          @change="change(c.id, $event)"
          @pointerup="finish()"
          @pointercancel="cancel"
          @blur="finish()"
        />
      </label>
      <small v-if="(c.min !== 0 || c.max !== 1) && inactive(c.id)">{{ inactive(c.id) }}</small>
      <button
        :disabled="disabled || values[c.id] === c.default"
        :aria-label="l.reset + c.name"
        :title="l.reset + c.name"
        @click="$emit('edit', { [c.id]: c.default })"
      >
        <PixelIcon name="reset" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.lv .lv-rack__row--active {
  border-color: var(--lv-sun);
}
.lv-rack__row--active output { color: var(--lv-sun-ink); }
.lv-rack__row small { color: var(--lv-muted); }
.native__advanced .lv-rack__row button[aria-pressed]::after { content: attr(data-off); margin-left: auto; }
.native__advanced .lv-rack__row button[aria-pressed='true']::after { content: attr(data-on); }
.lv-rack__row input[type="range"] { touch-action: pan-y; }
</style>
