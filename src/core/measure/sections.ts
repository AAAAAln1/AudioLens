/**
 * 分段结构测量（Phase 13）：固定块特征 + 固定种子 k-means + 短段合并。
 */
import { averagePowerSpectrum } from "../dsp/bands";

/** 允许的段标签。 */
export type SectionLabel = "quiet" | "verse" | "chorus" | "speech" | "instrumental";

/** 分段结果。 */
export interface SectionMeasurement {
  /** 段索引。 */
  readonly index: number;
  /** 起始采样点。 */
  readonly startSample: number;
  /** 结束采样点（不含）。 */
  readonly endSample: number;
  /** 标签。 */
  readonly label: SectionLabel;
  /** 置信度 0–1。 */
  readonly confidence: number;
  /** 平均 RMS dB。 */
  readonly rmsDb: number;
  /** 平均频谱质心 Hz。 */
  readonly centroidHz: number;
}

/** 分段选项。 */
export interface SectionOptions {
  /** 块长度（采样点）。 */
  readonly blockSamples: number;
  /** 聚类数量。 */
  readonly clusterCount: number;
  /** 最短段块数。 */
  readonly minSectionBlocks: number;
}

/** 默认选项。 */
export const DEFAULT_SECTION_OPTIONS: SectionOptions = {
  blockSamples: 240000,
  clusterCount: 3,
  minSectionBlocks: 2,
};

/** 块特征。 */
interface BlockFeature {
  readonly start: number;
  readonly end: number;
  readonly rmsDb: number;
  readonly centroidHz: number;
  readonly lowRatio: number;
  readonly crestDb: number;
}

/**
 * 提取单块特征。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param start 起始
 * @param end 结束
 * @returns 特征
 */
function blockFeature(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
  start: number,
  end: number,
): BlockFeature {
  const length = Math.max(1, end - start);
  let sumSquares = 0;
  let peak = 0;
  for (const channel of channels) {
    for (let i = start; i < end; i += 1) {
      const value = channel[i] ?? 0;
      sumSquares += value * value;
      peak = Math.max(peak, Math.abs(value));
    }
  }
  const count = length * Math.max(1, channels.length);
  const rms = Math.sqrt(sumSquares / count);
  const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -120;
  const crestDb = rms > 0 && peak > 0 ? 20 * Math.log10(peak / rms) : 0;
  const power = averagePowerSpectrum(
    channels.map((channel) => channel.subarray(start, end)),
    2048,
  );
  const binHz = sampleRate / 2048;
  let total = 0;
  let weighted = 0;
  let low = 0;
  for (let bin = 1; bin < power.length; bin += 1) {
    const frequency = bin * binHz;
    const value = power[bin] ?? 0;
    total += value;
    weighted += value * frequency;
    if (frequency <= 300) {
      low += value;
    }
  }
  return {
    start,
    end,
    rmsDb: Number.isFinite(rmsDb) ? rmsDb : -120,
    centroidHz: total > 0 ? weighted / total : 0,
    lowRatio: total > 0 ? low / total : 0,
    crestDb: Number.isFinite(crestDb) ? crestDb : 0,
  };
}

/**
 * 特征归一化。
 *
 * @param feature 特征
 * @returns 4 维向量
 */
function vectorOf(feature: BlockFeature): number[] {
  return [feature.rmsDb / 60, feature.centroidHz / 8000, feature.lowRatio, feature.crestDb / 30];
}

/**
 * 距离平方。
 *
 * @param a 向量 A
 * @param b 向量 B
 * @returns 距离平方
 */
function distanceSquared(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const delta = (a[i] ?? 0) - (b[i] ?? 0);
    sum += delta * delta;
  }
  return sum;
}

/**
 * 固定种子 k-means：初始化点按块序号均匀分布。
 *
 * @param vectors 特征向量
 * @param k 聚类数
 * @returns 每个向量的聚类编号
 */
function kmeans(vectors: readonly number[][], k: number): number[] {
  const count = vectors.length;
  if (count === 0) {
    return [];
  }
  const clusterCount = Math.max(1, Math.min(k, count));
  const centroids: number[][] = [];
  for (let i = 0; i < clusterCount; i += 1) {
    const index = Math.min(count - 1, Math.floor((i * (count - 1)) / Math.max(1, clusterCount - 1)));
    centroids.push([...(vectors[index] ?? [])]);
  }
  const assignments = new Array<number>(count).fill(0);
  for (let iteration = 0; iteration < 10; iteration += 1) {
    for (let i = 0; i < count; i += 1) {
      let best = 0;
      let bestDistance = Infinity;
      for (let c = 0; c < clusterCount; c += 1) {
        const distance = distanceSquared(vectors[i] ?? [], centroids[c] ?? []);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = c;
        }
      }
      assignments[i] = best;
    }
    for (let c = 0; c < clusterCount; c += 1) {
      const members = vectors.filter((_, index) => assignments[index] === c);
      if (members.length === 0) {
        continue;
      }
      const centroid = new Array<number>(4).fill(0);
      for (const member of members) {
        for (let d = 0; d < 4; d += 1) {
          centroid[d] = (centroid[d] ?? 0) + (member[d] ?? 0) / members.length;
        }
      }
      centroids[c] = centroid;
    }
  }
  return assignments;
}

/**
 * 按聚类平均 RMS 与质心分配标签。
 *
 * @param features 块特征
 * @param assignments 聚类编号
 * @param k 聚类数
 * @returns 每个聚类编号对应的标签
 */
function labelClusters(features: readonly BlockFeature[], assignments: readonly number[], k: number): SectionLabel[] {
  const stats: { rms: number; centroid: number; low: number; count: number }[] = [];
  for (let c = 0; c < k; c += 1) {
    stats.push({ rms: 0, centroid: 0, low: 0, count: 0 });
  }
  for (let i = 0; i < features.length; i += 1) {
    const cluster = assignments[i] ?? 0;
    const entry = stats[cluster];
    if (!entry) {
      continue;
    }
    const feature = features[i];
    if (!feature) {
      continue;
    }
    entry.rms += feature.rmsDb;
    entry.centroid += feature.centroidHz;
    entry.low += feature.lowRatio;
    entry.count += 1;
  }
  const ordered = stats
    .map((entry, cluster) => ({
      cluster,
      rms: entry.count > 0 ? entry.rms / entry.count : -120,
      centroid: entry.count > 0 ? entry.centroid / entry.count : 0,
      low: entry.count > 0 ? entry.low / entry.count : 0,
    }))
    .sort((a, b) => b.rms - a.rms);
  const labels = new Array<SectionLabel>(k).fill("verse");
  ordered.forEach((entry, rank) => {
    if (rank === 0) {
      labels[entry.cluster] = "chorus";
    } else if (rank === ordered.length - 1) {
      labels[entry.cluster] = "quiet";
    } else if (entry.centroid < 2200 && entry.low > 0.25) {
      labels[entry.cluster] = "speech";
    } else {
      labels[entry.cluster] = "instrumental";
    }
  });
  return labels;
}

/**
 * 计算分段结构。
 *
 * @param channels 声道
 * @param sampleRate 采样率
 * @param options 选项
 * @returns 分段列表
 */
export function measureSections(
  channels: readonly (Float32Array | Float64Array)[],
  sampleRate: number,
  options: SectionOptions = DEFAULT_SECTION_OPTIONS,
): SectionMeasurement[] {
  const length = channels[0]?.length ?? 0;
  if (length === 0) {
    return [];
  }
  const blockSamples = Math.max(1024, Math.round(options.blockSamples));
  const features: BlockFeature[] = [];
  for (let start = 0; start < length; start += blockSamples) {
    const end = Math.min(length, start + blockSamples);
    features.push(blockFeature(channels, sampleRate, start, end));
  }
  const k = Math.max(2, Math.min(6, Math.round(options.clusterCount)));
  const assignments = kmeans(
    features.map((feature) => vectorOf(feature)),
    Math.min(k, features.length),
  );
  const effectiveK = Math.min(k, Math.max(1, features.length));
  const labels = labelClusters(features, assignments, effectiveK);
  const minBlocks = Math.max(1, Math.round(options.minSectionBlocks));

  const segments: { start: number; end: number; cluster: number }[] = [];
  for (let i = 0; i < features.length; i += 1) {
    const feature = features[i];
    if (!feature) {
      continue;
    }
    const cluster = assignments[i] ?? 0;
    const previous = segments[segments.length - 1];
    if (previous && previous.cluster === cluster) {
      previous.end = feature.end;
    } else {
      segments.push({ start: feature.start, end: feature.end, cluster });
    }
  }

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (!segment) {
      continue;
    }
    const blocks = Math.ceil((segment.end - segment.start) / blockSamples);
    if (blocks >= minBlocks || segments.length === 1) {
      continue;
    }
    if (i > 0) {
      const previous = segments[i - 1];
      if (previous) {
        previous.end = segment.end;
        segments.splice(i, 1);
        i -= 1;
      }
    } else {
      const next = segments[i + 1];
      if (next) {
        next.start = segment.start;
        segments.splice(i, 1);
        i -= 1;
      }
    }
  }

  return segments.map((segment, index) => {
    let rms = 0;
    let centroid = 0;
    let counted = 0;
    for (const feature of features) {
      if (feature.end <= segment.start || feature.start >= segment.end) {
        continue;
      }
      rms += feature.rmsDb;
      centroid += feature.centroidHz;
      counted += 1;
    }
    const averageRms = counted > 0 ? rms / counted : -120;
    const averageCentroid = counted > 0 ? centroid / counted : 0;
    return {
      index,
      startSample: segment.start,
      endSample: segment.end,
      label: labels[segment.cluster] ?? "verse",
      confidence: Math.max(0, Math.min(1, 1 - Math.abs(averageRms + 30) / 90)),
      rmsDb: Number.isFinite(averageRms) ? averageRms : -120,
      centroidHz: Number.isFinite(averageCentroid) ? averageCentroid : 0,
    };
  });
}
