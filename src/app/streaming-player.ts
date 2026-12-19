/**
 * 大文件播放器：单个 AudioContext + 两个媒体元素 + 双 GainNode 实现 A/B。
 *
 * 不为 A/B 各建整段 AudioBuffer；切换只改增益，不重建媒体源；
 * 支持选区循环（由 TransportController 跳到 loopStart 实现）。
 */
import { AudioLensError } from "../core/errors";
import type { GainNodeLike, TrackId } from "./player-types";
import type { TransportPlayer } from "./transport";

/** 媒体元素最小接口。 */
export interface MediaElementLike {
  src: string;
  currentTime: number;
  playbackRate: number;
  paused: boolean;
  /** 播放。 */
  play(): Promise<void>;
  /** 暂停。 */
  pause(): void;
  /** 加载。 */
  load(): void;
  /** 断开媒体源（可选）。 */
  removeAttribute(name: string): void;
}

/** 媒体元素工厂（测试可注入）。 */
export type MediaElementFactory = () => MediaElementLike;

/**
 * 默认媒体元素工厂。
 *
 * @returns HTMLAudioElement
 * @throws AudioLensError 环境不支持
 */
function defaultMediaFactory(): MediaElementLike {
  if (typeof Audio === "undefined") {
    throw new AudioLensError("PLAYER_ERROR", "当前环境不支持音频元素播放");
  }
  const element = new Audio();
  element.preload = "auto";
  return element as unknown as MediaElementLike;
}

/** 媒体源节点最小接口。 */
interface MediaSourceLike {
  connect(target: GainNodeLike): void;
  disconnect(): void;
}

/** 支持媒体元素的 AudioContext。 */
interface MediaContextLike {
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly destination: GainNodeLike;
  createGain(): GainNodeLike;
  createMediaElementSource(element: unknown): MediaSourceLike;
  resume?(): Promise<void>;
  close?(): Promise<void>;
}

/** 媒体上下文工厂。 */
export type MediaContextFactory = () => MediaContextLike;

/**
 * 默认上下文工厂。
 *
 * @returns AudioContext
 * @throws AudioLensError 环境不支持
 */
function defaultContextFactory(): MediaContextLike {
  if (typeof AudioContext === "undefined") {
    throw new AudioLensError("PLAYER_ERROR", "当前环境不支持 AudioContext");
  }
  return new AudioContext() as unknown as MediaContextLike;
}

/** 切换渐变采样点数（与 ABPlayer 一致）。 */
const RAMP_SAMPLES = 128;

/** 流式双路播放器。 */
export class StreamingPlayer implements TransportPlayer {
  private context: MediaContextLike | null = null;
  private elements: { A: MediaElementLike | null; B: MediaElementLike | null } = { A: null, B: null };
  private sources: { A: MediaSourceLike | null; B: MediaSourceLike | null } = { A: null, B: null };
  private gains: { A: GainNodeLike | null; B: GainNodeLike | null } = { A: null, B: null };
  private urls: { A: string | null; B: string | null } = { A: null, B: null };
  private active: TrackId = "A";
  private playing = false;
  private position = 0;
  private duration = 0;
  private sampleRate = 48000;
  private matchGainDb = 0;
  private volume = 1;
  private muted = false;
  private rate = 1;

  /**
   * @param elementFactory 媒体元素工厂
   * @param contextFactory 上下文工厂
   */
  constructor(
    private readonly elementFactory: MediaElementFactory = defaultMediaFactory,
    private readonly contextFactory: MediaContextFactory = defaultContextFactory,
  ) {}

  /** 当前试听轨。 */
  get activeTrack(): TrackId {
    return this.active;
  }

  /** 是否播放中。 */
  get isPlaying(): boolean {
    return this.playing;
  }

  /** 当前音量。 */
  get currentVolume(): number {
    return this.volume;
  }

  /** 是否静音。 */
  get isMuted(): boolean {
    return this.muted;
  }

  /** 当前速率。 */
  get playbackRate(): number {
    return this.rate;
  }

  /** 当前位置（采样）。 */
  get positionSamples(): number {
    const element = this.elements[this.active];
    if (!this.playing || !element) {
      return this.position;
    }
    const seconds = Number.isFinite(element.currentTime) ? element.currentTime : 0;
    return Math.max(0, Math.min(this.duration, Math.round(seconds * this.sampleRate)));
  }

  /** 总长度（采样）。 */
  get durationSamples(): number {
    return this.duration;
  }

  /**
   * 加载媒体 URL。
   *
   * @param originalUrl 原声 URL
   * @param processedUrl 处理后 URL；null 时与原声相同
   * @param sampleRate 采样率
   * @param durationSamples 总采样
   * @param matchGainDb 等响度增益
   * @throws AudioLensError 加载失败
   */
  async loadFromUrls(
    originalUrl: string,
    processedUrl: string | null,
    sampleRate: number,
    durationSamples: number,
    matchGainDb = 0,
  ): Promise<void> {
    try {
      this.ensureContext();
      this.teardownElements();
      this.sampleRate = sampleRate;
      this.duration = Math.max(0, Math.round(durationSamples));
      this.matchGainDb = matchGainDb;
      this.urls = { A: originalUrl, B: processedUrl ?? originalUrl };
      const urlA = this.urls.A ?? originalUrl;
      const urlB = this.urls.B ?? originalUrl;
      this.elements.A = this.createElement(urlA, "A");
      this.elements.B = this.createElement(urlB, "B");
      this.position = 0;
      this.playing = false;
      this.active = "A";
      this.applyStaticGains();
    } catch (error) {
      if (error instanceof AudioLensError) {
        throw error;
      }
      throw new AudioLensError("PLAYER_ERROR", error instanceof Error ? error.message : "加载失败");
    }
  }

  /**
   * 数组加载（不在流式模式使用）。
   *
   * @returns 拒绝
   * @throws AudioLensError 不支持
   */
  async load(): Promise<void> {
    throw new AudioLensError("PLAYER_ERROR", "流式播放器不支持整段数组加载");
  }

  /**
   * 确保上下文与增益节点。
   *
   * @returns 上下文
   */
  private ensureContext(): MediaContextLike {
    if (!this.context) {
      this.context = this.contextFactory();
    }
    return this.context;
  }

  /**
   * 创建媒体元素并接入图。
   *
   * @param url 媒体 URL
   * @returns 元素
   */
  private createElement(url: string, track: TrackId): MediaElementLike {
    const element = this.elementFactory();
    element.src = url;
    element.playbackRate = this.rate;
    const context = this.ensureContext();
    const source = context.createMediaElementSource(element as unknown as object);
    const gain = context.createGain();
    source.connect(gain);
    gain.connect(context.destination);
    this.sources[track] = source;
    this.gains[track] = gain;
    return element;
  }

  /**
   * 应用初始增益。
   */
  private applyStaticGains(): void {
    for (const track of ["A", "B"] as const) {
      const gain = this.gains[track];
      if (gain) {
        gain.gain.value = this.targetGain(track);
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
   * 播放。
   *
   * @throws AudioLensError 播放失败
   */
  private unavailable: TrackId | null = null;
  async play(): Promise<void> {
    try {
      const context = this.ensureContext();
      if (context.resume) {
        try {
          await context.resume();
        } catch {
          // 恢复失败时仍尝试播放。
        }
      }
      const offsetSeconds = this.position / this.sampleRate;
      this.applyStaticGains();
      const tasks = (["A", "B"] as const).map(async (track) => {
        const el = this.elements[track];
        if (!el) return;
        el.currentTime = offsetSeconds;
        el.playbackRate = this.rate;
        await el.play();
      });
      const outcomes = await Promise.allSettled(tasks);
      this.unavailable = outcomes[0]?.status === "rejected" ? "A" : outcomes[1]?.status === "rejected" ? "B" : null;
      if (outcomes[this.active === "A" ? 0 : 1]?.status === "rejected") {
        this.elements.A?.pause();
        this.elements.B?.pause();
        throw new AudioLensError("PLAYER_ERROR", "音源播放失败，请重新加载");
      }
      this.playing = true;
    } catch (error) {
      if (error instanceof AudioLensError) {
        throw error;
      }
      throw new AudioLensError("PLAYER_ERROR", error instanceof Error ? error.message : "播放失败");
    }
  }
  /**
   * 暂停。
   */
  pause(): void {
    if (!this.playing) {
      return;
    }
    this.position = this.positionSamples;
    this.playing = false;
    for (const track of ["A", "B"] as const) {
      this.elements[track]?.pause();
    }
  }

  /**
   * 停止。
   */
  stop(): void {
    this.pause();
    this.position = 0;
    this.seek(0);
  }

  /**
   * 定位。
   *
   * @param sample 采样
   */
  seek(sample: number): void {
    const target = Math.max(0, Math.min(this.duration, Math.round(sample)));
    for (const track of ["A", "B"] as const) {
      const element = this.elements[track];
      if (element) {
        element.currentTime = target / this.sampleRate;
      }
    }
    this.position = target;
  }

  /**
   * 切换 A/B（只改增益）。
   *
   * @param track 轨道
   */
  switchTo(track: TrackId): void {
    if (this.playing && this.unavailable === track) {
      throw new AudioLensError("PLAYER_ERROR", "目标音轨加载失败，已保留当前监听。请暂停后重试。");
    }
    if (track === this.active) {
      return;
    }
    const previous = this.elements[this.active],
      next = this.elements[track];
    if (this.playing && previous && next && Math.abs(previous.currentTime - next.currentTime) > 0.02)
      next.currentTime = previous.currentTime;
    this.active = track;
    const context = this.context;
    if (!context || !this.playing) {
      return;
    }
    const now = context.currentTime;
    for (const current of ["A", "B"] as const) {
      const gain = this.gains[current];
      if (!gain) {
        continue;
      }
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(gain.gain.value, now);
      gain.gain.linearRampToValueAtTime(this.targetGain(current), now + RAMP_SAMPLES / Math.max(1, context.sampleRate));
    }
  }

  /**
   * 音量。
   *
   * @param volume 0–1
   */
  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    if (this.playing) {
      this.applyStaticGains();
    }
  }

  /**
   * 静音。
   *
   * @param muted 是否静音
   */
  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.playing) {
      this.applyStaticGains();
    }
  }

  /**
   * 速率。
   *
   * @param rate 0.25–2
   */
  setPlaybackRate(rate: number): void {
    this.rate = Math.max(0.25, Math.min(2, Number.isFinite(rate) ? rate : 1));
    for (const track of ["A", "B"] as const) {
      const element = this.elements[track];
      if (element) {
        element.playbackRate = this.rate;
      }
    }
  }

  /**
   * 释放。
   *
   * @throws AudioLensError 释放失败
   */
  async dispose(): Promise<void> {
    try {
      this.playing = false;
      this.teardownElements();
      if (this.context?.close) {
        await this.context.close();
      }
      this.context = null;
      this.urls = { A: null, B: null };
    } catch (error) {
      throw new AudioLensError("PLAYER_ERROR", error instanceof Error ? error.message : "释放失败");
    }
  }

  /**
   * 释放元素与节点。
   */
  private teardownElements(): void {
    for (const track of ["A", "B"] as const) {
      const element = this.elements[track];
      if (element) {
        try {
          element.pause();
          element.removeAttribute("src");
          element.load();
        } catch {
          // 忽略元素清理失败。
        }
      }
      const source = this.sources[track];
      if (source) {
        try {
          source.disconnect();
        } catch {
          // 已断开。
        }
      }
      const gain = this.gains[track];
      if (gain) {
        try {
          gain.disconnect();
        } catch {
          // 已断开。
        }
      }
      this.elements[track] = null;
      this.sources[track] = null;
      this.gains[track] = null;
    }
  }
}
