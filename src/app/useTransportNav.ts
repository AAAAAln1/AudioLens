/**
 * 传输快捷动作：供全局快捷键调用的播放 / 暂停与监听轨切换。
 *
 * 从 AudioWorkbench 抽出（保证单文件 ≤500 行）；只读控制器快照，不改 DSP 语义。
 */
import type { TrackId } from "./player-types";
import type { TransportController } from "./transport";

/** 传输快捷动作。 */
export interface TransportNav {
  /** 播放 / 暂停；未加载音频时忽略。 */
  togglePlayback(): void;
  /** 切换监听轨；未加载音频时忽略。 */
  selectTrack(track: TrackId): void;
}

/**
 * 创建传输快捷动作。
 *
 * @param controller 传输控制器
 * @returns 快捷动作
 */
export function createTransportNav(controller: TransportController): TransportNav {
  return {
    togglePlayback(): void {
      if (!controller.snapshot.loaded) {
        return;
      }
      if (controller.snapshot.playing) {
        controller.pause();
        return;
      }
      void controller.play();
    },
    selectTrack(track: TrackId): void {
      if (controller.snapshot.loaded) {
        controller.switchTrack(track);
      }
    },
  };
}
