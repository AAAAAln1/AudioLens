<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { NativeDevice, NativeRoute } from "../../app/live/nativeSources";
import type { Audition } from "../../app/live/systemEqualizer";
import { shortDeviceId } from "../../core/live/diagnosticsAdapters";
import { systemSourcesText as t } from "../i18n/catalog/systemSources";
import PixelIcon from "../primitives/PixelIcon.vue";

const props = defineProps<{
  devices: NativeDevice[];
  busy: boolean;
  loading: boolean;
  audition?: Audition | undefined;
}>();
const emit = defineEmits<{ start: [route: NativeRoute | undefined]; refresh: [] }>();
const mode = ref<keyof typeof t.mode>("loopback");
const source = ref("");
const selectingOutput = ref(false);
const output = ref<HTMLSelectElement>();
function chooseOutput() {
  selectingOutput.value = true;
  const picker = output.value;
  if (!picker || picker.disabled) return;
  picker.focus();
  try {
    picker.showPicker?.();
  } catch {
    // 部分 WebView 禁止主动展开，保留原生焦点和键盘选择。
  }
}
const preview = ref("");
const mic = ref("");
const gain = ref(0);
const monitorInput = ref("");
const monitorOutput = ref("");
const locked = computed(() => props.busy || props.loading);
const system = computed(() => mode.value === "loopback");
const gainText = computed(() => `${gain.value > 0 ? "+" : ""}${gain.value} dB`);

function problem(device: NativeDevice) {
  const code = device.reasonCode ?? device.probe?.currentError;
  if (code === "DEVICE_BUSY") return t.occupied;
  if (code === "DEVICE_LOST") return t.disconnected;
  if (code === "UNSUPPORTED" || device.probe?.supported === false) return t.unsupported;
  return code || !device.probe ? t.unknown : "";
}

function choices(kind: NativeDevice["kind"]) {
  const names = new Map<string, number>();
  const devices = props.devices
    .filter((d) => d.kind === kind && d.id)
    .map((d) => {
      const label = d.label?.trim();
      const name = label && label !== d.id ? label : t.unnamed;
      names.set(name, (names.get(name) ?? 0) + 1);
      return { id: d.id, name, recommended: d.roles.includes("multimedia"), issue: problem(d) };
    });
  const items = devices.map(({ id, name, recommended, issue }) => {
    const code = names.get(name)! > 1 || name === t.unnamed ? ` ${shortDeviceId(id)}` : "";
    const note = issue || (recommended ? t.recommended : "");
    return { id, recommended, disabled: !!issue, text: `${name}${code}${note ? ` · ${note}` : ""}` };
  });
  const available = items.filter((item) => !item.disabled);
  return {
    items,
    ids: new Set(available.map((item) => item.id)),
    preferred: available.find((item) => item.recommended)?.id ?? available[0]?.id ?? "",
  };
}
const outputs = computed(() => choices("audiooutput"));
const inputs = computed(() => choices("audioinput"));
const others = computed(() => outputs.value.items.filter((item) => item.id !== source.value));
const hasSecond = computed(() => others.value.some((item) => !item.disabled));

// 停流回执先让选择器重新挂载，随后才收到试听意图。两种顺序均从关闭麦克风开始。
watch(
  () => props.audition,
  (audition) => {
    if (!audition) return;
    mode.value = audition.mode;
    source.value = audition.inputId;
    selectingOutput.value = audition.mode === "loopback";
    preview.value = mic.value = "";
    gain.value = 0;
  },
  { immediate: true },
);
// 首次拿到列表时推荐默认设备，刷新时保留原选择，避免悄悄换到另一台设备。
watch(
  [outputs, inputs, locked],
  ([out, input, disabled]) => {
    if (disabled) return;
    source.value ||= out.preferred;
    monitorOutput.value ||= out.preferred;
    monitorInput.value ||= input.preferred;
  },
  { immediate: true },
);
watch(source, (id) => {
  if (preview.value === id) preview.value = "";
});
watch(mic, () => {
  gain.value = 0;
});

const outputIssue = computed(() => {
  if (!outputs.value.items.length) return t.missingOutput;
  return outputs.value.ids.size ? "" : t.unsupportedOutput;
});
const inputIssue = computed(() => {
  if (!inputs.value.items.length) return t.missingInput;
  return inputs.value.ids.size ? "" : t.unsupportedInput;
});
const route = computed<NativeRoute | undefined>(() => {
  if (mode.value === "file") return undefined;
  if (!system.value) return { kind: "monitor", inputId: monitorInput.value, outputId: monitorOutput.value };
  return {
    kind: "loopback",
    inputId: source.value,
    outputId: preview.value || null,
    micId: mic.value || null,
    micGainDb: mic.value ? gain.value : 0,
  };
});
const issue = computed(() => {
  const r = route.value;
  if (!r || r.kind === "apo" || outputIssue.value || (!system.value && inputIssue.value)) return "";
  const inputIds = system.value ? outputs.value.ids : inputs.value.ids;
  if (!inputIds.has(r.inputId) || (r.outputId && !outputs.value.ids.has(r.outputId))) return t.unavailable;
  if (r.inputId === r.outputId) return t.conflict;
  if (r.kind === "loopback" && r.micId) {
    if (r.micGainDb < -24 || r.micGainDb > 12 || !Number.isInteger(r.micGainDb * 2)) return t.invalidGain;
    if (!inputs.value.ids.has(r.micId)) return t.unavailable;
    if (r.micId === r.inputId || r.micId === r.outputId) return t.conflict;
  }
  return "";
});
const listening = computed(() => system.value && !!preview.value && !issue.value && !outputIssue.value);
const needsOutput = computed(() => system.value && selectingOutput.value && !preview.value);
const canStart = computed(
  () =>
    !locked.value &&
    !needsOutput.value &&
    (mode.value === "file" || (!issue.value && !outputIssue.value && (system.value || !inputIssue.value))),
);
function start() {
  if (canStart.value) emit("start", route.value);
}
</script>

<template>
  <section class="lv-panel sources" data-testid="system-sources" :aria-label="t.title">
    <div class="lv-line sources__bar">
      <h2><PixelIcon name="studio" />{{ t.title }}</h2>
      <button
        v-if="mode !== 'file'"
        class="lv-link"
        type="button"
        :disabled="locked"
        @click="!locked && emit('refresh')"
      >
        {{ t.refresh }}
      </button>
    </div>
    <div class="lv-line sources__modes" role="group" :aria-label="t.title">
      <button
        v-for="(name, key) in t.mode"
        :key="key"
        type="button"
        :aria-pressed="mode === key"
        :disabled="busy"
        @click="mode = key"
      >
        <PixelIcon :name="key === 'loopback' ? 'note' : key === 'monitor' ? 'mic' : 'folder'" />{{ name }}
      </button>
    </div>
    <p v-if="mode === 'file'">{{ t.file }}</p>
    <template v-else>
      <p v-if="!system">{{ t.headphones }}</p>
      <div class="lv-rack">
        <label v-if="system">
          {{ t.source }}
          <select v-model="source" :disabled="locked || !!outputIssue" data-testid="system-source">
            <option v-if="!outputs.items.some((d) => d.id === source)" :value="source" disabled>
              {{ loading ? t.loading : outputIssue || t.disconnected }}
            </option>
            <option v-for="d in outputs.items" :key="d.id" :value="d.id" :disabled="d.disabled">{{ d.text }}</option>
          </select>
        </label>
        <label v-if="system">
          {{ t.output }}
          <select
            ref="output"
            v-model="preview"
            :disabled="locked || (!hasSecond && !preview)"
            data-testid="system-output"
            :class="{ sources__target: needsOutput }"
          >
            <option value="">{{ t.silent }}</option>
            <option v-if="preview && !others.some((d) => d.id === preview)" :value="preview" disabled>
              {{ t.disconnected }}
            </option>
            <option v-for="d in others" :key="d.id" :value="d.id" :disabled="d.disabled">{{ d.text }}</option>
          </select>
        </label>
        <label v-if="system">
          {{ t.mic }}
          <select v-model="mic" :disabled="locked || (!!inputIssue && !mic)" data-testid="system-mic">
            <option value="">{{ t.off }}</option>
            <option v-if="mic && !inputs.items.some((d) => d.id === mic)" :value="mic" disabled>
              {{ t.disconnected }}
            </option>
            <option v-for="d in inputs.items" :key="d.id" :value="d.id" :disabled="d.disabled">{{ d.text }}</option>
          </select>
        </label>
        <template v-else>
          <label>
            {{ t.input }}
            <select v-model="monitorInput" :disabled="locked || !!inputIssue" data-testid="monitor-input">
              <option v-if="!inputs.items.some((d) => d.id === monitorInput)" :value="monitorInput" disabled>
                {{ loading ? t.loading : inputIssue || t.disconnected }}
              </option>
              <option v-for="d in inputs.items" :key="d.id" :value="d.id" :disabled="d.disabled">{{ d.text }}</option>
            </select>
          </label>
          <label>
            {{ t.listen }}
            <select v-model="monitorOutput" :disabled="locked || !!outputIssue" data-testid="monitor-output">
              <option v-if="!outputs.items.some((d) => d.id === monitorOutput)" :value="monitorOutput" disabled>
                {{ loading ? t.loading : outputIssue || t.disconnected }}
              </option>
              <option v-for="d in outputs.items" :key="d.id" :value="d.id" :disabled="d.disabled">{{ d.text }}</option>
            </select>
          </label>
        </template>
      </div>
      <template v-if="system">
        <p>{{ t.original }}</p>
        <details v-if="!locked && !outputIssue && hasSecond" data-testid="system-route-help">
          <summary>{{ t.routeHelp }}</summary>
          <ol>
            <li v-for="step in t.routeSteps" :key="step">{{ step }}</li>
          </ol>
        </details>
        <p v-else-if="!locked && !outputIssue">{{ t.second }}</p>
        <div v-if="mic && inputs.ids.has(mic)" class="lv-rack__row">
          <label
            >{{ t.gain }} <output>{{ gainText }}</output>
            <input
              v-model.number="gain"
              type="range"
              min="-24"
              max="12"
              step="0.5"
              :disabled="locked"
              :aria-label="t.gain"
              :aria-valuetext="gainText"
            />
          </label>
          <p>{{ t.gainHelp }}</p>
        </div>
      </template>
    </template>
    <div role="status">
      <p v-if="busy || loading">{{ busy ? t.waiting : t.loading }}</p>
      <template v-else-if="mode !== 'file'">
        <p v-if="outputIssue" class="lv-note">{{ outputIssue }}</p>
        <p v-if="inputIssue" :class="{ 'lv-note': !system || mic }">{{ inputIssue }}</p>
        <p v-if="issue" class="lv-note">{{ issue }}</p>
      </template>
    </div>
    <p v-if="audition && (mode === 'file' || (system && source === audition.inputId && (listening || needsOutput)))">
      {{ t.restore }}
    </p>
    <div
      v-if="system && !locked && !outputIssue && !issue"
      aria-live="polite"
      class="sources__notice"
      :class="{ 'sources__notice--off': !listening }"
    >
      <strong v-if="listening">{{ t.active }} · {{ others.find((item) => item.id === preview)?.text }}</strong>
      <template v-else>
        <strong>{{ t.noPreview }}</strong>
        <p>{{ needsOutput ? t.chooseHelp : t.recorded }}</p>
      </template>
    </div>
    <div class="lv-line sources__bar">
      <div v-if="system && !preview" class="lv-line">
        <button
          v-if="hasSecond && !needsOutput"
          type="button"
          class="lv-primary"
          data-testid="choose-listen"
          :disabled="locked"
          @click="chooseOutput"
        >
          {{ t.chooseOutput }}
        </button>
        <button
          type="button"
          :class="{ 'lv-primary': !hasSecond }"
          data-testid="choose-file"
          :disabled="locked"
          @click="mode = 'file'"
        >
          {{ t.filePreview }}
        </button>
      </div>
      <button
        v-if="needsOutput"
        type="button"
        data-testid="choose-analysis"
        :disabled="locked"
        @click="selectingOutput = false"
      >
        {{ t.only }}
      </button>
      <button
        v-else
        type="button"
        :class="{ 'lv-primary': !system || listening }"
        data-testid="system-start"
        :disabled="!canStart"
        @click="start"
      >
        {{ listening ? t.live : t.start[mode] }}
      </button>
    </div>
    <details class="sources__apo" data-testid="apo-entry">
      <summary>{{ t.apo.title }}</summary>
      <p>{{ t.apo.scope }}</p>
      <p>{{ t.apo.confirm }}</p>
      <p v-if="!outputs.ids.has(source)" class="lv-note">{{ t.apo.needOutput }}</p>
      <button
        type="button"
        data-testid="apo-start"
        :disabled="locked || !outputs.ids.has(source)"
        @click="emit('start', { kind: 'apo', outputId: source })"
      >
        {{ t.apo.start }}
      </button>
    </details>
  </section>
</template>

<style scoped>
.sources__bar {
  justify-content: space-between;
  margin-bottom: 6px;
}
.sources__modes button {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1 1 auto;
  gap: 8px;
}
.sources .lv-rack {
  grid-template-columns: repeat(auto-fit, minmax(min(166px, 100%), 1fr));
}
.sources .lv-rack label {
  gap: 5px;
  color: var(--lv-muted);
  font-size: 14px;
}
.sources select {
  width: 100%;
  text-overflow: ellipsis;
}
.sources select.sources__target {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px #ffca8355;
}
.sources__notice {
  margin: 12px 0;
  overflow-wrap: anywhere;
  color: #9aded4;
}
.sources__notice--off {
  color: var(--lv-sun);
  font-size: 14px;
}
.sources__notice p {
  display: inline;
  margin-left: 8px;
}
.sources .lv-rack__row {
  flex-wrap: wrap;
}
.sources .lv-rack__row label {
  flex: 1 1 260px;
}
</style>
