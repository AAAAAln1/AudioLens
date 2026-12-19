/**
 * 双路播放器的最小 Web Audio 接口与类型。
 *
 * 只声明播放器实际使用的方法，便于测试注入假实现。
 */

/** AudioParam 最小接口。 */
export interface AudioParamLike {
  /** 当前值。 */
  value: number;
  /**
   * 在指定时间设值。
   *
   * @param value 值
   * @param time 时间
   */
  setValueAtTime(value: number, time: number): void;
  /**
   * 线性渐变到指定值。
   *
   * @param value 值
   * @param time 结束时间
   */
  linearRampToValueAtTime(value: number, time: number): void;
  /**
   * 取消已调度事件。
   *
   * @param time 时间
   */
  cancelScheduledValues(time: number): void;
}

/** 音频节点最小接口。 */
export interface AudioNodeLike {
  /**
   * 连接目标。
   *
   * @param destination 目标
   */
  connect(destination: AudioNodeLike): void;
  /** 断开连接。 */
  disconnect(): void;
}

/** 增益节点最小接口。 */
export interface GainNodeLike extends AudioNodeLike {
  /** 增益参数。 */
  gain: AudioParamLike;
}

/** 音频缓冲最小接口。 */
export interface AudioBufferLike {
  /** 帧数。 */
  length: number;
  /** 采样率。 */
  sampleRate: number;
  /** 声道数。 */
  numberOfChannels: number;
  /** 时长（秒）。 */
  duration: number;
  /**
   * 读取声道数据。
   *
   * @param channel 声道索引
   * @returns 采样
   */
  getChannelData(channel: number): Float32Array;
}

/** 音源节点最小接口。 */
export interface AudioBufferSourceLike extends AudioNodeLike {
  /** 绑定的缓冲。 */
  buffer: AudioBufferLike | null;
  /** 播放速率（可选）。 */
  playbackRate?: { value: number };
  /**
   * 启动。
   *
   * @param when 起始时间
   * @param offset 起始偏移（秒）
   */
  start(when?: number, offset?: number): void;
  /**
   * 停止。
   *
   * @param when 停止时间
   */
  stop(when?: number): void;
  /** 播放结束回调。 */
  onended: (() => void) | null;
}

/** AudioContext 最小接口。 */
export interface AudioContextLike {
  /** 当前时间（秒）。 */
  currentTime: number;
  /** 采样率。 */
  sampleRate: number;
  /** 输出目标。 */
  destination: AudioNodeLike;
  /** 创建增益节点。 */
  createGain(): GainNodeLike;
  /** 创建音源节点。 */
  createBufferSource(): AudioBufferSourceLike;
  /**
   * 创建缓冲。
   *
   * @param channels 声道数
   * @param length 帧数
   * @param sampleRate 采样率
   * @returns 缓冲
   */
  createBuffer(channels: number, length: number, sampleRate: number): AudioBufferLike;
  /** 恢复上下文（浏览器自动播放策略，可选）。 */
  resume?(): Promise<void>;
  /** 关闭上下文（可选）。 */
  close?(): Promise<void>;
}

/** AudioContext 工厂。 */
export type AudioContextFactory = () => AudioContextLike;

/** 轨道标识。 */
export type TrackId = "A" | "B";
