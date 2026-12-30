import { computed, onBeforeUnmount, ref, watch } from "vue";
import { createAuditionPlayer, type AudioContextLike } from "../../../core/audio/audition-player";
import type { StudioRoundView } from "../../../app/agent-vnext/studio-views";
import { studioAgent as s } from "../../i18n/catalog/studioAgent";

export interface AuditionProps {
  round: StudioRoundView;
  getAudio: (id: string) => readonly Float32Array[] | null;
  mainPlaying: boolean;
  pauseMain: () => boolean;
  isActive: boolean;
}

/** 一轮共用一只采样时钟，等待浏览器解锁期间也允许撤销播放。 */
export function useAudition(props: AuditionProps, claim: () => void, listen: (id: string, seconds: number) => void) {
  let player: ReturnType<typeof createAuditionPlayer> | null = null;
  let context: AudioContext | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastTime = 0;
  let starting = false;
  const loaded = new Set<string>();
  const heard = ref(new Set<string>());
  const current = ref("original");
  const playing = ref(false);
  const blocked = ref(false);
  const pending = ref(false);
  const loop = ref(false);
  const actual = ref(props.round.equalLoudnessReason === "LOUDNESS_MODE");
  const note = ref("");
  const late = ref<string | null>(null);
  const position = ref(0);
  const duration = computed(() => props.round.clipEnd - props.round.clipStart);
  function gain(id: string) {
    const round = props.round;
    if (actual.value) return round.actualGainDb;
    return round.candidates.find((c) => c.id === id)?.summary.monitorGainDb ?? round.originalGainDb;
  }
  function sync() {
    if (!player) return;
    const ids = ["original", ...props.round.candidates.filter((c) => c.status === "ready").map((c) => c.id)];
    for (const id of ids) {
      if (loaded.has(id)) {
        player.setMonitorGain(id, gain(id));
        continue;
      }
      const samples = props.getAudio(id);
      if (!samples?.[0]?.length) continue;
      player.loadTrack({ id, samples, sampleRate: props.round.sampleRate, monitorGainDb: gain(id) });
      loaded.add(id);
    }
  }
  function tick() {
    if (!player || !context || !playing.value) return;
    const now = context.currentTime;
    const elapsed = now - lastTime;
    lastTime = now;
    const previous = position.value;
    position.value = player.positionSamples();
    const seconds = loop.value ? elapsed : Math.min(elapsed, (position.value - previous) / props.round.sampleRate);
    if (player.playing && context.state === "running" && seconds > 0) {
      heard.value.add(current.value);
      if (props.isActive && !actual.value && props.round.equalLoudnessGroup) listen(current.value, seconds);
    }
    if (!loop.value && position.value >= duration.value) {
      player.stop();
      playing.value = false;
      clearInterval(timer);
    }
  }
  function release() {
    player?.dispose();
    player = null;
    loaded.clear();
    if (context) void context.close?.().catch(() => undefined);
    context = null;
    starting = false;
  }
  function pauseAudition() {
    tick();
    clearInterval(timer);
    pending.value = false;
    playing.value = false;
    // 尚未恢复的上下文必须清空轨道，防止迟到的 resume 再次发声。
    if (starting) release();
    else player?.pause();
  }
  async function play(id: string, confirmPause = false) {
    if (props.mainPlaying && !confirmPause) {
      pending.value = true;
      current.value = id;
      return;
    }
    if (confirmPause && props.mainPlaying && !props.pauseMain()) {
      note.value = s.pauseFailed;
      return;
    }
    pending.value = false;
    blocked.value = false;
    note.value = "";
    claim();
    tick();
    if (starting) release();
    try {
      if (!player) {
        context = new AudioContext();
        player = createAuditionPlayer({
          context: context as unknown as AudioContextLike,
          crossfadeMs: 15,
          onChange: (snapshot) => {
            late.value = snapshot.lateArrivalNotice;
          },
        });
      }
      sync();
      if (!loaded.has(id)) {
        note.value = s.unavailable;
        return;
      }
      current.value = id;
      player.setActive(id);
      if (player.playing) return;
      const requested = player;
      starting = true;
      const result = await requested.play({
        loop: loop.value,
        startSample: position.value >= duration.value ? 0 : position.value,
      });
      if (player !== requested) return;
      starting = false;
      if (!result.ok) {
        blocked.value = Boolean(result.blocked);
        note.value = blocked.value ? s.blocked : s.unavailable;
        return;
      }
      playing.value = true;
      lastTime = context!.currentTime;
      position.value = player.positionSamples();
      timer = setInterval(tick, 100);
    } catch {
      pauseAudition();
      release();
      note.value = s.unsupported;
    }
  }
  function seek(event: Event) {
    tick();
    position.value = Number((event.target as HTMLInputElement).value);
    player?.seek(position.value);
  }
  function toggleLoop() {
    tick();
    loop.value = !loop.value;
    player?.setLoop(loop.value);
  }
  function toggleActual() {
    tick();
    actual.value = !actual.value;
    sync();
  }
  watch(
    () => props.mainPlaying,
    (value) => {
      if (value && (playing.value || starting)) {
        pauseAudition();
        note.value = s.interrupted;
      }
      if (!value) pending.value = false;
    },
    { flush: "sync" },
  );
  watch(() => props.round.candidates, sync);
  watch(
    () => props.isActive,
    () => {
      pauseAudition();
      release();
    },
  );
  onBeforeUnmount(() => {
    pauseAudition();
    release();
  });
  return {
    current,
    playing,
    blocked,
    pending,
    loop,
    actual,
    note,
    late,
    position,
    duration,
    heard,
    play,
    pauseAudition,
    seek,
    toggleLoop,
    toggleActual,
  };
}
