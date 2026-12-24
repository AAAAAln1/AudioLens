<script setup lang="ts">
import { computed } from "vue";
import { controls, maxHz, type Parameter, type Patch } from "../../core/live/parameters";
import PixelIcon from "../primitives/PixelIcon.vue";
import { liveText as l } from "../i18n/catalog/live";
const props = defineProps<{ ids: string[]; values: Patch; rate: number; disabled: boolean }>();
defineEmits<{ edit: [patch: Patch] }>();
const rows = computed(() => controls.filter((c) => props.ids.includes(c.id)));
// 把内部叫法换成小白能懂的输出名；参数 id 不变。
const label = (c: Parameter) => (c.id === "level" ? "总音量" : c.name);
const upperLimit = (c: Parameter) => (c.id.endsWith(".hz") ? maxHz(props.rate) : c.max);
function position(c: Parameter, value = props.values[c.id] ?? c.default) {
  const span = upperLimit(c) - c.min;
  return `${span > 0 ? Math.min(100, Math.max(0, ((value - c.min) * 100) / span)) : 0}%`;
}

// 拖动时只刷新轨道，仍由 change 提交参数。
function preview(c: Parameter, event: Event) {
  const input = event.target as HTMLInputElement;
  input.style.setProperty("--position", position(c, input.valueAsNumber));
}
</script>
<template>
  <div class="lv-rack">
    <div v-for="c in rows" :key="c.id" class="lv-rack__row">
      <button
        v-if="c.min === 0 && c.max === 1"
        :disabled="disabled"
        :aria-pressed="!!values[c.id]"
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
        ><output>{{ values[c.id] }} {{ c.unit }}</output>
        <input
          type="range"
          :data-testid="`live-${c.id}`"
          :aria-label="label(c)"
          :value="values[c.id]"
          :min="c.min"
          :max="upperLimit(c)"
          :style="{ '--position': position(c) }"
          :step="c.step"
          :disabled="disabled"
          @input="preview(c, $event)"
          @change="$emit('edit', { [c.id]: Number(($event.target as HTMLInputElement).value) })"
        />
      </label>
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
