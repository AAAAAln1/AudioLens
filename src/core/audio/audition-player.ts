/**
 * 局域试听播放器：同一 AudioContext 时钟、同一源坐标与独立 GainNode。
 *
 * - 默认 15 ms 互补线性交叉淡化；极短窗按窗长缩短；切换先取消旧自动化。
 * - 同一时刻只有一个可听版本；淡入淡出线性幅度之和不大于 1。
 * - 暂停/恢复按样本坐标记录位置，不漂移；循环范围与原声/版本一致。
 * - 监听增益只作用在监听节点，不回写参数或输出。
 */
import { dbToLinear } from "../agent/vnext/loudness";

/** Gain 参数最小接口（便于测试注入）。 */
export interface GainParamLike {
  value: number;
  setValueAtTime(value: number, time: number): void;
  linearRampToValueAtTime(value: number, time: number): void;
  cancelScheduledValues(time: number): void;
}

/** Gain 节点最小接口。 */
export interface GainNodeLike {
  readonly gain: GainParamLike;
  connect(destination: unknown): void;
  disconnect?(): void;
}

/** 缓冲最小接口。 */
export interface AudioBufferLike {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly duration: number;
  copyToChannel(source: Float32Array, channelNumber: number): void;
}

/** 声源最小接口。 */
export interface BufferSourceLike {
  buffer: AudioBufferLike | null;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  connect(destination: GainNodeLike): void;
  start(when?: number, offset?: number): void;
  stop(when?: number): void;
  disconnect?(): void;
}

/** AudioContext 最小接口。 */
export interface AudioContextLike {
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly destination: unknown;
  createGain(): GainNodeLike;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBufferLike;
  createBufferSource(): BufferSourceLike;
  resume?(): Promise<void>;
  close?(): Promise<void>;
}

/** 播放状态快照。 */
export interface AuditionSnapshot {
  readonly activeId: string | null;
  readonly playing: boolean;
  readonly loop: boolean;
  readonly positionSamples: number;
  readonly readyIds: readonly string[];
  readonly lateArrivalNotice: string | null;
}

interface Track {
  readonly buffer: AudioBufferLike;
  monitorGainDb: number;
  node: GainNodeLike | null;
  source: BufferSourceLike | null;
}

/** 原声 ID。 */
export const ORIGINAL_TRACK_ID = "original";

/** 默认交叉淡化（毫秒）。 */
export const CROSSFADE_MS = 15;

/** 子集音轨规格。 */
export interface TrackInput {
  readonly id: string;
  readonly samples: readonly Float32Array[];
  readonly sampleRate: number;
  /** 监听增益 dB（≤ 0）；默认 0。 */
  readonly monitorGainDb?: number;
}

/**
 * 创建局域试听播放器。
 */
export function createAuditionPlayer(options: {
  readonly context: AudioContextLike;
  readonly crossfadeMs?: number;
  readonly onChange?: (snapshot: AuditionSnapshot) => void;
}) {
  const ctx = options.context;
  const crossfadeMs = options.crossfadeMs ?? CROSSFADE_MS;
  const tracks = new Map<string, Track>();
  const order: string[] = [];
  let activeId: string | null = null;
  let playing = false;
  let loop = false;
  let pausedSeconds = 0;
  let startOffsetSeconds = 0;
  let startedAt = 0;
  let lateNotice: string | null = null;

  function emit(): void {
    options.onChange?.(snapshot());
  }

  function activeRate(): number {
    const track = activeId ? tracks.get(activeId) : tracks.values().next().value;
    return track?.buffer.sampleRate ?? ctx.sampleRate;
  }

  function durationSeconds(): number {
    const track = activeId ? tracks.get(activeId) : order[0] ? tracks.get(order[0]!) : undefined;
    return track?.buffer.duration ?? 0;
  }

  function rawPositionSeconds(): number {
    const duration = durationSeconds();
    if (!playing) return Math.max(0, Math.min(duration || pausedSeconds, pausedSeconds));
    const elapsed = Math.max(0, ctx.currentTime - startedAt);
    let value = startOffsetSeconds + elapsed;
    if (duration > 0) {
      if (loop) value %= duration;
      else value = Math.min(duration, value);
    }
    return Math.max(0, value);
  }

  function fadeSeconds(): number {
    const duration = durationSeconds();
    const wanted = Math.max(0, crossfadeMs) / 1000;
    if (duration <= 0) return 0;
    return Math.min(wanted, duration / 4);
  }

  function ensureNode(track: Track): GainNodeLike {
    if (track.node) return track.node;
    const node = ctx.createGain();
    node.gain.value = 0;
    node.connect(ctx.destination);
    track.node = node;
    return node;
  }

  function startSource(id: string, track: Track, offsetSeconds: number, initialGain: number): void {
    const node = ensureNode(track);
    const source = ctx.createBufferSource();
    source.buffer = track.buffer;
    source.loop = loop;
    source.loopStart = 0;
    source.loopEnd = track.buffer.duration;
    source.connect(node);
    node.gain.cancelScheduledValues(ctx.currentTime);
    node.gain.setValueAtTime(initialGain, ctx.currentTime);
    source.start(ctx.currentTime, Math.max(0, offsetSeconds));
    track.source = source;
    void id;
  }

  function stopSources(): void {
    for (const track of tracks.values()) {
      if (!track.source) continue;
      try {
        track.source.stop();
      } catch {
        // 已停止的源再次 stop 在部分实现中抛错，忽略即可。
      }
      track.source.disconnect?.();
      track.source = null;
    }
  }

  function applyCrossfade(): void {
    const now = ctx.currentTime;
    const fade = fadeSeconds();
    for (const [id, track] of tracks.entries()) {
      const node = ensureNode(track);
      const target = id === activeId ? dbToLinear(track.monitorGainDb) : 0;
      node.gain.cancelScheduledValues(now);
      const current = Number.isFinite(node.gain.value) ? node.gain.value : 0;
      node.gain.setValueAtTime(current, now);
      if (fade <= 0) node.gain.setValueAtTime(target, now);
      else node.gain.linearRampToValueAtTime(target, now + fade);
    }
  }

  function snapshot(): AuditionSnapshot {
    return {
      activeId,
      playing,
      loop,
      positionSamples: Math.round(rawPositionSeconds() * activeRate()),
      readyIds: order.filter((id) => tracks.has(id)),
      lateArrivalNotice: lateNotice,
    };
  }

  /**
   * 载入/替换版本缓冲。若正在播放，晚到版本从当前位置静音接入，等待用户切换。
   *
   * @param input 音轨
   */
  function loadTrack(input: TrackInput): void {
    const channels = input.samples.length;
    const length = input.samples[0]?.length ?? 0;
    const buffer = ctx.createBuffer(channels, Math.max(1, length), input.sampleRate);
    for (let channel = 0; channel < channels; channel += 1) {
      buffer.copyToChannel(input.samples[channel] ?? new Float32Array(length), channel);
    }
    const existing = tracks.get(input.id);
    if (existing) {
      // 替换同 ID 缓冲：停止旧源，保持时钟位置。
      if (existing.source) {
        try {
          existing.source.stop();
        } catch {
          // ignore
        }
        existing.source.disconnect?.();
        existing.source = null;
      }
      tracks.set(input.id, {
        buffer,
        monitorGainDb: input.monitorGainDb ?? existing.monitorGainDb,
        node: existing.node,
        source: null,
      });
    } else {
      tracks.set(input.id, {
        buffer,
        monitorGainDb: input.monitorGainDb ?? 0,
        node: null,
        source: null,
      });
      order.push(input.id);
    }
    if (!activeId) activeId = input.id;
    if (playing) {
      const track = tracks.get(input.id)!;
      const position = rawPositionSeconds();
      const isActive = input.id === activeId;
      startSource(input.id, track, position, isActive ? dbToLinear(track.monitorGainDb) : 0);
      if (input.id !== ORIGINAL_TRACK_ID && !isActive) {
        lateNotice = "新版本已就绪，点选后统一重听。";
      }
      applyCrossfade();
    }
    emit();
  }

  /**
   * 更新某版本监听增益（dB）。
   *
   * @param id 版本 ID
   * @param gainDb 增益
   */
  function setMonitorGain(id: string, gainDb: number): void {
    const track = tracks.get(id);
    if (!track) return;
    track.monitorGainDb = Number.isFinite(gainDb) ? Math.min(0, gainDb) : 0;
    if (playing && id === activeId) applyCrossfade();
    emit();
  }

  /**
   * 切换当前监听版本（同一位置交叉淡化）。
   *
   * @param id 版本 ID
   * @returns 是否切换成功
   */
  function setActive(id: string): boolean {
    if (!tracks.has(id) || activeId === id) return false;
    activeId = id;
    if (playing) applyCrossfade();
    emit();
    return true;
  }

  /**
   * 开始/继续播放。
   *
   * @param options 起点与循环
   * @returns 是否成功（浏览器阻止自动播放时返回 blocked=true）
   */
  async function play(options: { readonly startSample?: number; readonly loop?: boolean } = {}): Promise<{
    readonly ok: boolean;
    readonly blocked?: boolean;
  }> {
    if (loop !== undefined && options.loop !== undefined) loop = options.loop;
    else if (options.loop !== undefined) loop = options.loop;
    if (playing) return { ok: true };
    if (!tracks.size) return { ok: false };
    if (ctx.resume) {
      try {
        await ctx.resume();
      } catch {
        return { ok: false, blocked: true };
      }
    }
    const rate = activeRate();
    const start = options.startSample !== undefined ? options.startSample / rate : pausedSeconds;
    const duration = durationSeconds();
    const offset =
      duration > 0 ? (loop ? ((start % duration) + duration) % duration : Math.max(0, Math.min(duration, start))) : 0;
    if (!activeId) activeId = order[0] ?? null;
    const now = ctx.currentTime;
    for (const [id, track] of tracks.entries()) {
      const isActive = id === activeId;
      startSource(id, track, offset, isActive ? dbToLinear(track.monitorGainDb) : 0);
    }
    startedAt = now;
    startOffsetSeconds = offset;
    playing = true;
    lateNotice = null;
    emit();
    return { ok: true };
  }

  /** 暂停并记录精确样本位置。 */
  function pause(): void {
    if (!playing) return;
    pausedSeconds = rawPositionSeconds();
    playing = false;
    stopSources();
    emit();
  }

  /**
   * 定位（播放中同步重启声源，位置连续）。
   *
   * @param sample 样本坐标
   */
  function seek(sample: number): void {
    const rate = activeRate();
    const duration = durationSeconds();
    let seconds = Math.max(0, sample) / rate;
    if (duration > 0) seconds = loop ? ((seconds % duration) + duration) % duration : Math.min(duration, seconds);
    if (!playing) {
      pausedSeconds = seconds;
      emit();
      return;
    }
    stopSources();
    for (const [id, track] of tracks.entries()) {
      startSource(id, track, seconds, id === activeId ? dbToLinear(track.monitorGainDb) : 0);
    }
    startedAt = ctx.currentTime;
    startOffsetSeconds = seconds;
    emit();
  }

  /**
   * 设置循环。
   *
   * @param value 是否循环
   */
  function setLoop(value: boolean): void {
    loop = value;
    for (const track of tracks.values()) {
      if (track.source) {
        track.source.loop = value;
        track.source.loopStart = 0;
        track.source.loopEnd = track.buffer.duration;
      }
    }
    emit();
  }

  /** 停止并回到开头。 */
  function stop(): void {
    playing = false;
    pausedSeconds = 0;
    stopSources();
    emit();
  }

  /** 释放所有声源与节点（不关闭外部注入的上下文）。 */
  function dispose(): void {
    playing = false;
    stopSources();
    for (const track of tracks.values()) {
      track.node?.disconnect?.();
      track.node = null;
    }
    tracks.clear();
    order.length = 0;
    activeId = null;
    pausedSeconds = 0;
    lateNotice = null;
    emit();
  }

  /** 供播放器以外的进度 UI 读取位置。 */
  function positionSamples(): number {
    return Math.round(rawPositionSeconds() * activeRate());
  }

  /** 当前循环范围（样本）。 */
  function loopRangeSamples(): { start: number; end: number } | null {
    const duration = durationSeconds();
    if (duration <= 0) return null;
    return { start: 0, end: Math.round(duration * activeRate()) };
  }

  return {
    loadTrack,
    setMonitorGain,
    setActive,
    play,
    pause,
    seek,
    setLoop,
    stop,
    dispose,
    positionSamples,
    loopRangeSamples,
    snapshot,
    get activeId() {
      return activeId;
    },
    get playing() {
      return playing;
    },
    /** 仅测试/诊断读取。 */
    trackCount: () => tracks.size,
  };
}
