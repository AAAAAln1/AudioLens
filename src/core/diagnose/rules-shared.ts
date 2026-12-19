/**
 * 诊断规则共享工具：发现项构造、修复诊断回退与参考曲线距离。
 */
import type { MeasurementResult } from "../measure/types";
import { MESSAGE_KEYS } from "./messageKeys";
import type { DiagnosisCode, DiagnosisFinding, DiagnosisSeverity, Repairability } from "./types";

/** 规则函数类型。 */
export type DiagnosisRule = (measurement: MeasurementResult) => DiagnosisFinding | null;

/**
 * 构造发现项。
 *
 * @param code 诊断码
 * @param severity 严重度
 * @param repairability 可修性
 * @param metricName 指标名
 * @param measuredValue 实测值
 * @param threshold 阈值
 * @param unit 单位
 * @param suggestedOrder 处理顺序
 * @returns 发现项
 */
export function finding(
  code: DiagnosisCode,
  severity: DiagnosisSeverity,
  repairability: Repairability,
  metricName: string,
  measuredValue: number,
  threshold: number,
  unit: string,
  suggestedOrder: number,
): DiagnosisFinding {
  return {
    code,
    severity,
    repairability,
    metricName,
    measuredValue,
    threshold,
    unit,
    messageKey: MESSAGE_KEYS[code].title,
    suggestedOrder,
  };
}

/** 修复诊断默认值：兼容旧测量对象。 */
const EMPTY_REPAIR = {
  noiseFloorDb: -120,
  snrDb: 60,
  hum50Db: 0,
  hum60Db: 0,
  clicks: { count: 0, positions: [] as readonly number[] },
  dropouts: { count: 0, positions: [] as readonly number[] },
  reverbRatio: 0,
  sibilanceRatio: 0,
  plosiveCount: 0,
} as const;

/**
 * 读取修复诊断，缺失时使用默认值。
 *
 * @param measurement 测量结果
 * @returns 修复诊断
 */
export function repairOf(measurement: MeasurementResult) {
  return measurement.repair ?? EMPTY_REPAIR;
}

/**
 * 参考曲线距离：17 段偏差的均方根。
 *
 * @param measurement 测量结果
 * @returns 距离 dB
 */
export function referenceDistance(measurement: MeasurementResult): number {
  let sum = 0;
  for (const band of measurement.bands) {
    sum += band.deviationDb * band.deviationDb;
  }
  return measurement.bands.length > 0 ? Math.sqrt(sum / measurement.bands.length) : 0;
}
