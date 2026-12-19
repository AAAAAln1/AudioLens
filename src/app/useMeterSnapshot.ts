/**
 * 电平表快照用例：200ms 节流 + 分片扫描 + 峰值保持 + 削波锁存。
 *
 * 供电平与响度面板、底部传输条表桥共用；所有数值来自真实采样。
 */
import { onBeforeUnmount, ref, watch, type Ref } from "vue";
import { computeMeterSnapshotAsync, type MeterSnapshot } from "../core/visual/meter";

/** 节流间隔（毫秒）。 */
const THROTTLE_MS = 200;

/** 静音读数。 */
const SILENCE_DB = -120;

/** useMeterSnapshot 入参。 */
export interface MeterSnapshotInput {
  getSource?(): unknown;
  /** 当前声道。 */
  getChannels(): readonly Float32Array[];
  /** 采样率。 */
  getSampleRate(): number;
  /** 播放头位置。 */
  getPlayheadSample(): number;
}

/** useMeterSnapshot 返回值。 */
export interface MeterSnapshotApi {
  /** 最近一次快照；无声道时为 null。 */
  readonly snapshot: Ref<MeterSnapshot | null>;
  /** 每声道峰值保持。 */
  readonly peakHold: Ref<readonly number[]>;
  /** 削波锁存。 */
  readonly clipping: Ref<boolean>;
  /** 复位峰值保持与削波锁存。 */
  resetHold(): void;
  /** 立即强制更新一次。 */
  refresh(): void;
}

/**
 * 创建电平表快照状态。
 *
 * @param input 入参
 * @returns 快照状态与动作
 */
export function useMeterSnapshot(input: MeterSnapshotInput): MeterSnapshotApi {
  const snapshot = ref<MeterSnapshot | null>(null);
  const peakHold = ref<readonly number[]>([SILENCE_DB, SILENCE_DB]);
  const clipping = ref(false);
  let lastUpdate = 0;
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let updateToken = 0;

  /**
   * 更新表值。
   *
   * @param force 是否跳过节流
   */
  async function update(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - lastUpdate < THROTTLE_MS) {
      if (throttleTimer === null) {
        throttleTimer = setTimeout(() => {
          throttleTimer = null;
          void update(true);
        }, THROTTLE_MS);
      }
      return;
    }
    lastUpdate = now;
    const channels = input.getChannels();
    if (channels.length === 0) {
      updateToken++;
      resetHold();
      snapshot.value = null;
      return;
    }
    const token = (updateToken += 1);
    const next = await computeMeterSnapshotAsync(channels, input.getSampleRate(), input.getPlayheadSample());
    if (token !== updateToken) {
      return;
    }
    snapshot.value = next;
    peakHold.value = next.peakDb.map((value, index) => Math.max(value, peakHold.value[index] ?? SILENCE_DB));
    if (next.clipping) {
      clipping.value = true;
    }
  }

  /**
   * 复位峰值保持与削波锁存。
   */
  function resetHold(): void {
    peakHold.value = [SILENCE_DB, SILENCE_DB];
    clipping.value = false;
  }

  /**
   * 立即强制更新一次。
   */
  function refresh(): void {
    void update(true);
  }

  watch(
    () => [input.getPlayheadSample(), input.getChannels(), input.getSampleRate()] as const,
    () => {
      void update();
    },
    { immediate: true },
  );

  if (input.getSource) {
    watch(input.getSource, () => {
      updateToken++;
      snapshot.value = null;
      resetHold();
      refresh();
    });
  }
  onBeforeUnmount(() => {
    updateToken++;
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
  });

  return { snapshot, peakHold, clipping, resetHold, refresh };
}
