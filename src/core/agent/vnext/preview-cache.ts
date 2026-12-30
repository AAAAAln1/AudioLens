/**
 * 试听缓存：按真实 PCM 字节计的有界 LRU（默认 96 MiB）。
 *
 * 只保留当前窗口的原声、对照、活跃版本与有限回听缓存；超限先释放旧轮。
 */

/** 缓存条目。 */
export interface PreviewCacheEntry<T> {
  readonly value: T;
  /** 实际 PCM 字节数（含复制给 Web Audio 的驻留）。 */
  readonly bytes: number;
  /** 所属轮次（超限时优先释放旧轮）。 */
  readonly roundId?: string;
  readonly at: number;
}

/** 缓存统计。 */
export interface PreviewCacheStats {
  readonly entries: number;
  readonly bytes: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly limitBytes: number;
}

/** 默认上限：96 MiB。 */
export const PREVIEW_CACHE_BYTES = 96 * 1024 * 1024;

/** 计算声道 PCM 字节数。 */
export function pcmBytes(samples: readonly Float32Array[]): number {
  return samples.reduce((sum, channel) => sum + channel.byteLength, 0);
}

/**
 * 预览缓存。
 */
export class PreviewCache<T = unknown> {
  private readonly map = new Map<string, PreviewCacheEntry<T>>();
  private bytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(private readonly limitBytes = PREVIEW_CACHE_BYTES) {}

  /**
   * 读取并刷新最近使用。
   *
   * @param key 键
   * @returns 值
   */
  get(key: string): T | undefined {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  /**
   * 写入并按上限回收。
   *
   * @param key 键
   * @param value 值
   * @param bytes PCM 字节数
   * @param roundId 所属轮次
   * @param at 时间戳
   */
  set(key: string, value: T, bytes: number, roundId?: string, at = Date.now()): void {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > this.limitBytes) {
      this.delete(key);
      this.evictions++;
      return;
    }
    const existing = this.map.get(key);
    if (existing) {
      this.bytes -= existing.bytes;
      this.map.delete(key);
    }
    const entry: PreviewCacheEntry<T> = { value, bytes: Math.max(0, bytes), at, ...(roundId ? { roundId } : {}) };
    this.map.set(key, entry);
    this.bytes += entry.bytes;
    this.evict(roundId);
  }

  /**
   * 将命中的条目归属到当前轮，避免旧轮清理时误删仍在使用的结果。
   *
   * @param key 键
   * @param roundId 当前轮 ID
   * @param at 时间戳
   */
  touch(key: string, roundId?: string, at = Date.now()): T | undefined {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    this.map.delete(key);
    const next: PreviewCacheEntry<T> = {
      value: entry.value,
      bytes: entry.bytes,
      at,
      ...(roundId ? { roundId } : entry.roundId ? { roundId: entry.roundId } : {}),
    };
    this.map.set(key, next);
    this.hits += 1;
    return next.value;
  }

  /**
   * 删除指定键所属前缀（例如换段/换源）。
   *
   * @param key 键
   */
  delete(key: string): void {
    const entry = this.map.get(key);
    if (!entry) return;
    this.bytes -= entry.bytes;
    this.map.delete(key);
  }

  /**
   * 释放旧轮：优先删除不属于当前轮的最早条目。
   *
   * @param currentRoundId 当前轮 ID
   */
  evictOldRounds(currentRoundId: string): void {
    for (const [key, entry] of [...this.map.entries()]) {
      if (entry.roundId !== currentRoundId) {
        this.bytes -= entry.bytes;
        this.map.delete(key);
        this.evictions += 1;
        if (this.bytes <= this.limitBytes) break;
      }
    }
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  /** 清空。 */
  clear(): void {
    this.map.clear();
    this.bytes = 0;
  }

  /** 统计。 */
  stats(): PreviewCacheStats {
    return {
      entries: this.map.size,
      bytes: this.bytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      limitBytes: this.limitBytes,
    };
  }

  private evict(keepRoundId?: string): void {
    if (this.bytes <= this.limitBytes) return;
    // 先释放旧轮，再按 LRU 释放；刚写入的当前轮条目最后才动。
    for (const [key, entry] of [...this.map.entries()]) {
      if (this.bytes <= this.limitBytes) break;
      if (entry.roundId === keepRoundId) continue;
      this.bytes -= entry.bytes;
      this.map.delete(key);
      this.evictions += 1;
    }
    for (const [key, entry] of [...this.map.entries()]) {
      if (this.bytes <= this.limitBytes) break;
      // 单个条目也必须服从硬上限。
      this.bytes -= entry.bytes;
      this.map.delete(key);
      this.evictions += 1;
    }
  }
}

/**
 * 生成渲染缓存键：源版本、窗口与预留量、采样率、声道、链与版本、有效参数及测量版本。
 *
 * @param parts 键组成部分
 * @returns 稳定键
 */
export function previewCacheKey(parts: {
  readonly sourceVersion: string;
  readonly clipId: string;
  readonly contextStart: number;
  readonly contextEnd: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly chain: string;
  readonly rendererVersion: string;
  readonly paramsFingerprint: string;
  readonly measurementVersion: string;
}): string {
  return [
    parts.sourceVersion,
    parts.clipId,
    `${parts.contextStart}:${parts.contextEnd}`,
    parts.sampleRate,
    parts.channels,
    parts.chain,
    parts.rendererVersion,
    parts.paramsFingerprint,
    parts.measurementVersion,
  ].join("|");
}
