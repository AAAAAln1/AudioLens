<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import type { NativeDevice, NativeRoute } from "../../app/live/nativeSources";
import { inspectPlayback, inventory, readPlayback, roles, savePlayback } from "../../app/live/computerPlayback";
import { shortDeviceId } from "../../core/live/diagnosticsAdapters";
import { computerText as t } from "../i18n/catalog/computerPlayback";
import PixelIcon from "../primitives/PixelIcon.vue";

const props = defineProps<{
  devices: NativeDevice[];
  busy: boolean;
  active: boolean;
  takeover?: boolean;
  muted: boolean;
  refresh: () => Promise<void>;
  autoStart?: boolean;
}>();
const emit = defineEmits<{ start: [route: NativeRoute]; stop: [] }>();
const plan = shallowRef(readPlayback());
const output = ref("");
const cable = ref("");
const error = ref("");
const pending = ref(false);
// 开关只影响下次主动请求，实际接管状态以本机会话回执为准。
const automatic = ref(props.autoStart === true);
const autoAttempted = ref(false);
const list = computed(() => inventory(props.devices));
const state = computed(() => plan.value && inspectPlayback(props.devices, plan.value));
const locked = computed(() => pending.value || props.busy);
const eligible = computed(
  () =>
    list.value.destinations.some((d) => d.id === output.value) &&
    list.value.cables.some((d) => d.id === cable.value) &&
    roles.every((r) => list.value.current[r] && !list.value.detected.some((d) => list.value.current[r] === d.id)),
);
// 自动模式挑选当前默认的真实耳机与标准虚拟入口，绝不把虚拟线或未知设备当目标。
function preferred() {
  const { destinations, cables, current } = list.value;
  return {
    destination:
      destinations.find((d) => d.id === current.console && d.id === current.multimedia) ??
      destinations.find((d) => d.id === current.multimedia) ??
      destinations.find((d) => d.id === current.console),
    cable: cables[0],
  };
}
const current = computed(() => {
  if (props.active) return 5;
  if (!plan.value) return eligible.value ? 2 : 1;
  return state.value?.restored ? 4 : 3;
});
const showSteps = computed(() => !!plan.value || list.value.cables.length > 0);
let refreshing = false;

function label(id: string) {
  return `${list.value.outputs.find((d) => d.id === id)?.label || t.unavailable} · ${shortDeviceId(id)}`;
}
async function refreshWhenVisible() {
  // 从 Windows 声音设置切回本页时自动刷新一次；锁定或刷新进行中不重复触发。
  if (document.hidden || locked.value || refreshing) return;
  refreshing = true;
  try {
    await props.refresh();
  } catch {
    /* 自动刷新失败不打断当前操作，用户仍可手动点「重新检查」。 */
  } finally {
    refreshing = false;
  }
}
function visible() {
  void refreshWhenVisible();
}
onMounted(() => {
  document.addEventListener("visibilitychange", visible);
  window.addEventListener("focus", visible);
  prepareAuto();
});
onBeforeUnmount(() => {
  document.removeEventListener("visibilitychange", visible);
  window.removeEventListener("focus", visible);
});
async function check(action: "prepare" | "connect" | "stop" | "forget" | "refresh") {
  if (locked.value) return;
  pending.value = true;
  error.value = "";
  const previous = list.value.current;
  try {
    await props.refresh();
    if (props.busy) return;
    if (action === "prepare" && !plan.value && !props.active) {
      if (!eligible.value) {
        error.value = t.changed;
        return;
      }
      if (
        roles.some((r) => previous[r] !== list.value.current[r]) ||
        (readPlayback() && !(automatic.value && savePlayback()))
      ) {
        error.value = t.changedBeforeStart;
        return;
      }
      if (automatic.value) {
        emit("start", {
          kind: "loopback",
          inputId: cable.value,
          outputId: output.value,
          micId: null,
          micGainDb: 0,
          takeover: true,
        });
        return;
      }
      const draft = { original: list.value.current, source: cable.value, destination: output.value };
      if (!savePlayback(draft)) {
        error.value = t.storage;
        return;
      }
      plan.value = draft;
    } else if (action === "connect" && !props.active && state.value?.route) emit("start", state.value.route);
    else if (action === "stop" && props.active) {
      if (state.value?.restored) emit("stop");
      else error.value = t.restore;
    } else if (
      action === "forget" &&
      !props.active &&
      state.value &&
      !state.value.assigned.length &&
      roles.every((r) => list.value.current[r])
    ) {
      if (savePlayback()) plan.value = undefined;
      else error.value = t.storage;
    }
  } finally {
    pending.value = false;
  }
}
function prepareAuto() {
  if (!props.autoStart || props.active) return;
  // 旧版手动方案已恢复时让位于自动接管；中断未恢复的方案保留供核对。
  if (plan.value && state.value?.restored) {
    if (!savePlayback()) {
      error.value = t.storage;
      return;
    }
    plan.value = undefined;
  }
  if (plan.value) return;
  const next = preferred();
  if (!output.value && next.destination) output.value = next.destination.id;
  if (!cable.value && next.cable) cable.value = next.cable.id;
  if (autoAttempted.value || !automatic.value || props.busy || pending.value || !eligible.value) return;
  autoAttempted.value = true;
  void check("prepare");
}
watch([() => props.autoStart, () => props.active, () => props.busy, () => props.devices, plan, automatic], prepareAuto);
</script>
<template>
  <details
    v-if="active && takeover"
    class="lv-panel computer computer--managed"
    data-testid="computer-managed"
    :open="muted"
  >
    <summary>{{ t.automatic }} · {{ t.restoreDetails }}</summary>
    <div class="lv-line">
      <p role="status">{{ muted ? t.muted : t.temporary }}</p>
      <button :disabled="locked" data-testid="computer-restore" @click="emit('stop')">
        {{ muted ? t.stopMuted : t.return }}
      </button>
    </div>
  </details>
  <section v-else-if="!active || plan" class="lv-panel computer" data-testid="computer-playback">
    <div class="lv-line">
      <h2><PixelIcon name="headphones" />{{ t.title }}</h2>
      <button class="lv-link" :disabled="locked" @click="check('refresh')">{{ t.check }}</button>
    </div>
    <template v-if="!plan">
      <p>{{ t.scope }}</p>
      <p v-if="list.outputs.some((d) => /FxSound/i.test(d.label || ''))" class="lv-note">{{ t.other }}</p>
      <div v-if="list.detected.length && !list.cables.length" class="lv-note" role="status">
        {{ t.inactive }} {{ t.format }} <a href="ms-settings:sound">{{ t.settings }}</a>
      </div>
      <div v-else-if="!list.cables.length" class="computer__install" data-testid="computer-install">
        <h3>{{ t.installTitle }}</h3>
        <p>{{ t.install }}</p>
        <details>
          <summary>{{ t.setupDetails }}</summary>
          <p>{{ t.installPolicy }}</p>
          <ol class="computer__steps">
            <li v-for="step in t.installSteps" :key="step">{{ step }}</li>
          </ol>
          <p class="computer__url">
            <strong data-testid="computer-install-url">{{ t.installUrl }}</strong>
            <span>{{ t.installLink }}</span>
          </p>
          <p>{{ t.installNote }}</p>
        </details>
      </div>
      <template v-else>
        <div class="lv-rack">
          <label
            >{{ t.output
            }}<select v-model="output" :disabled="locked">
              <option value="" disabled>{{ t.pick }}</option>
              <option v-for="d in list.destinations" :key="d.id" :value="d.id">{{ label(d.id) }}</option>
            </select></label
          >
          <label
            >{{ t.input
            }}<select v-model="cable" :disabled="locked">
              <option value="" disabled>{{ t.verify }}</option>
              <option v-for="d in list.cables" :key="d.id" :value="d.id">{{ label(d.id) }}</option>
            </select></label
          >
        </div>
        <label class="computer__switch">
          <input v-model="automatic" data-testid="computer-takeover" type="checkbox" role="switch" :disabled="locked" />
          {{ t.automatic }}
        </label>
        <p>{{ automatic ? `${t.confirm} ${t.temporary}` : t.before }}</p>
        <p v-if="list.cables.some((d) => roles.some((r) => list.current[r] === d.id))" class="lv-note">
          {{ t.reset }} <a href="ms-settings:sound">{{ t.settings }}</a>
        </p>
        <button
          class="lv-primary"
          data-testid="computer-start"
          :disabled="locked || !eligible"
          @click="check('prepare')"
        >
          {{ automatic ? t.enable : t.prepare }}
        </button>
      </template>
    </template>
    <template v-else-if="state">
      <p>{{ label(plan.source) }} → {{ label(plan.destination) }}</p>
      <p v-if="muted" role="alert">{{ t.muted }}</p>
      <p v-if="!active && state.restored">{{ t.setup }}</p>
      <p v-if="active || state.assigned.length">{{ t.restore }}</p>
      <p role="status">{{ state.restored ? t.original : state.reason || t.wait }}</p>
      <details :open="!!state.reason && !state.restored">
        <summary>{{ t.snapshot }}</summary>
        <p v-for="r in roles" :key="r">
          {{ t.roles[r] }} · {{ label(plan.original[r]) }} → {{ label(list.current[r]) }}
        </p>
      </details>
      <div class="lv-line">
        <a href="ms-settings:sound" data-testid="computer-settings">{{ t.settings }}</a>
        <button v-if="!active" class="lv-primary" :disabled="locked" @click="check('connect')">{{ t.connect }}</button>
        <button v-else :disabled="locked" @click="check('stop')">{{ t.stop }}</button>
        <button v-if="!active && !state.assigned.length" :disabled="locked" @click="check('forget')">
          {{ t.forget }}
        </button>
      </div>
      <p>{{ active ? t.restoreHint : t.settingsHint }}</p>
    </template>
    <details v-if="showSteps && !automatic">
      <summary>{{ t.how }}</summary>
      <ol class="computer__steps" data-testid="computer-steps">
        <li v-for="(step, i) in t.steps" :key="step.title" v-bind="current === i + 1 ? { 'aria-current': 'step' } : {}">
          <strong
            >{{ step.title }}<span v-if="current === i + 1" class="computer__current">{{ t.current }}</span></strong
          >
          <span>{{ step.body }}</span>
        </li>
      </ol>
    </details>
    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>
<style scoped>
.computer {
  overflow-wrap: anywhere;
  border-top-color: var(--lv-sun);
}
.computer h2 .pixel-icon {
  color: var(--lv-sun);
}
.computer:focus-within {
  border-color: var(--lv-sun);
}
.computer--managed {
  padding-block: 0;
  border-top-color: var(--lv-cyan);
}
.computer--managed .lv-line {
  padding: 0 0 12px;
  justify-content: space-between;
}
.computer__switch {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  gap: 10px;
  cursor: pointer;
}
.computer__switch input {
  appearance: none;
  width: 46px;
  height: 26px;
  min-height: 26px;
  color: var(--lv-muted);
  margin: 0;
  border: 2px solid currentColor;
  background: #10142a;
  cursor: pointer;
}
.computer__switch input::after {
  content: "";
  display: block;
  margin: 3px;
  width: 16px;
  height: 16px;
  background: currentColor;
}
.computer__switch input:checked {
  color: var(--accent);
}
.computer__switch input:checked::after {
  transform: translateX(20px);
}
.computer select {
  width: 100%;
}
.computer a {
  color: #9aded4;
  padding-block: 12px;
}
.computer__install {
  margin-top: 15px;
  padding: 14px 16px 6px;
  color: var(--lv-muted);
  background: var(--lv-panel-deep);
  border-left: 4px solid var(--lv-sun);
}
.computer__install h3 {
  margin-top: 0;
}
.computer .lv-line h2 {
  margin-right: auto;
}
.computer .lv-rack label {
  min-width: 0;
  display: block;
}
.computer .lv-rack select {
  margin-top: 6px;
}
.computer .lv-primary {
  width: 100%;
  margin: 9px 0;
}
.computer__url strong {
  color: var(--lv-ink);
  user-select: all;
}
.computer__install p,
.computer__install li {
  color: inherit;
}
.computer__url {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
}
.computer__steps {
  display: grid;
  gap: 8px;
  margin: 10px 0;
  padding-left: 1.4em;
  font-size: 14px;
  color: var(--quiet);
}
.computer__steps li {
  min-width: 0;
  padding-left: 2px;
}
.computer__steps strong {
  display: block;
  color: var(--accent);
  font-weight: 700;
}
.computer__steps li[aria-current="step"] > span {
  color: var(--ink);
}
.computer__steps li[aria-current="step"] strong {
  color: #fff;
}
.computer__current {
  display: inline-block;
  margin-left: 6px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--accent);
  color: #261727;
  font-size: 12px;
  font-weight: 700;
}
</style>
