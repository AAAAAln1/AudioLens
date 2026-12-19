/**
 * 分段自动化（Phase 13）：按段施加增益与 EQ 倾斜，段边界线性平滑。
 */
import type { SectionMeasurement } from "../measure/sections";
import { AudioLensError } from "../errors";

/** 单段覆盖。 */
export interface AutomationSectionOverride {
  /** 段索引。 */
  readonly sectionId: number;
  /** 增益 dB。 */
  readonly gainDb: number;
  /** EQ 倾斜 dB。 */
  readonly eqTiltDb: number;
}

/** 自动化状态。 */
export interface AutomationState {
  /** 启用。 */
  readonly enabled: boolean;
  /** 段覆盖列表。 */
  readonly sections: readonly AutomationSectionOverride[];
}

/** 默认值。 */
export interface AutomationDefaults {
  /** 默认增益 dB。 */
  readonly gainDb: number;
  /** 默认 EQ 倾斜 dB。 */
  readonly eqTiltDb: number;
  /** 平滑长度（采样点）。 */
  readonly smoothingSamples: number;
}

/** 结果。 */
export interface AutomationResult {
  /** 输出。 */
  readonly samples: Float32Array[];
  /** 警告。 */
  readonly warnings: string[];
  /** 每段实际参数。 */
  readonly appliedSections: {
    readonly sectionId: number;
    readonly startSample: number;
    readonly endSample: number;
    readonly gainDb: number;
    readonly eqTiltDb: number;
  }[];
  /** 边界最大阶跃 dB。 */
  readonly maxBoundaryStepDb: number;
}

/**
 * 应用分段自动化。
 *
 * @param channels 输入声道（不修改）
 * @param sections 分段
 * @param state 自动化状态
 * @param defaults 默认值
 * @param signal 中止信号
 * @returns 结果
 * @throws AudioLensError 中止
 */
export function applyAutomation(
  channels: readonly Float32Array[],
  sections: readonly SectionMeasurement[],
  state: AutomationState,
  defaults: AutomationDefaults,
  signal?: AbortSignal,
): AutomationResult {
  if (!state.enabled || channels.length === 0 || sections.length === 0) {
    return {
      samples: channels.map((channel) => channel.slice()),
      warnings: [],
      appliedSections: [],
      maxBoundaryStepDb: 0,
    };
  }
  const length = channels[0]?.length ?? 0;
  const gainCurve = new Float64Array(length);
  const tiltCurve = new Float64Array(length);
  const defaultGain = Math.max(-12, Math.min(12, defaults.gainDb));
  const defaultTilt = Math.max(-6, Math.min(6, defaults.eqTiltDb));
  const overrides = new Map<number, AutomationSectionOverride>();
  for (const override of state.sections) {
    overrides.set(override.sectionId, override);
  }
  const appliedSections: AutomationResult["appliedSections"][number][] = [];
  for (const section of sections) {
    const override = overrides.get(section.index);
    const gain = Math.max(-12, Math.min(12, override?.gainDb ?? defaultGain));
    const tilt = Math.max(-6, Math.min(6, override?.eqTiltDb ?? defaultTilt));
    appliedSections.push({
      sectionId: section.index,
      startSample: section.startSample,
      endSample: section.endSample,
      gainDb: gain,
      eqTiltDb: tilt,
    });
    const start = Math.max(0, section.startSample);
    const end = Math.min(length, section.endSample);
    for (let i = start; i < end; i += 1) {
      gainCurve[i] = gain;
      tiltCurve[i] = tilt;
    }
  }
  const smoothing = Math.max(0, Math.min(4800, Math.round(defaults.smoothingSamples)));
  if (smoothing > 1) {
    const smooth = (curve: Float64Array): void => {
      let sum = 0;
      for (let i = 0; i < Math.min(smoothing, length); i += 1) {
        sum += curve[i] ?? 0;
      }
      const window = Math.min(smoothing, length);
      for (let i = 0; i < length; i += 1) {
        const addIndex = i + window - 1;
        if (addIndex < length) {
          sum += curve[addIndex] ?? 0;
        }
        const removeIndex = i - 1;
        if (removeIndex >= 0) {
          sum -= curve[removeIndex] ?? 0;
        }
        curve[i] = sum / Math.max(1, window);
      }
    };
    smooth(gainCurve);
    smooth(tiltCurve);
  }
  let maxStep = 0;
  for (let i = 1; i < length; i += 1) {
    maxStep = Math.max(maxStep, Math.abs((gainCurve[i] ?? 0) - (gainCurve[i - 1] ?? 0)));
  }
  const warnings: string[] = [];
  if (maxStep > 0.5) {
    warnings.push("AUTOMATION_STEP_EXCEEDED");
  }
  const alpha = 1 - Math.exp((-2 * Math.PI * 1200) / 48000);
  const samples = channels.map((channel) => {
    const output = new Float32Array(length);
    let low = 0;
    for (let i = 0; i < length; i += 1) {
      if ((i & 8191) === 0 && signal?.aborted) {
        throw new AudioLensError("PROCESS_ABORTED", "处理已中止");
      }
      const value = channel[i] ?? 0;
      low += alpha * (value - low);
      const high = value - low;
      const tilt = tiltCurve[i] ?? 0;
      const lowGain = Math.pow(10, -tilt / 2 / 20);
      const highGain = Math.pow(10, tilt / 2 / 20);
      const gain = Math.pow(10, (gainCurve[i] ?? 0) / 20);
      output[i] = (low * lowGain + high * highGain) * gain;
    }
    return output;
  });
  return { samples, warnings, appliedSections, maxBoundaryStepDb: maxStep };
}
