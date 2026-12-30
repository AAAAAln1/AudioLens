<script setup lang="ts">
import NativeAdvanced, { level } from "./NativeAdvanced.vue";
import NativeAssistant from "./NativeAssistant.vue";
import NativeRecording from "./NativeRecording.vue";
import NativeMedia from "./NativeMedia.vue";
import NativeApo from "./NativeApo.vue";
import { mediaText as m } from "../i18n/catalog/nativeMedia";
import NativePresets from "./NativePresets.vue";
import NativeTakePanel from "./NativeTakePanel.vue";
import { nativeTakeText as t } from "../i18n/catalog/nativeTake";
import SystemSources from "./SystemSources.vue";
import ComputerPlayback from "./ComputerPlayback.vue";
import SystemStatus from "./SystemStatus.vue";
import SystemEqualizer from "./SystemEqualizer.vue";
import { nativeConsoleText as ui } from "../i18n/catalog/nativeControls";
import { nativeText as n } from "../i18n/catalog/native";
import { computerText as computer } from "../i18n/catalog/computerPlayback";
import { liveText as l } from "../i18n/catalog/live";
import LiveStage from "./LiveStage.vue";
import PixelIcon from "../primitives/PixelIcon.vue";
import ParameterRack from "./ParameterRack.vue";
import "./live.css";
import { useNativeConsole } from "./useNativeConsole";

defineProps<{ handoff?: (file: File) => Promise<void> }>();
const emit = defineEmits<{ web: []; back: [] }>();
const consoleState = useNativeConsole(emit);
const { root, panel, gui, webPreview, native, desk, railW, agentW, beginDeskDrag, resetDesk, nudgeDesk } = consoleState;
const { agentHidden, agentSession, showAssistant, assistantPort, flushTuning } = consoleState;
const { presetSnapshot, beforeManual, baseline, uncertain, restored } = consoleState;
const { startTuning, setupPlayback, choose, leave, locked, offline, connected, lost } = consoleState;
const { status, challenge, confirmed, importing, message, disconnect } = consoleState;
const { sources, loading, loadSources, activeOutput, devices, managed, stopBlocked, verifyReturn } = consoleState;
const { savedTake, authorize, start, stopAudio, stopLabel, stopping, close, refresh } = consoleState;
const { emergency, emergencyLabel, muting, web, webPlaying, webTime, webDuration, webSourceName } = consoleState;
const { media, mediaPending, mediaError, recording, record, recordPending, recordError } = consoleState;
const { clearing, apoError, clearApoMute, audition, s, caps, gesture, quick, diagnostics, levels } = consoleState;
const { editable, edit, pending, appliedFrame, lastReceipt } = consoleState;
</script>
<template>
  <main ref="root" class="lv" :class="{ 'lv--desk': desk }" tabindex="-1" data-testid="native-console" @keydown.stop>
    <div
      class="lv-body"
      :class="{
        'lv-body--live': !!s,
        'lv-body--desk': desk,
        'lv-body--collapsed': desk && agentHidden,
        'lv-body--web-preview': webPreview,
      }"
      :style="{ '--rail-w': railW + 'px', '--agent-w': agentW + 'px' }"
    >
      <LiveStage
        :locked="locked"
        :level="levels?.[0][2] ?? 0"
        :title="gui ? n.quick.title : native ? n.native : n.choose"
        @back="leave"
      >
        <template #nav>
          <nav v-if="s" class="lv-topnav" :aria-label="ui.navigation">
            <a href="#stage-tuning" class="is-on"><b>01</b>{{ ui.stage }}</a>
            <a href="#stage-pro"><b>02</b>{{ ui.advanced }}</a>
            <a v-if="s.mode === 'loopback'" href="#stage-agent"><b>03</b>{{ ui.assistant }}</a>
            <a href="#stage-rec"><b>04</b>{{ ui.recording }}</a>
          </nav>
          <button v-if="desk && agentHidden" aria-controls="stage-agent" @click="showAssistant(true)">
            <PixelIcon name="headphones" />{{ ui.assistantTitle }}
          </button>
          <span v-if="!gui" class="lv-platform">Windows</span>
          <button v-if="!gui && native" :disabled="locked" @click="choose(false)">{{ n.switch }}</button>
          <button v-if="gui && !webPreview && status === 'authorized' && (!s || lost)" @click="disconnect">
            {{ n.disconnect }}
          </button>
          <button
            v-else-if="gui && !webPreview && s"
            data-testid="system-stop"
            :disabled="recording || !!mediaPending || stopping"
            @click="stopAudio()"
          >
            <PixelIcon name="pause" />{{ stopLabel }}
          </button>
          <strong v-if="s && s.recording !== 'off'" role="status">{{ n.record.states[s.recording] }}</strong>
          <button
            v-if="status === 'authorized' && (!webPreview || !!s)"
            class="lv-danger"
            data-testid="native-emergency"
            :disabled="muting || (!webPreview && !!s?.emergency)"
            :aria-pressed="!!s?.emergency"
            @click="
              panel?.stop();
              emergency();
            "
          >
            <PixelIcon name="mute" />{{ emergencyLabel }}
          </button>
        </template>
        <p v-if="!s">{{ gui ? ui.intro : native ? n.scope : n.choice }}</p>
        <template v-else>
          <p class="lv-hero__promise">{{ ui.promise }}</p>
          <div class="lv-launch lv-launch--ready">
            <a class="lv-key lv-key--play" href="#stage-tuning" @click="startTuning"
              ><PixelIcon name="play" />{{ ui.tryTuning }}</a
            >
          </div>
        </template>
        <div v-if="gui && offline" class="lv-launch">
          <button
            class="lv-key lv-key--play"
            data-testid="computer-setup"
            :disabled="locked || loading"
            @click="setupPlayback"
          >
            <PixelIcon name="headphones" />{{ ui.setup }}
          </button>
          <button class="lv-key" data-testid="mode-web" :disabled="locked" @click="$emit('web')">
            <PixelIcon name="play" />{{ ui.web }}
          </button>
        </div>
      </LiveStage>
      <template v-if="desk">
        <div
          class="lv-split lv-split--rail"
          role="separator"
          aria-orientation="vertical"
          :aria-label="ui.presetWidth"
          :aria-valuenow="railW"
          aria-valuemin="176"
          aria-valuemax="300"
          tabindex="0"
          :title="ui.presetResize"
          @pointerdown="beginDeskDrag('rail', $event)"
          @dblclick="resetDesk"
          @keydown="nudgeDesk('rail', $event)"
        >
          <i aria-hidden="true" />
        </div>
        <div
          v-if="!agentHidden"
          class="lv-split lv-split--agent"
          role="separator"
          aria-orientation="vertical"
          :aria-label="ui.assistantWidth"
          :aria-valuenow="agentW"
          aria-valuemin="292"
          aria-valuemax="520"
          tabindex="0"
          :title="ui.assistantResize"
          @pointerdown="beginDeskDrag('agent', $event)"
          @dblclick="resetDesk"
          @keydown="nudgeDesk('agent', $event)"
        >
          <i aria-hidden="true" />
        </div>
      </template>
      <section v-if="!native" class="lv-modes">
        <button data-testid="mode-web" @click="$emit('web')">
          <PixelIcon name="tab" />{{ n.web }}<small>{{ n.webHint }}</small>
        </button>
        <button data-testid="mode-native" @click="choose(true)">
          <PixelIcon name="headphones" />{{ n.native }}<small>{{ n.nativeHint }}</small>
        </button>
      </section>
      <template v-else>
        <template v-if="webPreview">
          <section class="lv-panel web-preview-bar" data-testid="web-preview-bar" :aria-label="l.webPreviewSource">
            <p class="lv-note" role="status" data-testid="native-showcase-note">{{ l.webPreviewNote }}</p>
            <div v-if="s" class="web-preview-bar__transport" data-testid="web-source">
              <strong><PixelIcon name="note" />{{ l.webPreviewSource }}</strong>
              <span>{{ webSourceName }}</span>
              <button
                class="lv-key"
                data-testid="web-source-toggle"
                :aria-label="webPlaying ? l.pause : l.play"
                @click="web?.toggle()"
              >
                <PixelIcon :name="webPlaying ? 'pause' : 'play'" />{{ webPlaying ? l.pause : l.play }}
              </button>
              <output data-testid="web-source-time">{{ webTime.toFixed(1) }} / {{ webDuration.toFixed(1) }} s</output>
            </div>
            <p v-else-if="!message" role="status">{{ l.webPreviewLoading }}</p>
            <template v-else>
              <p role="alert">{{ message }}</p>
              <button class="lv-key" data-testid="web-preview-retry" @click="authorize()">
                {{ l.webPreviewRetry }}
              </button>
            </template>
            <p v-if="s && message" role="alert">{{ message }}</p>
            <p v-if="s?.emergency" role="status">{{ l.webPreviewMuted }}</p>
          </section>
          <SystemStatus
            v-if="s"
            :snapshot="s"
            :sources="sources"
            :levels="levels"
            :busy="!editable || muting"
            @audition="stopAudio"
          />
          <p v-if="s && !s.playback && !s.outputSuppressed" class="lv-sr" data-testid="native-active-output">
            {{ n.activeOutput }} · {{ activeOutput }}
          </p>
        </template>
        <template v-else-if="gui">
          <p v-if="verifyReturn" class="lv-note" role="alert" data-testid="computer-recovery">
            {{ computer.recovery }} <a href="ms-settings:sound">{{ computer.settings }}</a>
          </p>
          <div class="native-inputs" :class="{ 'native-inputs--split': offline }">
            <div v-if="!s || s.mode === 'loopback'" v-show="offline || !!s" class="native-inputs__computer">
              <ComputerPlayback
                :devices="sources"
                :busy="loading || importing || recording || stopping || muting || (!offline && !s)"
                :active="!!s"
                :takeover="managed"
                :muted="!!s?.emergency"
                :refresh="loadSources"
                :auto-start="gui"
                @start="start"
                @stop="stopAudio()"
              />
            </div>
            <SystemSources
              v-if="status !== 'authorized'"
              :audition="audition"
              :devices="sources"
              :busy="status === 'waiting' || importing"
              :loading="loading"
              @refresh="loadSources"
              @start="start"
            />
          </div>
          <div v-if="status === 'waiting'" class="lv-line" role="status">
            <span>{{ n.quick.waiting }}</span
            ><button @click="close()">{{ n.cancel }}</button>
          </div>
          <p v-if="status === 'expired'" class="lv-note" role="alert">{{ n.quick.expired }}</p>
          <p v-if="status === 'authorized' && !s" role="status">{{ n.quick.starting }}</p>
          <p v-if="message" role="alert" class="lv-note">{{ message }}</p>
          <p v-if="stopBlocked" role="alert" class="lv-note">{{ n.quick.restoreFirst }}</p>
          <p v-if="lost" role="alert" class="lv-note">{{ n.quick.failed }}</p>
          <p v-else-if="s?.emergency" class="lv-note" role="status">{{ n.quick.muted }}</p>
          <p v-if="recording" role="status">{{ n.quick.stopRecord }}</p>
          <SystemStatus
            v-if="s?.inputId"
            :snapshot="s"
            :sources="sources"
            :levels="levels"
            :busy="!editable || muting || recording"
            @audition="stopAudio"
          />
          <p v-if="s && !s.playback && !s.outputSuppressed" class="lv-sr" data-testid="native-active-output">
            {{ n.activeOutput }} · {{ activeOutput }}
          </p>
          <p v-else-if="s?.playback">{{ n.quick.file }}</p>
          <details
            v-if="offline"
            class="lv-panel"
            :open="!!savedTake"
            @toggle="!($event.target as HTMLDetailsElement).open && panel?.stop()"
          >
            <summary>{{ n.quick.take }}</summary>
            <p v-if="savedTake">{{ t.last }} {{ savedTake }}</p>
            <label
              ><input v-model="confirmed" type="checkbox" :disabled="importing" data-testid="native-take-confirm" />{{
                t.confirm
              }}</label
            >
            <NativeTakePanel ref="panel" :confirmed="confirmed" :back="handoff" @importing="importing = $event" />
          </details>
        </template>
        <section v-else class="lv-panel">
          <div class="lv-line">
            <h2 role="status">{{ n.status[status] }}</h2>
            <template v-if="status === 'authorized'">
              <span>{{ connected ? n.connected : n.reconnecting }}</span>
              <button @click="refresh(true)">{{ n.refresh }}</button
              ><button :disabled="recording || !!mediaPending" @click="disconnect">{{ n.disconnect }}</button>
            </template>
            <template v-else-if="status === 'waiting'">
              <output class="native__code" data-testid="native-challenge">{{ challenge }}</output>
              <span>{{ n.approve }}</span
              ><button @click="close()">{{ n.cancel }}</button>
            </template>
            <button v-else class="lv-primary" data-testid="native-authorize" :disabled="importing" @click="authorize()">
              {{ n.authorize }}
            </button>
          </div>
          <p>{{ t.warning }}</p>
          <p v-if="!offline">{{ s?.playback ? m.scope : t.disconnect }}</p>
          <label v-else
            ><input v-model="confirmed" type="checkbox" :disabled="importing" data-testid="native-take-confirm" />{{
              t.confirm
            }}</label
          >
          <p v-if="message" class="lv-note" role="alert">{{ message }}</p>
          <p v-if="pending" role="status" class="lv-note">{{ n.pending }}</p>
          <details v-if="s" :key="String(!!s.playback)" :open="!s.playback">
            <summary>{{ m.graph }} · {{ n.states[s.state] }} · {{ s.rate }} Hz</summary>
            <h3>
              {{ s.channelId }} · {{ n.states[s.state] }} · {{ n.version }} {{ s.epoch }} / {{ s.revision }} ·
              {{ n.sequence }} {{ s.sequence }}
            </h3>
            <p>
              {{ s.rate }} Hz · {{ n.period }} {{ s.periodFrames }} {{ n.frames }} · {{ n.buffer }}
              {{ s.bufferFrames }} {{ n.frames }} · {{ n.callbacks }} {{ s.callbacks }}
            </p>
            <div class="lv-line">
              <output>{{ n.frame }} {{ s.frame }}</output
              ><output v-if="appliedFrame">{{ n.applied }} {{ appliedFrame }}</output>
            </div>
          </details>
        </section>
        <NativeTakePanel
          v-if="offline && !gui"
          ref="panel"
          :confirmed="confirmed"
          :back="handoff"
          @importing="importing = $event"
        />
        <template v-if="s">
          <NativeApo
            v-if="s.mode === 'apo'"
            :snapshot="s"
            :receipt="lastReceipt"
            :pending="!!pending"
            :disabled="!editable"
            :muting="muting"
            :clearing="clearing"
            :error="apoError"
            :output="activeOutput"
            @edit="edit"
            @clear="clearApoMute(true)"
          />
          <section v-if="s.mode !== 'apo'" id="stage-tuning" class="lv-stage">
            <header class="lv-stage__head">
              <span class="lv-stage__no" aria-hidden="true">01</span>
              <div class="lv-stage__title">
                <h2>
                  {{ ui.stage }} <small>{{ ui.drag }}</small>
                </h2>
              </div>
              <span class="lv-stage__stamp" :class="{ 'is-live': s.state === 'running' && !s.emergency }">
                {{ s.emergency ? n.muted : s.state === "running" ? n.states.running : n.states[s.state] }}
              </span>
            </header>
            <div class="lv-arena">
              <div class="lv-arena__main">
                <NativeMedia
                  v-if="s.playback"
                  :snapshot="s"
                  :output="activeOutput"
                  :busy="muting || !!recordPending || stopping"
                  :pending="mediaPending"
                  :error="mediaError"
                  @media="media"
                >
                  <div class="lv-line">
                    <span v-if="!levels">{{ l.idle }}</span>
                    <span v-for="(v, i) of levels" :key="i">
                      {{ n.signal[i] }} · RMS {{ level(v, 0) }} dBFS · {{ l.peak }} {{ level(v, 2) }} dBFS
                    </span>
                  </div>
                  <p v-if="s.params.bypass !== undefined">{{ s.params.bypass ? m.original : m.enhanced }}</p>
                  <ParameterRack
                    v-if="!gui && quick.length"
                    :key="`${s.epoch}-${s.revision}-${!!pending}`"
                    :ids="quick"
                    :values="s.params"
                    :rate="s.rate"
                    :disabled="!editable"
                    @edit="edit"
                  />
                </NativeMedia>
                <SystemEqualizer
                  v-if="gui"
                  :snapshot="s"
                  :caps="caps"
                  :disabled="!editable || muting"
                  :gesture="gesture"
                  :tone="audition?.tone"
                  @dismiss="audition = undefined"
                  @edit="edit"
                />
                <NativeAdvanced
                  v-if="gui"
                  id="stage-pro"
                  :snapshot="s"
                  :gui="gui"
                  :connected="connected"
                  :refresh="refresh"
                  :applied-frame="appliedFrame"
                  :active-output="activeOutput"
                  :levels="levels"
                  :devices="devices"
                  :sources="sources"
                  :caps="caps"
                  :diagnostics="diagnostics"
                  :editable="editable"
                  :edit="edit"
                  :gesture="gesture"
                  :quick="quick"
                />
              </div>
              <aside class="lv-arena__side">
                <NativePresets
                  :key="restored"
                  :snapshot="presetSnapshot ?? s"
                  :before-manual="baseline ? beforeManual : undefined"
                  :caps="caps"
                  :disabled="!editable || uncertain"
                  @edit="edit"
                />
                <NativeRecording
                  v-if="
                    gui && (s.canRecord || s.recording !== 'off' || s.recordingInfo || recordPending || recordError)
                  "
                  id="stage-rec"
                  :snapshot="s"
                  :quick="gui"
                  :media-busy="!!mediaPending || stopping"
                  :pending="recordPending"
                  :error="recordError"
                  @record="record"
                />
              </aside>
            </div>
          </section>
          <div class="lv-quests">
            <NativeRecording
              v-if="!gui || s.mode === 'apo'"
              id="stage-rec"
              :snapshot="s"
              :quick="gui"
              :media-busy="!!mediaPending || stopping"
              :pending="recordPending"
              :error="recordError"
              @record="record"
            />
            <NativeAssistant
              v-if="s.mode === 'loopback'"
              v-show="!desk || !agentHidden"
              id="stage-agent"
              :key="agentSession"
              :panel="desk"
              :port="assistantPort"
              :flush-tuning="flushTuning"
              :output="s.outputSuppressed ? ui.suppressed : activeOutput"
              :levels="levels"
              @reset="agentSession++"
              @collapse="showAssistant(false)"
            />
          </div>
          <NativeAdvanced
            v-if="!gui || s.mode === 'apo'"
            id="stage-pro"
            :snapshot="s"
            :gui="gui"
            :connected="connected"
            :refresh="refresh"
            :applied-frame="appliedFrame"
            :active-output="activeOutput"
            :levels="levels"
            :devices="devices"
            :sources="sources"
            :caps="caps"
            :diagnostics="diagnostics"
            :editable="editable"
            :edit="edit"
            :gesture="gesture"
            :quick="quick"
          />
        </template>
      </template>
      <footer v-if="gui" class="lv-footer">
        <p>
          <strong>{{ ui.footer }}</strong>
          <span>{{ ui.original }}</span>
        </p>
        <a class="lv-key lv-key--play lv-footer__go" href="#stage-tuning" @click="startTuning"
          ><PixelIcon name="play" />{{ ui.tryTuning }}</a
        >
      </footer>
    </div>
  </main>
</template>
<style scoped src="./native-console.css"></style>
