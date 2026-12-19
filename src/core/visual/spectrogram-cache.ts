/**
 * 频谱图视口缓存：按 (fft, hop, 起点, 终点) 分块缓存，LRU 上限固定。
 *
 * 缩放/滚动时只计算当前视口，避免整段 STFT；命中缓存时立即返回。
 */
import type { SpectrogramData } from "./spectrogram";

/** 缓存键。 */
export interface SpectrogramKeyInput {
  /** 轨道标识（original / processed）。 */
  readonly track: string;
  /** FFT 长度。 */
  readonly fftSize: number;
  /** hop。 */
  readonly hopSize: number;
  /** 起点。 */
  readonly startSample: number;
  /** 终点。 */
  readonly endSample: number;
  /** 显示下限。 */
  readonly minDb: number;
  /** 显示上限。 */
  readonly maxDb: number;
}

/**
 * 生成缓存键。
 *
 * @param input 键字段
 * @returns 键
 */
export function spectrogramKey(input: SpectrogramKeyInput): string {
  return [
    input.track,
    input.fftSize,
    input.hopSize,
    Math.round(input.startSample),
    Math.round(input.endSample),
    input.minDb,
    input.maxDb,
  ].join(":");
}

/** LRU 缓存。 */
export class SpectrogramCache {
  private readonly limit: number;
  private readonly entries = new Map<string, SpectrogramData>();

  /**
   * @param limit 上限（≥1）
   */
  constructor(limit: number) {
    this.limit = Math.max(1, Math.round(limit));
  }

  /** 当前条目数。 */
  get size(): number {
    return this.entries.size;
  }

  /**
   * 读取并标记为最近使用。
   *
   * @param key 键
   * @returns 数据或 null
   */
  get(key: string): SpectrogramData | null {
    const value = this.entries.get(key);
    if (!value) {
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  /**
   * 写入并淘汰最久未使用。
   *
   * @param key 键
   * @param value 数据
   */
  set(key: string, value: SpectrogramData): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, value);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.entries.delete(oldest);
    }
  }

  /**
   * 清空。
   */
  clear(): void {
    this.entries.clear();
  }
}
