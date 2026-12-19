import { describe, expect, it } from "vitest";
import {
  TransportController,
  type TransportPlayer,
  type TransportScheduler,
  type TransportSnapshot,
} from "../../src/app/transport";
import { AudioLensError } from "../../src/core/errors";
import type { TrackId } from "../../src/app/player";

/**
 * 手动调度器。
 */
class ManualScheduler implements TransportScheduler {
  private callbacks: Array<{ handle: number; callback: () => void }> = [];
  private nextHandle = 1;

  /**
   * 注册。
   *
   * @param callback 回调
   * @returns 句柄
   */
  request(callback: () => void): number {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.callbacks.push({ handle, callback });
    return handle;
  }

  /**
   * 取消。
   *
   * @param handle 句柄
   */
  cancel(handle: number): void {
    this.callbacks = this.callbacks.filter((entry) => entry.handle !== handle);
  }

  /**
   * 触发一帧。
   */
  tick(): void {
    const pending = this.callbacks;
    this.callbacks = [];
    for (const entry of pending) {
      entry.callback();
    }
  }
}

/**
 * 假播放器。
 */
class FakePlayer implements TransportPlayer {
  activeTrack: TrackId = "A";
  isPlaying = false;
  positionSamples = 0;
  durationSamples = 48000;
  disposed = false;
  volume = 1;
  muted = false;
  rate = 1;
  loadedWith: { before: number; after: number; sampleRate: number; matchGainDb: number } | null = null;

  /**
   * 加载。
   *
   * @param before 原声
   * @param after 处理后
   * @param sampleRate 采样率
   * @param matchGainDb 增益
   */
  async load(
    before: readonly Float32Array[],
    after: readonly Float32Array[],
    sampleRate = 48000,
    matchGainDb = 0,
  ): Promise<void> {
    this.durationSamples = before[0]?.length ?? 0;
    this.loadedWith = { before: before.length, after: after.length, sampleRate, matchGainDb };
  }

  /** 播放。 */
  async play(): Promise<void> {
    this.isPlaying = true;
  }

  /** 暂停。 */
  pause(): void {
    this.isPlaying = false;
  }

  /** 停止。 */
  stop(): void {
    this.isPlaying = false;
    this.positionSamples = 0;
  }

  /**
   * 定位。
   *
   * @param sample 采样
   */
  seek(sample: number): void {
    this.positionSamples = sample;
  }

  /**
   * 切换。
   *
   * @param track 轨道
   */
  switchTo(track: TrackId): void {
    this.activeTrack = track;
  }

  /**
   * 音量。
   *
   * @param volume 音量
   */
  setVolume(volume: number): void {
    this.volume = volume;
  }

  /**
   * 静音。
   *
   * @param muted 静音
   */
  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  /**
   * 速率。
   *
   * @param rate 速率
   */
  setPlaybackRate(rate: number): void {
    this.rate = rate;
  }

  /** 释放。 */
  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

const SAMPLE_RATE_HOLDER = 48000;

/**
 * 构造测试音频。
 *
 * @returns 声道
 */
function audio(): Float32Array[] {
  return [new Float32Array(SAMPLE_RATE_HOLDER), new Float32Array(SAMPLE_RATE_HOLDER)];
}

describe("传输控制", () => {
  it("加载、播放、暂停、停止与订阅", async () => {
    const player = new FakePlayer();
    const scheduler = new ManualScheduler();
    const controller = new TransportController(player, scheduler);
    const snapshots: TransportSnapshot[] = [];
    const unsubscribe = controller.subscribe((snapshot) => snapshots.push(snapshot));
    await controller.load(audio(), audio(), 48000, -1.5);
    expect(player.loadedWith).toEqual({ before: 2, after: 2, sampleRate: 48000, matchGainDb: -1.5 });
    await controller.play();
    expect(controller.snapshot.playing).toBe(true);
    player.positionSamples = 1200;
    scheduler.tick();
    expect(controller.snapshot.positionSample).toBe(1200);
    controller.pause();
    expect(controller.snapshot.playing).toBe(false);
    controller.stop();
    expect(player.positionSamples).toBe(0);
    expect(snapshots.length).toBeGreaterThan(3);
    unsubscribe();
    await controller.dispose();
    expect(player.disposed).toBe(true);
  });

  it("循环选区：到达终点回到起点", async () => {
    const player = new FakePlayer();
    const scheduler = new ManualScheduler();
    const controller = new TransportController(player, scheduler);
    await controller.load(audio(), [], 48000);
    controller.setLoop(true, 1000, 2000);
    await controller.play();
    player.positionSamples = 2200;
    scheduler.tick();
    expect(controller.snapshot.positionSample).toBe(1000);
    expect(player.positionSamples).toBe(1000);
  });

  it("音量、静音、速率与 A/B", async () => {
    const player = new FakePlayer();
    const controller = new TransportController(player, new ManualScheduler());
    await controller.load(audio(), audio(), 48000);
    controller.setVolume(0.5);
    controller.setMuted(true);
    controller.setRate(1.5);
    controller.switchTrack("B");
    expect(player.volume).toBe(0.5);
    expect(player.muted).toBe(true);
    expect(player.rate).toBe(1.5);
    expect(controller.snapshot.track).toBe("B");
    controller.setRate(99);
    expect(player.rate).toBe(2);
  });

  it("未加载时播放报错；空音频加载报错", async () => {
    const controller = new TransportController(new FakePlayer(), new ManualScheduler());
    await expect(controller.play()).rejects.toBeInstanceOf(AudioLensError);
    await expect(controller.load([], [], 48000)).rejects.toBeInstanceOf(AudioLensError);
  });

  it("播放到结尾后停止；结尾再次播放从头开始", async () => {
    const player = new FakePlayer();
    const scheduler = new ManualScheduler();
    const controller = new TransportController(player, scheduler);
    await controller.load(audio(), [], 48000);
    await controller.play();
    player.positionSamples = 48000;
    scheduler.tick();
    expect(controller.snapshot.playing).toBe(false);
    expect(controller.snapshot.positionSample).toBe(48000);
    await controller.play();
    expect(controller.snapshot.positionSample).toBe(0);
    expect(player.positionSamples).toBe(0);
    expect(controller.snapshot.playing).toBe(true);
  });

  it("toggle 在播放与暂停之间切换", async () => {
    const controller = new TransportController(new FakePlayer(), new ManualScheduler());
    await controller.load(audio(), [], 48000);
    await controller.toggle();
    expect(controller.snapshot.playing).toBe(true);
    await controller.toggle();
    expect(controller.snapshot.playing).toBe(false);
  });

  it("循环开关：有选区用选区，无选区用全曲", async () => {
    const controller = new TransportController(new FakePlayer(), new ManualScheduler());
    await controller.load(audio(), [], 48000);
    controller.toggleLoop(1000, 2000);
    expect(controller.snapshot.loopEnabled).toBe(true);
    expect(controller.snapshot.loopStartSample).toBe(1000);
    expect(controller.snapshot.loopEndSample).toBe(2000);
    controller.toggleLoop(1000, 2000);
    expect(controller.snapshot.loopEnabled).toBe(false);
    controller.toggleLoop(0, 0);
    expect(controller.snapshot.loopEnabled).toBe(true);
    expect(controller.snapshot.loopStartSample).toBe(0);
    expect(controller.snapshot.loopEndSample).toBe(48000);
  });

  it("音量/速率非法值回退，循环范围被裁剪", async () => {
    const player = new FakePlayer();
    const controller = new TransportController(player, new ManualScheduler());
    await controller.load(audio(), [], 48000);
    controller.setVolume(Number.NaN);
    expect(player.volume).toBe(1);
    controller.setVolume(5);
    expect(player.volume).toBe(1);
    controller.setRate(Number.NaN);
    expect(player.rate).toBe(1);
    controller.setRate(0);
    expect(player.rate).toBe(0.25);
    controller.setLoop(true, -100, 999_999);
    expect(controller.snapshot.loopStartSample).toBe(0);
    expect(controller.snapshot.loopEndSample).toBe(48000);
  });

  it("未加载时 dispose 不调用播放器释放", async () => {
    const player = new FakePlayer();
    const controller = new TransportController(player, new ManualScheduler());
    await controller.dispose();
    expect(player.disposed).toBe(false);
    await controller.load(audio(), [], 48000);
    await controller.dispose();
    expect(player.disposed).toBe(true);
  });
});
