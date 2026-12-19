/**
 * 音频来源抽象：整段驻留（MemoryAudioSource）与按需解码（StreamingAudioSource）。
 *
 * 容量判定只决定使用哪种来源；两者对处理链暴露完全相同的 `read()` 语义，
 * 返回的新数组不与内部缓存共享，调用方可安全修改。
 */

/** 音频来源元信息。 */
export interface AudioSourceMeta {
  /** 采样率。 */
  readonly sampleRate: number;
  /** 声道数（1–2）。 */
  readonly channels: number;
  /** 每声道采样点数。 */
  readonly totalSamples: number;
  /** 展示名（文件名或样片名）。 */
  readonly name: string;
}

/** 音频来源。 */
export interface AudioSource {
  /** 元信息。 */
  readonly meta: AudioSourceMeta;
  /**
   * 读取采样区间；实际返回长度可能短于请求。
   *
   * @param startSample 起始采样（每声道）
   * @param count 请求采样数
   * @returns 每声道新数组
   */
  read(startSample: number, count: number): Promise<Float32Array[]>;
  /** 释放内部缓存。 */
  dispose(): void;
}

/** 整段驻留来源。 */
export class MemoryAudioSource implements AudioSource {
  /** 元信息。 */
  readonly meta: AudioSourceMeta;
  private samples: Float32Array[] | null;

  /**
   * @param samples 声道数据（所有权转移，不再被外部修改）
   * @param sampleRate 采样率
   * @param name 展示名
   */
  constructor(samples: Float32Array[], sampleRate: number, name: string) {
    this.samples = samples;
    this.meta = {
      sampleRate,
      channels: samples.length,
      totalSamples: samples[0]?.length ?? 0,
      name,
    };
  }

  /**
   * 读取区间（复制，避免外部修改内部缓冲）。
   *
   * @param startSample 起始采样
   * @param count 采样数
   * @returns 每声道新数组
   */
  async read(startSample: number, count: number): Promise<Float32Array[]> {
    const samples = this.samples;
    if (!samples) {
      return [];
    }
    const total = this.meta.totalSamples;
    const start = Math.max(0, Math.min(total, Math.round(startSample)));
    const length = Math.max(0, Math.min(total - start, Math.round(count)));
    return samples.map((channel) => channel.slice(start, start + length));
  }

  /**
   * 暴露只读视图（同进程内可视化/播放可零拷贝使用）。
   *
   * @returns 声道视图；已释放时为 null
   */
  peek(): readonly Float32Array[] | null {
    return this.samples;
  }

  /**
   * 释放引用。
   */
  dispose(): void {
    this.samples = null;
  }
}

/** 可切片字节源（File / Blob）。 */
export interface BlobRangeSource {
  /** 字节数。 */
  readonly size: number;
  /**
   * 截取区间。
   *
   * @param start 起始字节
   * @param end 结束字节
   * @returns 子 Blob
   */
  slice(start: number, end: number): Blob;
}

/**
 * 判断值是否为 AudioSource。
 *
 * @param value 任意值
 * @returns 是否为 AudioSource
 */
export function isAudioSource(value: unknown): value is AudioSource {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<AudioSource>;
  return typeof candidate.read === "function" && typeof candidate.meta === "object" && candidate.meta !== null;
}

/** 声道数组或 AudioSource。 */
export type AudioInput = readonly Float32Array[] | AudioSource;

/**
 * 读取任意音频输入的区间。
 *
 * @param input 声道数组或来源
 * @param startSample 起始采样
 * @param count 采样数
 * @returns 每声道数组
 */
export async function readAudioInput(input: AudioInput, startSample: number, count: number): Promise<Float32Array[]> {
  if (isAudioSource(input)) {
    return input.read(startSample, count);
  }
  const total = input[0]?.length ?? 0;
  const start = Math.max(0, Math.min(total, Math.round(startSample)));
  const length = Math.max(0, Math.min(total - start, Math.round(count)));
  return input.map((channel) => channel.slice(start, start + length));
}

/**
 * 生成音频输入的元信息。
 *
 * @param input 声道数组或来源
 * @param sampleRate 采样率（数组输入时使用）
 * @param name 名称
 * @returns 元信息
 */
export function describeAudioInput(input: AudioInput, sampleRate: number, name = "audio"): AudioSourceMeta {
  if (isAudioSource(input)) {
    return input.meta;
  }
  return {
    sampleRate,
    channels: input.length,
    totalSamples: input[0]?.length ?? 0,
    name,
  };
}
