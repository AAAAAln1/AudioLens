/**
 * 混合播放器：小文件走双 AudioBuffer，大文件走媒体元素流式播放。
 *
 * 两种实现共享同一 TransportPlayer 接口；按加载方式自动切换。
 */
import { ABPlayer, type TrackId } from "./player";
import { StreamingPlayer } from "./streaming-player";
import type { TransportPlayer } from "./transport";

/** 混合播放器。 */
export class HybridPlayer implements TransportPlayer {
  private memory = new ABPlayer();
  private streaming: StreamingPlayer | null = null;
  private mode: "memory" | "streaming" = "memory";

  /** 当前试听轨。 */
  get activeTrack(): TrackId {
    return this.mode === "streaming" && this.streaming ? this.streaming.activeTrack : this.memory.activeTrack;
  }

  /** 是否播放中。 */
  get isPlaying(): boolean {
    return this.mode === "streaming" && this.streaming ? this.streaming.isPlaying : this.memory.isPlaying;
  }

  /** 当前位置。 */
  get positionSamples(): number {
    return this.mode === "streaming" && this.streaming ? this.streaming.positionSamples : this.memory.positionSamples;
  }

  /** 总长度。 */
  get durationSamples(): number {
    return this.mode === "streaming" && this.streaming ? this.streaming.durationSamples : this.memory.durationSamples;
  }

  /**
   * 整段加载。
   *
   * @param before 原声
   * @param after 处理后
   * @param sampleRate 采样率
   * @param matchGainDb 等响度增益
   */
  async load(
    before: readonly Float32Array[],
    after: readonly Float32Array[],
    sampleRate = 48000,
    matchGainDb = 0,
  ): Promise<void> {
    this.mode = "memory";
    await this.streaming?.dispose();
    this.streaming = null;
    await this.memory.load(before, after, sampleRate, matchGainDb);
  }

  /**
   * 媒体 URL 加载。
   *
   * @param originalUrl 原声 URL
   * @param processedUrl 处理后 URL
   * @param sampleRate 采样率
   * @param durationSamples 总采样
   * @param matchGainDb 等响度增益
   */
  async loadFromUrls(
    originalUrl: string,
    processedUrl: string | null,
    sampleRate: number,
    durationSamples: number,
    matchGainDb = 0,
  ): Promise<void> {
    this.mode = "streaming";
    await this.memory.dispose();
    this.memory = new ABPlayer();
    this.streaming = this.streaming ?? new StreamingPlayer();
    await this.streaming.loadFromUrls(originalUrl, processedUrl, sampleRate, durationSamples, matchGainDb);
  }

  /** 播放。 */
  async play(): Promise<void> {
    if (this.mode === "streaming" && this.streaming) {
      await this.streaming.play();
      return;
    }
    await this.memory.play();
  }

  /** 暂停。 */
  pause(): void {
    if (this.mode === "streaming" && this.streaming) {
      this.streaming.pause();
      return;
    }
    this.memory.pause();
  }

  /** 停止。 */
  stop(): void {
    if (this.mode === "streaming" && this.streaming) {
      this.streaming.stop();
      return;
    }
    this.memory.stop();
  }

  /**
   * 定位。
   *
   * @param sample 采样
   */
  seek(sample: number): void {
    if (this.mode === "streaming" && this.streaming) {
      this.streaming.seek(sample);
      return;
    }
    this.memory.seek(sample);
  }

  /**
   * 切换 A/B。
   *
   * @param track 轨道
   */
  switchTo(track: TrackId): void {
    if (this.mode === "streaming" && this.streaming) {
      this.streaming.switchTo(track);
      return;
    }
    this.memory.switchTo(track);
  }

  /**
   * 音量。
   *
   * @param volume 0–1
   */
  setVolume(volume: number): void {
    if (this.mode === "streaming" && this.streaming) {
      this.streaming.setVolume(volume);
      return;
    }
    this.memory.setVolume(volume);
  }

  /**
   * 静音。
   *
   * @param muted 是否静音
   */
  setMuted(muted: boolean): void {
    if (this.mode === "streaming" && this.streaming) {
      this.streaming.setMuted(muted);
      return;
    }
    this.memory.setMuted(muted);
  }

  /**
   * 速率。
   *
   * @param rate 速率
   */
  setPlaybackRate(rate: number): void {
    if (this.mode === "streaming" && this.streaming) {
      this.streaming.setPlaybackRate(rate);
      return;
    }
    this.memory.setPlaybackRate(rate);
  }

  /** 释放。 */
  async dispose(): Promise<void> {
    await this.memory.dispose();
    if (this.streaming) {
      await this.streaming.dispose();
      this.streaming = null;
    }
  }
}
