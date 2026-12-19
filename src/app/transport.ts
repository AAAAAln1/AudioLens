/**
 * 工作台传输控制：播放/暂停/停止、定位、循环、音量与速率。
 *
 * 逻辑与 Vue 解耦，播放器与调度器可注入，便于单元测试。
 */
import { AudioLensError } from "../core/errors";
import { HybridPlayer } from "./hybrid-player";
import type { TrackId } from "./player";

/** 调度器接口（默认 requestAnimationFrame）。 */
export interface TransportScheduler {
  /**
   * 安排下一帧。
   *
   * @param callback 回调
   * @returns 句柄
   */
  request(callback: () => void): number;
  /**
   * 取消。
   *
   * @param handle 句柄
   */
  cancel(handle: number): void;
}

/** 播放器最小接口。 */
export interface TransportPlayer {
  readonly activeTrack: TrackId;
  readonly isPlaying: boolean;
  readonly positionSamples: number;
  readonly durationSamples: number;
  /**
   * 加载两路。
   *
   * @param before 原声
   * @param after 处理后
   * @param sampleRate 采样率
   * @param matchGainDb 等响度增益
   */
  load(
    before: readonly Float32Array[],
    after: readonly Float32Array[],
    sampleRate?: number,
    matchGainDb?: number,
  ): Promise<void>;
  /** 播放。 */
  play(): Promise<void>;
  /** 暂停。 */
  pause(): void;
  /** 停止并回到起点。 */
  stop(): void;
  /**
   * 定位。
   *
   * @param sample 采样点
   */
  seek(sample: number): void;
  /**
   * 切换 A/B。
   *
   * @param track 轨道
   */
  switchTo(track: TrackId): void;
  /**
   * 音量。
   *
   * @param volume 0–1
   */
  setVolume(volume: number): void;
  /**
   * 静音。
   *
   * @param muted 是否静音
   */
  setMuted(muted: boolean): void;
  /**
   * 速率。
   *
   * @param rate 0.25–2
   */
  setPlaybackRate(rate: number): void;
  /** 释放。 */
  dispose(): Promise<void>;
  /**
   * 从媒体 URL 加载（大文件流式播放）。
   *
   * @param originalUrl 原声 URL
   * @param processedUrl 处理后 URL
   * @param sampleRate 采样率
   * @param durationSamples 总采样
   * @param matchGainDb 等响度增益
   */
  loadFromUrls?(
    originalUrl: string,
    processedUrl: string | null,
    sampleRate: number,
    durationSamples: number,
    matchGainDb?: number,
  ): Promise<void>;
}

/** 传输快照。 */
export interface TransportSnapshot {
  /** 是否加载。 */
  readonly loaded: boolean;
  /** 是否播放。 */
  readonly playing: boolean;
  /** 播放头采样。 */
  readonly positionSample: number;
  /** 总采样。 */
  readonly durationSample: number;
  /** 当前轨道。 */
  readonly track: TrackId;
  /** 音量。 */
  readonly volume: number;
  /** 静音。 */
  readonly muted: boolean;
  /** 速率。 */
  readonly rate: number;
  /** 是否循环。 */
  readonly loopEnabled: boolean;
  /** 循环起点。 */
  readonly loopStartSample: number;
  /** 循环终点。 */
  readonly loopEndSample: number;
}

/**
 * 默认调度器。
 *
 * @returns 调度器
 */
function defaultScheduler(): TransportScheduler {
  if (typeof requestAnimationFrame === "function") {
    return {
      request: (callback) => requestAnimationFrame(() => callback()),
      cancel: (handle) => cancelAnimationFrame(handle),
    };
  }
  return {
    request: (callback) => setTimeout(callback, 16) as unknown as number,
    cancel: (handle) => clearTimeout(handle as unknown as ReturnType<typeof setTimeout>),
  };
}

/**
 * 传输控制器。
 */
export class TransportController {
  private readonly player: TransportPlayer;
  private readonly scheduler: TransportScheduler;
  private readonly listeners = new Set<(snapshot: TransportSnapshot) => void>();
  private handle: number | null = null;
  private loaded = false;
  private loopEnabled = false;
  private loopStart = 0;
  private loopEnd = 0;
  private volume = 1;
  private muted = false;
  private rate = 1;
  private position = 0;
  private duration = 0;
  private track: TrackId = "A";
  private playing = false;

  /**
   * @param player 播放器（默认 ABPlayer）
   * @param scheduler 调度器
   */
  constructor(player: TransportPlayer = new HybridPlayer(), scheduler: TransportScheduler = defaultScheduler()) {
    this.player = player;
    this.scheduler = scheduler;
  }

  /** 当前快照。 */
  get snapshot(): TransportSnapshot {
    return {
      loaded: this.loaded,
      playing: this.playing,
      positionSample: this.position,
      durationSample: this.duration,
      track: this.track,
      volume: this.volume,
      muted: this.muted,
      rate: this.rate,
      loopEnabled: this.loopEnabled,
      loopStartSample: this.loopStart,
      loopEndSample: this.loopEnd,
    };
  }

  /**
   * 订阅快照变化。
   *
   * @param listener 监听
   * @returns 取消函数
   */
  subscribe(listener: (snapshot: TransportSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 通知监听。
   */
  private notify(): void {
    const snapshot = this.snapshot;
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  /**
   * 加载音频；原声与处理后可以是同一份。
   *
   * @param original 原声
   * @param processed 处理后
   * @param sampleRate 采样率
   * @param matchGainDb 等响度增益
   * @throws AudioLensError 加载失败
   */
  async load(
    original: readonly Float32Array[],
    processed: readonly Float32Array[],
    sampleRate: number,
    matchGainDb = 0,
    urls?: { readonly original: string; readonly processed: string | null; readonly totalSamples: number },
  ): Promise<void> {
    if (urls && this.player.loadFromUrls) {
      await this.player.loadFromUrls(urls.original, urls.processed, sampleRate, urls.totalSamples, matchGainDb);
      this.loaded = true;
      this.duration = this.player.durationSamples;
      this.position = 0;
      this.track = "A";
      this.loopStart = 0;
      this.loopEnd = this.duration;
      this.playing = false;
      this.stopTicking();
      this.notify();
      return;
    }
    const after = processed.length > 0 ? processed : original;
    if (original.length === 0) {
      throw new AudioLensError("PLAYER_ERROR", "缺少可播放的音频");
    }
    await this.player.load(original, after, sampleRate, matchGainDb);
    this.loaded = true;
    this.duration = this.player.durationSamples;
    this.position = 0;
    this.track = "A";
    this.loopStart = 0;
    this.loopEnd = this.duration;
    this.playing = false;
    this.stopTicking();
    this.notify();
  }

  /**
   * 播放。
   *
   * @returns 完成 Promise
   * @throws AudioLensError 播放失败
   */
  async play(): Promise<void> {
    if (!this.loaded) {
      throw new AudioLensError("PLAYER_ERROR", "尚未加载音频");
    }
    if (this.position >= this.duration) {
      this.player.seek(0);
      this.position = 0;
    }
    await this.player.play();
    this.playing = true;
    this.startTicking();
    this.notify();
  }

  /**
   * 暂停。
   */
  pause(): void {
    if (!this.playing) {
      return;
    }
    this.player.pause();
    this.position = this.player.positionSamples;
    this.playing = false;
    this.stopTicking();
    this.notify();
  }

  /**
   * 播放/暂停切换。
   *
   * @returns 完成 Promise
   */
  async toggle(): Promise<void> {
    if (this.playing) {
      this.pause();
      return;
    }
    await this.play();
  }

  /**
   * 停止并回到循环起点或 0。
   */
  stop(): void {
    this.player.stop();
    this.position = this.loopEnabled ? this.loopStart : 0;
    this.player.seek(this.position);
    this.playing = false;
    this.stopTicking();
    this.notify();
  }

  /**
   * 定位。
   *
   * @param sample 采样
   */
  seek(sample: number): void {
    const target = Math.max(0, Math.min(this.duration, Math.round(sample)));
    this.player.seek(target);
    this.position = target;
    this.notify();
  }

  /**
   * 切换 A/B 轨道。
   *
   * @param track 轨道
   */
  switchTrack(track: TrackId): void {
    this.player.switchTo(track);
    this.track = track;
    this.notify();
  }

  /**
   * 设置循环。
   *
   * @param enabled 是否启用
   * @param startSample 起点
   * @param endSample 终点
   */
  setLoop(enabled: boolean, startSample: number, endSample: number): void {
    const start = Math.max(0, Math.min(this.duration, Math.round(startSample)));
    const end = Math.max(start, Math.min(this.duration, Math.round(endSample)));
    this.loopEnabled = enabled && end > start;
    this.loopStart = start;
    this.loopEnd = end;
    this.notify();
  }

  /**
   * 循环选曲/选区。
   *
   * @param selectionStart 选区起点
   * @param selectionEnd 选区终点
   */
  toggleLoop(selectionStart: number, selectionEnd: number): void {
    const hasSelection = selectionEnd > selectionStart;
    this.setLoop(!this.loopEnabled, hasSelection ? selectionStart : 0, hasSelection ? selectionEnd : this.duration);
  }

  /**
   * 设置音量。
   *
   * @param volume 0–1
   */
  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    this.player.setVolume(this.volume);
    this.notify();
  }

  /**
   * 设置静音。
   *
   * @param muted 是否静音
   */
  setMuted(muted: boolean): void {
    this.muted = muted;
    this.player.setMuted(muted);
    this.notify();
  }

  /**
   * 设置监听速率。
   *
   * @param rate 0.25–2
   */
  setRate(rate: number): void {
    this.rate = Math.max(0.25, Math.min(2, Number.isFinite(rate) ? rate : 1));
    this.player.setPlaybackRate(this.rate);
    this.notify();
  }

  /**
   * 开始逐帧同步。
   */
  private startTicking(): void {
    this.stopTicking();
    const tick = (): void => {
      if (!this.playing) {
        return;
      }
      const position = this.player.positionSamples;
      if (this.loopEnabled && this.loopEnd > this.loopStart && position >= this.loopEnd) {
        this.player.seek(this.loopStart);
        this.position = this.loopStart;
      } else {
        this.position = position;
      }
      if (this.position >= this.duration && !this.loopEnabled) {
        this.playing = false;
        this.stopTicking();
      }
      this.notify();
      if (this.playing) {
        this.handle = this.scheduler.request(tick);
      }
    };
    this.handle = this.scheduler.request(tick);
  }

  /**
   * 停止逐帧同步。
   */
  private stopTicking(): void {
    if (this.handle !== null) {
      this.scheduler.cancel(this.handle);
      this.handle = null;
    }
  }

  /**
   * 释放播放器。
   *
   * @returns 完成 Promise
   */
  async detach(): Promise<void> {
    this.pause();
    this.loaded = false;
    this.track = "A";
    await this.player.dispose();
  }
  async dispose(): Promise<void> {
    this.stopTicking();
    this.playing = false;
    this.listeners.clear();
    if (this.loaded) {
      await this.player.dispose();
      this.loaded = false;
    }
  }
}
