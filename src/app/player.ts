/**
 * 双路 A/B 播放器。
 *
 * 使用单个 AudioContext；切换只改变增益，不重启 source；
 * 切换渐变固定 128 个采样点。
 */
import { AudioLensError } from "../core/errors";
import type {
  AudioBufferLike,
  AudioBufferSourceLike,
  AudioContextFactory,
  AudioContextLike,
  GainNodeLike,
  TrackId,
} from "./player-types";

export type {
  AudioBufferLike,
  AudioBufferSourceLike,
  AudioContextFactory,
  AudioContextLike,
  AudioNodeLike,
  AudioParamLike,
  GainNodeLike,
  TrackId,
} from "./player-types";

/** 切换渐变采样点数。 */
export const RAMP_SAMPLES = 128;

/** 启动调度保护采样点数。 */
const START_GUARD_SAMPLES = 128;

/**
 * 默认 AudioContext 工厂。
 *
 * @returns 浏览器 AudioContext
 * @throws AudioLensError 环境不支持
 */
function defaultContextFactory(): AudioContextLike {
  if (typeof AudioContext === "undefined") {
    throw new AudioLensError("PLAYER_ERROR", "当前环境不支持 AudioContext");
  }
  return new AudioContext() as unknown as AudioContextLike;
}

/**
 * 双路播放器。
 */
export class ABPlayer {
  private readonly factory: AudioContextFactory;
  private context: AudioContextLike | null = null;
  private buffers: { A: AudioBufferLike | null; B: AudioBufferLike | null } = { A: null, B: null };
  private sources: { A: AudioBufferSourceLike | null; B: AudioBufferSourceLike | null } = { A: null, B: null };
  private gains: { A: GainNodeLike | null; B: GainNodeLike | null } = { A: null, B: null };
  private active: TrackId = "A";
  private playing = false;
  private position = 0;
  private duration = 0;
  private sampleRate = 48000;
  private matchGainDb = 0;
  private startedAt = 0;
  private startOffset = 0;
  private generation = 0;
  private volume = 1;
  private muted = false;
  private rate = 1;

  /**
   * @param factory AudioContext 工厂（测试可注入）
   */
  constructor(factory: AudioContextFactory = defaultContextFactory) {
    this.factory = factory;
  }

  /** 当前试听轨。 */
  get activeTrack(): TrackId {
    return this.active;
  }

  /** 是否正在播放。 */
  get isPlaying(): boolean {
    return this.playing;
  }

  /** 当前监听音量。 */
  get currentVolume(): number {
    return this.volume;
  }

  /** 是否静音。 */
  get isMuted(): boolean {
    return this.muted;
  }

  /** 当前播放速率。 */
  get playbackRate(): number {
    return this.rate;
  }

  /** 当前播放位置（采样点）。 */
  get positionSamples(): number {
    return this.playing ? this.computePosition() : this.position;
  }

  /** 总长度（采样点）。 */
  get durationSamples(): number {
    return this.duration;
  }

  /**
   * 确保上下文存在。
   *
   * @returns AudioContext
   */
  private ensureContext(): AudioContextLike {
    if (!this.context) {
      this.context = this.factory();
    }
    return this.context;
  }

  /**
   * 计算当前播放位置。
   *
   * @returns 采样点
   */
  private computePosition(): number {
    const context = this.context;
    if (!context) {
      return this.position;
    }
    const elapsed = Math.max(0, context.currentTime - this.startedAt);
    return Math.min(this.duration, this.startOffset + Math.round(elapsed * this.sampleRate * this.rate));
  }

  /**
   * 加载两路缓冲。
   *
   * @param before 原声
   * @param after 处理后
   * @param sampleRate 采样率
   * @param matchGainDb 等响度增益 dB
   * @returns 完成 Promise
   * @throws AudioLensError 加载失败
   */
  async load(
    before: readonly Float32Array[],
    after: readonly Float32Array[],
    sampleRate = 48000,
    matchGainDb = 0,
  ): Promise<void> {
    try {
      if (before.length < 1 || after.length < 1) {
        throw new AudioLensError("PLAYER_ERROR", "加载需要两路声道数据");
      }
      this.stopSources();
      this.playing = false;
      const context = this.ensureContext();
      this.sampleRate = sampleRate;
      this.matchGainDb = matchGainDb;
      this.buffers = {
        A: this.createBuffer(context, before, sampleRate),
        B: this.createBuffer(context, after, sampleRate),
      };
      this.duration = Math.max(this.buffers.A?.length ?? 0, this.buffers.B?.length ?? 0);
      this.position = 0;
      this.active = "A";
    } catch (error) {
      if (error instanceof AudioLensError) {
        throw error;
      }
      throw new AudioLensError("PLAYER_ERROR", error instanceof Error ? error.message : "加载失败");
    }
  }

  /**
   * 创建 AudioBuffer。
   *
   * @param context 上下文
   * @param channels 声道
   * @param sampleRate 采样率
   * @returns 缓冲
   */
  private createBuffer(
    context: AudioContextLike,
    channels: readonly Float32Array[],
    sampleRate: number,
  ): AudioBufferLike {
    const channelCount = Math.min(2, Math.max(1, channels.length));
    const length = channels[0]?.length ?? 0;
    const buffer = context.createBuffer(channelCount, length, sampleRate);
    for (let c = 0; c < channelCount; c += 1) {
      const target = buffer.getChannelData(c);
      const source = channels[c];
      if (source) {
        target.set(source.subarray(0, Math.min(target.length, source.length)));
      }
    }
    return buffer;
  }

  /**
   * 停止并释放 source。
   */
  private stopSources(): void {
    this.generation += 1;
    for (const track of ["A", "B"] as const) {
      const source = this.sources[track];
      if (source) {
        source.onended = null;
        try {
          source.stop();
        } catch {
          // 已停止的 source 再次 stop 会抛错；此处视为已停止。
        }
        try {
          source.disconnect();
        } catch {
          // 断开失败不影响状态清理。
        }
        this.sources[track] = null;
      }
    }
  }

  /**
   * 确保增益节点存在并连接到输出。
   *
   * @param context 上下文
   */
  private ensureGains(context: AudioContextLike): void {
    for (const track of ["A", "B"] as const) {
      if (!this.gains[track]) {
        const gain = context.createGain();
        gain.connect(context.destination);
        this.gains[track] = gain;
      }
    }
  }

  /**
   * 目标增益。
   *
   * @param track 轨道
   * @returns 线性增益
   */
  private targetGain(track: TrackId): number {
    if (track !== this.active) {
      return 0;
    }
    const monitor = this.muted ? 0 : this.volume;
    if (track === "B") {
      return Math.pow(10, this.matchGainDb / 20) * monitor;
    }
    return monitor;
  }

  /**
   * 设置监听音量（不影响导出）。
   *
   * @param volume 线性音量 0–1
   */
  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    this.applyGains();
  }

  /**
   * 设置静音（仅监听）。
   *
   * @param muted 是否静音
   */
  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyGains();
  }

  /**
   * 设置播放速率（仅监听）。
   *
   * @param rate 速率 0.25–2
   */
  setPlaybackRate(rate: number): void {
    if (this.playing && this.context) {
      this.startOffset = this.computePosition();
      this.startedAt = this.context.currentTime;
    }
    this.rate = Math.max(0.25, Math.min(2, Number.isFinite(rate) ? rate : 1));
    for (const track of ["A", "B"] as const) {
      const source = this.sources[track];
      if (source?.playbackRate) {
        source.playbackRate.value = this.rate;
      }
    }
  }

  /**
   * 应用当前音量与 A/B 状态到增益节点。
   */
  private applyGains(): void {
    const context = this.context;
    if (!context || !this.playing) {
      return;
    }
    const now = context.currentTime;
    for (const track of ["A", "B"] as const) {
      const gain = this.gains[track];
      if (!gain) {
        continue;
      }
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(gain.gain.value, now);
      gain.gain.linearRampToValueAtTime(this.targetGain(track), now + RAMP_SAMPLES / context.sampleRate);
    }
  }

  /**
   * 停止并回到起点。
   */
  stop(): void {
    this.pause();
    this.position = 0;
  }

  /**
   * 播放。
   *
   * @returns 完成 Promise
   * @throws AudioLensError 播放失败
   */
  async play(): Promise<void> {
    try {
      if (this.playing) {
        return;
      }
      const context = this.ensureContext();
      if (context.resume) {
        try {
          await context.resume();
        } catch {
          // 恢复失败时仍尝试调度播放；部分浏览器会在用户手势后自动恢复。
        }
      }
      this.ensureGains(context);
      const bufferA = this.buffers.A;
      const bufferB = this.buffers.B;
      if (!bufferA || !bufferB) {
        throw new AudioLensError("PLAYER_ERROR", "尚未加载音频");
      }
      const offsetSamples = Math.min(this.position, this.duration);
      const when = context.currentTime + START_GUARD_SAMPLES / context.sampleRate;
      const offsetSeconds = offsetSamples / this.sampleRate;
      const generation = this.generation;
      const created: Partial<Record<TrackId, AudioBufferSourceLike>> = {};
      for (const track of ["A", "B"] as const) {
        const gain = this.gains[track];
        if (!gain) {
          continue;
        }
        gain.gain.cancelScheduledValues(context.currentTime);
        gain.gain.setValueAtTime(this.targetGain(track), context.currentTime);
        const source = context.createBufferSource();
        source.buffer = track === "A" ? bufferA : bufferB;
        if (source.playbackRate) {
          source.playbackRate.value = this.rate;
        }
        source.connect(gain);
        source.start(when, offsetSeconds);
        this.sources[track] = source;
        created[track] = source;
      }
      const endedSource = created.A;
      if (endedSource) {
        endedSource.onended = () => this.handleEnded(generation);
      }
      this.startedAt = when;
      this.startOffset = offsetSamples;
      this.playing = true;
    } catch (error) {
      if (error instanceof AudioLensError) {
        throw error;
      }
      throw new AudioLensError("PLAYER_ERROR", error instanceof Error ? error.message : "播放失败");
    }
  }

  /**
   * 自然结束处理。
   *
   * @param generation 代际
   */
  private handleEnded(generation: number): void {
    if (generation !== this.generation || !this.playing) {
      return;
    }
    this.position = this.duration;
    this.playing = false;
    this.stopSources();
  }

  /**
   * 暂停并记录位置。
   */
  pause(): void {
    if (!this.playing) {
      return;
    }
    this.position = this.computePosition();
    this.playing = false;
    this.stopSources();
  }

  /**
   * 定位。
   *
   * @param sampleIndex 采样点
   */
  seek(sampleIndex: number): void {
    const target = Math.max(0, Math.min(this.duration, Math.round(sampleIndex)));
    const wasPlaying = this.playing;
    if (wasPlaying) {
      this.pause();
    }
    this.position = target;
    if (wasPlaying) {
      void this.play();
    }
  }

  /**
   * 切换 A/B：只改变增益，不重启 source。
   *
   * @param track 目标轨道
   */
  switchTo(track: TrackId): void {
    if (track === this.active) {
      return;
    }
    this.active = track;
    const context = this.context;
    if (!context || !this.playing) {
      return;
    }
    const now = context.currentTime;
    const rampEnd = now + RAMP_SAMPLES / context.sampleRate;
    for (const current of ["A", "B"] as const) {
      const gain = this.gains[current];
      if (!gain) {
        continue;
      }
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(gain.gain.value, now);
      gain.gain.linearRampToValueAtTime(this.targetGain(current), rampEnd);
    }
  }

  /**
   * 释放资源。
   *
   * @returns 完成 Promise
   * @throws AudioLensError 释放失败
   */
  async dispose(): Promise<void> {
    try {
      this.playing = false;
      this.stopSources();
      for (const track of ["A", "B"] as const) {
        const gain = this.gains[track];
        if (gain) {
          try {
            gain.disconnect();
          } catch {
            // 断开失败不阻断释放。
          }
          this.gains[track] = null;
        }
      }
      if (this.context?.close) {
        await this.context.close();
      }
      this.context = null;
      this.buffers = { A: null, B: null };
    } catch (error) {
      throw new AudioLensError("PLAYER_ERROR", error instanceof Error ? error.message : "释放失败");
    }
  }
}
