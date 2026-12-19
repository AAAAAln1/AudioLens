/**
 * 测量结果类型。
 *
 * 所有字段必须为有限数值；无法计算时 dB 字段使用 -120，计数与比例字段使用 0。
 */

/** 单频段测量。 */
export interface BandMeasurement {
  /** 段索引 0–16。 */
  readonly index: number;
  /** 下边界 Hz。 */
  readonly lowHz: number;
  /** 上边界 Hz。 */
  readonly highHz: number;
  /** 相对总能量 dB。 */
  readonly energyDb: number;
  /** 按参考曲线均值对齐后的偏差 dB。 */
  readonly deviationDb: number;
}

/** 共振峰。 */
export interface ResonanceMeasurement {
  /** 频率 Hz。 */
  readonly frequencyHz: number;
  /** 相对区间中值的增益 dB。 */
  readonly gainDb: number;
  /** Q 值。 */
  readonly q: number;
}

/** 削波测量。 */
export interface ClippingMeasurement {
  /** 削波样本总数（所有声道）。 */
  readonly count: number;
  /** 最长连续削波长度。 */
  readonly longestRun: number;
  /** 削波样本占比（0–1）。 */
  readonly ratio: number;
}

/** DC 偏移测量。 */
export interface DcOffsetMeasurement {
  /** 左声道均值。 */
  readonly left: number;
  /** 右声道均值；单声道为 0。 */
  readonly right: number;
  /** 两声道绝对值的最大值。 */
  readonly maxAbs: number;
}

/** 演奏性测量。 */
export interface PerformanceMeasurement {
  /** onset 数量。 */
  readonly onsetCount: number;
  /** 相邻 onset 间隔变异系数；间隔少于 4 个时为 1。 */
  readonly intervalCv: number;
  /** 8 段 RMS 能量范围 dB。 */
  readonly sectionEnergyRangeDb: number;
  /** 规整节拍标记。 */
  readonly regularityFlag: boolean;
}

/** 点击类事件（爆音/掉音）。 */
export interface EventMeasurement {
  /** 数量。 */
  readonly count: number;
  /** 采样点位置（前 64 个）。 */
  readonly positions: readonly number[];
}

/** 修复诊断测量（Phase 13）。 */
export interface RepairDiagnostics {
  /** 噪声底 dBFS。 */
  readonly noiseFloorDb: number;
  /** 信噪比 dB。 */
  readonly snrDb: number;
  /** 50Hz 哼声突出度 dB。 */
  readonly hum50Db: number;
  /** 60Hz 哼声突出度 dB。 */
  readonly hum60Db: number;
  /** 爆音。 */
  readonly clicks: EventMeasurement;
  /** 掉音。 */
  readonly dropouts: EventMeasurement;
  /** 混响能量比 0–1。 */
  readonly reverbRatio: number;
  /** 齿音能量比 0–1。 */
  readonly sibilanceRatio: number;
  /** 爆破音数量。 */
  readonly plosiveCount: number;
}

/** 单频段立体声测量。 */
export interface StereoBandEntry {
  /** 相关系数。 */
  readonly correlation: number;
  /** S/M 能量比 dB。 */
  readonly widthDb: number;
  /** 单声道折叠损失 dB。 */
  readonly monoLossDb: number;
  /** 相位风险。 */
  readonly phaseRisk: boolean;
}

/** 三段立体声测量。 */
export interface StereoBandMeasurement {
  /** 低频段（<200Hz）。 */
  readonly low: StereoBandEntry;
  /** 中频段（200–4000Hz）。 */
  readonly mid: StereoBandEntry;
  /** 高频段（>4000Hz）。 */
  readonly high: StereoBandEntry;
  /** 整体单声道折叠损失 dB。 */
  readonly monoLossDb: number;
}

/** 完整测量结果。 */
export interface MeasurementResult {
  /** Schema 版本。 */
  readonly schemaVersion: 1;
  /** 采样率。 */
  readonly sampleRate: number;
  /** 声道数。 */
  readonly channels: number;
  /** 每声道采样点数。 */
  readonly samplesPerChannel: number;
  /** 峰值 dBFS。 */
  readonly peakDb: number;
  /** RMS dBFS。 */
  readonly rmsDb: number;
  /** 峰值因数 dB。 */
  readonly crestDb: number;
  /** 积分响度 LUFS。 */
  readonly lufs: number;
  /** 响度范围 LU。 */
  readonly lra: number;
  /** 真峰值 dBTP。 */
  readonly truePeakDbtp: number;
  /** 削波。 */
  readonly clipping: ClippingMeasurement;
  /** DC 偏移。 */
  readonly dcOffset: DcOffsetMeasurement;
  /** L/R 相关系数。 */
  readonly correlation: number;
  /** Side/Mid 能量比 dB。 */
  readonly sideMidDb: number;
  /** 静音比例 0–1。 */
  readonly silenceRatio: number;
  /** 17 段。 */
  readonly bands: BandMeasurement[];
  /** 低中频堆积 dB。 */
  readonly mudDb: number;
  /** 高频刺耳 dB。 */
  readonly harshDb: number;
  /** 低频空缺 dB。 */
  readonly lowNullDb: number;
  /** 高频上限 Hz。 */
  readonly hfCutoffHz: number;
  /** 共振列表。 */
  readonly resonances: ResonanceMeasurement[];
  /** 演奏性。 */
  readonly performance: PerformanceMeasurement;
  /** 修复诊断。 */
  readonly repair: RepairDiagnostics;
  /** 三段立体声。 */
  readonly stereoBand: StereoBandMeasurement;
}

/** 频谱相关测量。 */
export interface SpectrumMeasurement {
  /** 17 段。 */
  readonly bands: BandMeasurement[];
  /** Mud dB。 */
  readonly mudDb: number;
  /** Harsh dB。 */
  readonly harshDb: number;
  /** 低频空缺 dB。 */
  readonly lowNullDb: number;
  /** 高频上限 Hz。 */
  readonly hfCutoffHz: number;
  /** 共振列表。 */
  readonly resonances: ResonanceMeasurement[];
}
