/**
 * A/B 播放器 Vue 组合式函数。
 */
import { ref, type Ref } from "vue";
import { ABPlayer, type AudioContextFactory, type TrackId } from "./player";

/** useABPlayer 返回值。 */
export interface UseABPlayerReturn {
  /** 播放状态。 */
  readonly isPlaying: Ref<boolean>;
  /** 当前试听轨。 */
  readonly activeTrack: Ref<TrackId>;
  /** 当前位置（采样点）。 */
  readonly positionSamples: Ref<number>;
  /** 总长度（采样点）。 */
  readonly durationSamples: Ref<number>;
  /** 等响度增益 dB。 */
  readonly matchGainDb: Ref<number>;
  /**
   * 加载两路。
   *
   * @param before 原声
   * @param after 处理后
   * @param sampleRate 采样率
   * @param matchGainDb 等响度增益
   * @returns 完成 Promise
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
  /**
   * 定位。
   *
   * @param sampleIndex 采样点
   */
  seek(sampleIndex: number): void;
  /**
   * 切换 A/B。
   *
   * @param track 轨道
   */
  switchTo(track: TrackId): void;
  /** 同步播放状态与位置。 */
  refresh(): void;
  /** 释放。 */
  dispose(): Promise<void>;
}

/**
 * 创建 A/B 播放器组合式函数。
 *
 * @param factory AudioContext 工厂（测试可注入）
 * @returns 组合式函数结果
 */
export function useABPlayer(factory?: AudioContextFactory): UseABPlayerReturn {
  const isPlaying = ref(false);
  const activeTrack = ref<TrackId>("A");
  const positionSamples = ref(0);
  const durationSamples = ref(0);
  const matchGainDb = ref(0);
  let player: ABPlayer | null = null;

  const ensure = (): ABPlayer => {
    if (!player) {
      player = factory ? new ABPlayer(factory) : new ABPlayer();
    }
    return player;
  };

  const sync = (): void => {
    if (!player) {
      return;
    }
    isPlaying.value = player.isPlaying;
    activeTrack.value = player.activeTrack;
    positionSamples.value = player.positionSamples;
  };

  const load = async (
    before: readonly Float32Array[],
    after: readonly Float32Array[],
    sampleRate = 48000,
    match = 0,
  ): Promise<void> => {
    const instance = ensure();
    const track = activeTrack.value;
    await instance.load(before, after, sampleRate, match);
    isPlaying.value = false;
    if (track !== "A") {
      instance.switchTo(track);
    }
    activeTrack.value = instance.activeTrack;
    positionSamples.value = 0;
    durationSamples.value = instance.durationSamples;
    matchGainDb.value = match;
  };

  const play = async (): Promise<void> => {
    await ensure().play();
    sync();
  };

  const pause = (): void => {
    player?.pause();
    sync();
  };

  const seek = (sampleIndex: number): void => {
    player?.seek(sampleIndex);
    sync();
  };

  const switchTo = (track: TrackId): void => {
    if (player) {
      player.switchTo(track);
      sync();
      return;
    }
    // 尚未加载时先记住选择，加载完成后再切到该轨。
    activeTrack.value = track;
  };

  const refresh = (): void => {
    sync();
  };

  const dispose = async (): Promise<void> => {
    if (player) {
      await player.dispose();
      player = null;
    }
    isPlaying.value = false;
    positionSamples.value = 0;
    durationSamples.value = 0;
  };

  return {
    isPlaying,
    activeTrack,
    positionSamples,
    durationSamples,
    matchGainDb,
    load,
    play,
    pause,
    seek,
    switchTo,
    refresh,
    dispose,
  };
}
