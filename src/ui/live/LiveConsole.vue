<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from "vue";
import { fromWebSession, shortDeviceId, type DiagnosticInput } from "../../core/live/diagnostics";
import { outputDiagnosticsText as dText } from "../i18n/catalog/outputDiagnostics";
import OutputDiagnostics from "./OutputDiagnostics.vue";
import { liveText as l } from "../i18n/catalog/live";
import { useLive } from "./live-actions";
import PixelIcon from "../primitives/PixelIcon.vue";
import { TRACK_NAMES } from "../../core/live/mix";
import LiveRack from "./LiveRack.vue";
import SignalMeters from "./SignalMeters.vue";
import LiveStage from "./LiveStage.vue";
import EqualizerPanel from "./EqualizerPanel.vue";
import WebTuning from "./WebTuning.vue";
import { webText as w } from "./webText";
import TakeTimeline from "./TakeTimeline.vue";
import AutoAdjust from "./AutoAdjust.vue";
import AlertHistory from "./AlertHistory.vue";
import TakeLocator from "./TakeLocator.vue";
import SceneLibrary from "./SceneLibrary.vue";
import DeviceCalibration from "./DeviceCalibration.vue";
import "./live.css";
const props = defineProps<{ visible: boolean; back: (file?: File) => Promise<void> }>();
const liveControls = useLive(props.back, () => props.visible);
const {
  session: s,
  busy,
  act,
  load,
  media,
  changeFile,
  devices,
  mic,
  free,
  refresh,
  reading,
  liveError,
  monitor,
  panic,
  edit,
  binding,
  applyScene,
  applyCalibration,
  query,
  approval,
  ask,
  approve,
  reject,
  track,
  tap,
  takes,
  scan,
  fileAction,
  volumes,
  volume,
  pick,
  hasPicker,
  leave,
} = liveControls;
const alert = ref<HTMLElement>();
const locator = ref<InstanceType<typeof TakeLocator>>();
watch(liveError, (value) => {
  if (value && props.visible) void nextTick(() => alert.value?.scrollIntoView?.({ block: "nearest" }));
});
const root = ref<HTMLElement>(),
  file = ref<HTMLInputElement>(),
  devicePanel = ref<HTMLDetailsElement>();
const progress = computed(() => reading.value?.progress ?? -1);
const result = computed(() => reading.value?.result);
const step = computed(() => (progress.value < 150 ? 0 : progress.value < 550 ? 1 : 2));
const disabled = computed(() => busy.value || !s.current);
const locked = computed(() => busy.value || s.recording !== "off");
const diagnostics = shallowRef<DiagnosticInput>();
function check() {
  // 媒体元素和轨道不受 Vue 跟踪，每次重查都重新读取，表头保留原采样时间。
  diagnostics.value = fromWebSession(s, performance.now());
}
watch([() => props.visible, () => s.current, () => s.selected], () => {
  diagnostics.value = undefined;
});
watch([() => s.emergency, () => s.listening, () => s.output, busy], () => {
  if (diagnostics.value) check();
});
function outputName(id: string) {
  if (!id) return l.system;
  const device = devices.value.find((d) => d.kind === "audiooutput" && d.id === id);
  return `${device?.label || dText.unknown} ${shortDeviceId(id)}`;
}
function changeSink(e: Event) {
  const control = e.target as HTMLSelectElement;
  const id = control.value;
  if (id === s.output) return;
  control.value = s.output;
  if (!window.confirm(l.changeOutput)) return;
  void act(() => s.sink(id));
}
const endpoint = computed(() => outputName(s.output));
function actualOutput() {
  const context = s.graph?.context as (AudioContext & { sinkId?: unknown }) | undefined;
  const id = context?.sinkId;
  return typeof id === "string" ? outputName(id) : dText.unknown;
}
const recordStatus = computed(
  () =>
    ({ off: "", active: l.onAir, paused: l.paused, arming: l.arm, finalizing: l.finish, recoverable: l.recoverable })[
      s.recording
    ],
);
const trial = (n: number) => act(async () => s.graph?.request("trial", { step: n }));
function transport() {
  void act(async () => {
    const m = s.current?.media;
    if (!m || !s.graph) return;
    if (m.paused) {
      await s.graph.context.resume();
      await m.play();
    } else m.pause();
    await s.graph.request("paused", { step: Number(m.paused) });
  });
}
function jump(selector: string) {
  const target = root.value?.querySelector<HTMLElement>(selector);
  if (!target) return;
  if (target instanceof HTMLDetailsElement) target.open = true;
  target.scrollIntoView({ block: "start" });
  (target.querySelector<HTMLElement>("summary, input[maxlength],button:not(:disabled)") ?? target).focus({
    preventScroll: true,
  });
}
function focus() {
  if (props.visible) void nextTick(() => root.value?.focus());
}
watch(() => props.visible, focus, { immediate: true });
function record() {
  void act(async () => {
    if (s.recording === "off") await s.startRecording();
    else await s.stopRecording();
    await refresh();
  });
}
function remove() {
  if (s.saved && window.confirm(l.deleteAsk))
    void act(async () => {
      await s.remove(s.saved!);
      takes.value = (await s.list()).takes;
    });
}
</script>
<template>
  <main ref="root" class="lv" data-testid="live" tabindex="-1" @keydown.stop>
    <div class="lv-body lv-body--web">
      <LiveStage :locked="busy" :level="reading?.peaks[s.selected] ?? 0" @back="leave">
        <p data-testid="web-scope">{{ w.scope }}</p>
        <div class="lv-launch">
          <button class="lv-key lv-key--play" data-testid="live-demo" :disabled="locked" @click="load('demo')">
            <PixelIcon name="play" />{{ w.sampleDirect }}
          </button>
          <button class="lv-key" :disabled="locked" @click="file?.click()">
            <PixelIcon name="folder" />{{ l.file }}
          </button>
        </div>
        <template #nav>
          <nav class="lv-topnav" :aria-label="l.navigation.label">
            <a class="is-on" href="#lv-tuning" @click.prevent="jump('.lv-tuning-panel')"><b>01</b>{{ l.navigation.stage }}</a>
            <a href="#lv-pro" @click.prevent="jump('.lv-professional')"><b>02</b>{{ l.navigation.advanced }}</a>
            <a href="#lv-agent" @click.prevent="jump('.lv-agent')"><b>03</b>{{ l.navigation.assistant }}</a>
            <a href="#lv-takes" @click.prevent="jump('.lv-takes')"><b>04</b>{{ l.navigation.recording }}</a>
            <a href="./native-console.html" target="_blank" rel="noopener" data-testid="native-showcase-link">{{
              l.nativeShowcase
            }}</a>
          </nav>
          <strong v-if="recordStatus" class="lv-top__record" aria-live="polite">{{ recordStatus }}</strong>
          <button class="lv-danger lv-top__panic" :aria-pressed="s.emergency" data-testid="emergency" @click="panic">
            <PixelIcon name="mute" />{{ s.emergency ? l.restore : l.panic }}
          </button>
        </template>
      </LiveStage>
      <div class="lv-signal-strip">
        <span><i class="lv-dot" :class="{ 'lv-dot--green': s.current }" />{{ s.current ? l.ready : l.off }}</span>
        <span data-testid="live-source"
          ><PixelIcon name="note" />{{ s.current?.name ?? l.navigation.welcome }}</span
        >
        <span><PixelIcon name="headphones" />{{ endpoint }} · {{ s.listening < 0 ? l.safe : l.phone }}</span>
        <output v-if="s.graph" data-testid="live-revision"
          >{{ s.rate }} Hz · {{ l.rev }} {{ s.getSnapshot().revision }} ·
          {{ s.params.bypass ? l.original : l.processing }}</output
        >
      </div>
      <p v-if="liveError" ref="alert" role="alert" class="lv-note">{{ liveError }}</p>
      <p v-if="s.emergency" class="lv-note">{{ l.panic }} · {{ l.muteScope }}</p>
      <section class="lv-console-grid">
        <section class="lv-panel lv-input-panel" data-testid="live-input-panel">
          <div class="lv-source-row">
            <h2>{{ l.source }}</h2>
            <label class="lv-channel"
              >{{ l.channel
              }}<select
                :value="s.selected"
                :aria-label="l.channel"
                :disabled="busy"
                @change="act(() => s.select(Number(($event.target as HTMLSelectElement).value)))"
              >
                <option v-for="(name, i) in l.channels" :key="i" :value="i">
                  {{ i + 1 }} · {{ name }} {{ s.sources[i]?.name }}
                </option>
              </select></label
            >
            <div class="lv-source-grid">
              <input
                ref="file"
                type="file"
                data-testid="live-file"
                hidden
                accept="audio/*,video/*"
                @change="changeFile"
              />
              <button class="lv-source-card" data-testid="live-mic" :disabled="locked" @click="load('mic')">
                <PixelIcon name="mic" />{{ l.mic }}
              </button>
              <button class="lv-source-card" :disabled="locked" @click="load('tab')">
                <PixelIcon name="tab" />{{ l.tab }}
              </button>
            </div>
            <span v-if="!s.current" data-testid="web-sample-hint">{{ w.sampleHint }}</span>
          </div>
          <div v-if="media" class="lv-transport">
            <button
              class="lv-icon-button"
              :disabled="busy"
              data-testid="live-play"
              :aria-label="media.paused ? l.play : l.pause"
              @click="transport"
            >
              <PixelIcon :name="media.paused ? 'play' : 'pause'" />
            </button>
            <output>{{ media.time.toFixed(1) }} / {{ media.duration.toFixed(1) }} s</output>
            <input
              class="lv-seek"
              :aria-label="l.locate"
              type="range"
              :min="0"
              :max="media.duration"
              :style="{ '--position': `${media.duration > 0 ? (media.time / media.duration) * 100 : 0}%` }"
              step="0.01"
              :value="media.time"
              @change="s.current!.media!.currentTime = Number(($event.target as HTMLInputElement).value)"
            />
            <button class="lv-link" :aria-pressed="media.loop" @click="s.current!.media!.loop = !media.loop">
              {{ l.loop }}
            </button>
          </div>
          <div class="lv-actions">
            <button class="lv-primary lv-listen" :disabled="busy || !s.mask" @click="monitor">
              <PixelIcon name="headphones" />{{ s.listening < 0 ? l.listen : l.disable }}
            </button>
            <button :disabled="disabled" data-testid="live-trial" @click="trial(0)">{{ l.test }}</button>
            <button
              :disabled="busy || !s.mask || !['off', 'active', 'paused'].includes(s.recording)"
              data-testid="live-record"
              :class="{ 'lv-danger': s.recording !== 'off' }"
              @click="record"
            >
              {{ s.recording === "off" ? l.record : l.end }}
            </button>
            <button
              v-if="['paused', 'active'].includes(s.recording)"
              :disabled="busy"
              @click="act(() => s.pauseRecording())"
            >
              {{ s.recording === "active" ? l.recPause : l.resume }}
            </button>
            <output v-if="s.rate && recordStatus" data-testid="record-time"
              >{{ (s.recorded / s.rate).toFixed(2) }} s</output
            >
            <button v-if="s.current" :disabled="locked" @click="act(() => s.detach(s.selected))">{{ l.stop }}</button>
          </div>
          <details
            ref="devicePanel"
            data-testid="live-devices"
            class="lv-details"
            @toggle="!devicePanel?.open && (diagnostics = undefined)"
          >
            <summary><PixelIcon name="settings" />{{ l.settings }}</summary>
            <p>{{ l.scope }}</p>
            <p>{{ s.current?.details ?? l.noMic }}</p>
            <p v-if="s.current?.kind === 'mic'" data-testid="live-active-input">
              {{ dText.activeInput }} · {{ s.current.name }}
              {{ shortDeviceId(s.current.settings.deviceId ?? "") || dText.unknown }}
            </p>
            <p data-testid="live-active-output">{{ dText.activeOutput }} · {{ actualOutput() }}</p>
            <div class="lv-line">
              <button @click="act(refresh)">{{ l.refresh }}</button
              ><label
                >{{ l.inputType
                }}<select v-model="mic">
                  <option value="">{{ l.noDevice }}</option>
                  <option v-for="d in devices.filter((x) => x.kind === 'audioinput')" :key="d.id" :value="d.id">
                    {{ d.label }} {{ shortDeviceId(d.id) }}
                  </option>
                </select></label
              ><label v-if="s.capabilities().output.supported"
                >{{ l.output
                }}<select :disabled="locked" :value="s.output" @change="changeSink">
                  <option value="">{{ l.system }}</option>
                  <option v-for="d in devices.filter((x) => x.kind === 'audiooutput')" :key="d.id" :value="d.id">
                    {{ d.label }} {{ shortDeviceId(d.id) }}
                  </option>
                </select></label
              ><span v-else>{{ l.only }}</span>
            </div>
            <button data-testid="live-diagnostics" @click="check">{{ diagnostics ? l.retry : l.noSound }}</button>
            <OutputDiagnostics v-if="diagnostics" :input="diagnostics" @recheck="check" />
            <DeviceCalibration
              v-if="s.rate"
              :output-id="s.output"
              :rate="s.rate"
              :disabled="locked"
              :apply-calibration="applyCalibration"
            />
          </details>
        </section>
        <section id="lv-tuning" class="lv-panel lv-tuning-panel">
          <WebTuning :controls="liveControls" />
          <SignalMeters v-if="s.graph" :reading="reading" />
          <p v-for="a in reading?.alerts" :key="a.id" role="status">
            {{ a.message }} · {{ a.evidence }} · {{ a.frame }} {{ l.frame }}
          </p>
          <details v-if="s.graph" class="lv-details">
            <summary>{{ l.alertHistory }}</summary>
            <AlertHistory :reading="reading" @locate="locator?.locate($event)" />
            <TakeLocator ref="locator" :session="s" :visible="visible" :track="track" :disabled="busy" />
          </details>
        </section>
      </section>
      <section v-if="progress >= 0" class="lv-panel lv-trial">
        <div class="lv-kicker">03 / {{ l.trial }}</div>
        <h2>{{ l.trial }}</h2>
        <p>{{ l.trialInfo }}</p>
        <strong v-if="progress < 750">{{ l.steps[step] }}</strong>
        <progress :aria-label="l.trial" :value="progress" max="750" /> {{ (progress / 50).toFixed(1) }} / 15 s
        <p v-if="reading?.failure">{{ reading.failure }}</p>
        <p v-if="result">
          {{ l.noise }} {{ result.noise?.toFixed(1) ?? "-∞" }} dBFS · {{ l.speech }} {{ result.rms.toFixed(1) }} dBFS ·
          {{ l.talk }} {{ (result.ratio * 100).toFixed(0) }}% · {{ l.snr }} {{ result.snr?.toFixed(1) ?? l.idle }} dB ·
          {{ l.peakRoom }} {{ result.headroom.toFixed(1) }} dB
        </p>
        <button v-if="result" @click="ask(result.patch)">{{ l.trialResult }}</button
        ><button @click="trial(Math.max(0, step - 1))">{{ l.back }}</button
        ><button @click="trial(-1)">{{ l.cancel }}</button>
      </section>
      <details id="lv-pro" class="lv-panel lv-professional">
        <summary><span class="lv-kicker">02</span>{{ l.professional }} · {{ l.mix }}</summary>
        <p>{{ l.nodeOrder }}</p>
        <SceneLibrary :session="s" :disabled="busy" :apply-scene="applyScene" />
        <LiveRack :values="s.params" :rate="s.rate" :disabled="disabled" @edit="edit" />
        <EqualizerPanel
          v-if="s.rate"
          :channel="s.selected"
          :output-id="s.output"
          :preset-id="binding.id"
          :preset-version="`v1:${binding.intensity}`"
          :params="s.params"
          :rate="s.rate"
          :disabled="disabled"
          @edit="edit"
        />
      </details>
      <section id="lv-agent" class="lv-panel lv-agent">
        <h2>
          <i class="lv-cat" aria-hidden="true" /><span class="lv-kicker">03</span>{{ l.agent
          }}<small>{{ s.current?.name || l.channels[s.selected] }}</small>
        </h2>
        <form class="lv-line" @submit.prevent="ask()">
          <input v-model="query" class="lv-seek" :aria-label="l.agent" :placeholder="l.prompt" maxlength="250" /><button
            :disabled="disabled || !query.trim()"
          >
            {{ l.propose }}
          </button>
        </form>
        <div v-if="approval" class="lv-line">
          <p>{{ approval.summary }}</p>
          <button @click="approve">{{ l.apply }}</button><button @click="reject">{{ l.reject }}</button>
        </div>
        <div class="lv-line lv-prompts">
          <button v-for="q in l.conversation.examples" :key="q" @click="query = q">
            {{ q }}
          </button>
        </div>
        <details>
          <summary>{{ l.conversation.permissions }}</summary>
          <AutoAdjust :session="s" :visible="visible" :disabled="busy" />
        </details>
        <details>
          <summary>{{ l.history }} · {{ s.history.length }}</summary>
          <p v-for="h in s.history.slice(-16)" :key="h.frame">
            {{ h.source }} · {{ l.channels[h.index] }} · {{ l.frame }} {{ h.frame }} · {{ JSON.stringify(h.after) }}
          </p>
        </details>
      </section>
      <section id="lv-takes" class="lv-panel lv-takes">
        <h2><span class="lv-kicker">04</span><PixelIcon name="folder" />{{ l.takes }}</h2>
        <button
          v-if="s.recording === 'recoverable'"
          :disabled="busy"
          @click="
            act(async () => {
              await s.close();
              takes = (await s.list()).takes;
            })
          "
        >
          {{ l.recoverSession }}
        </button>
        <p>{{ s.dir?.name ?? l.path }} · {{ l.space }} {{ free === null ? l.idle : `${free} MiB` }}</p>
        <div class="lv-line">
          <button v-if="hasPicker" :disabled="locked" @click="pick(false)">{{ l.folder }}</button
          ><button :disabled="locked" @click="scan">{{ l.inspect }}</button
          ><button v-for="t in takes" :key="t.id" :disabled="locked" @click="s.saved = t">
            {{ l.open }} {{ t.id.slice(5, 11) }} · {{ (Number(t.frames) / t.rate).toFixed(1) }} s
          </button>
        </div>
        <div v-if="s.saved" class="lv-line">
          <strong
            >{{ s.saved.status === "complete" ? l.saved : l.recoverable }} · {{ s.saved.frames }} {{ l.frame }}</strong
          >
          <select v-model="track" :disabled="locked" :aria-label="l.track">
            <option v-for="tr in s.saved.tracks" :key="tr.id" :value="tr.tap">{{ TRACK_NAMES[tr.tap] }}</option>
          </select>
          <button :disabled="!tap || locked" data-testid="live-wav" @click="fileAction()">{{ l.save }}</button>
          <button v-if="hasPicker" :disabled="locked" @click="pick(true)">{{ l.project }}</button>
          <template v-if="volumes.length">
            <span role="status">{{ l.chooseVolume }}</span>
            <select v-model="volume" :disabled="locked" :aria-label="l.selectVolume">
              <option v-for="(part, i) in volumes" :key="part.name" :value="i">{{ l.volume }} {{ i + 1 }}</option>
            </select>
          </template>
          <button :disabled="!tap || locked" data-testid="live-studio" @click="fileAction(true)">
            {{ l.transfer }}
          </button>
          <button :disabled="locked" @click="remove">{{ l.remove }}</button>
        </div>
        <TakeTimeline
          v-if="s.saved"
          :take="s.saved"
          :muted="s.emergency"
          :track="track"
          :dir="s.dir"
          :disabled="locked"
          :visible="visible"
          :run="act"
          :transfer="(file) => fileAction(true, file)"
        />
      </section>
      <footer class="lv-footer">
        <p>
          <strong>{{ l.navigation.footer }}</strong>
          <span>{{ l.navigation.restore }}</span>
        </p>
      </footer>
    </div>
  </main>
</template>
