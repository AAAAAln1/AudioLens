/**
 * 产品链基础计划：由参数与处理前测量生成静态计划骨架（不含两遍统计）。
 */
import type { AudioInput } from "../audio/AudioSource";
import type { BiquadCoefficients } from "../dsp/biquad";
import type { SectionMeasurement } from "../measure/sections";
import type { MeasurementResult } from "../measure/types";
import type { ParamState } from "../params/types";
import type { AutomationState } from "./automation";
import type { DynamicEqBandSettings } from "./dynamic-eq";
import type { DynamicsSettings } from "./dynamics";
import type { DeEsserSettings } from "./de-esser";
import type { SaturationSettings } from "./saturation";
import type { StereoWidthSettings } from "./stereo-width";
import type { TransientSettings } from "./transient";
import type { AutomationPlan, DeclipPlan } from "./chunk-stages/linear";
import type { DenoisePlan, DereverbPlan } from "./chunk-stages/spectral";
import type { StaticOp } from "./chunk-stages/level";
import type { LinkedEnvelope } from "./loudness-policy";
import type { PassOptions } from "./product-pass";
import type { LevelReplay } from "./level-replay";
import type { ReferenceProfile } from "./reference-match";
import { array, bool, dynamicEqBands, eqSettings, filterSections, num, text } from "./product-chain-helpers";

/** 产品链计划。 */
export interface ProductPlan {
  readonly envelope?: LinkedEnvelope;
  /** 预增益。 */
  readonly preGain: number;
  /** 每声道输入均值。 */
  readonly dcMean: number[];
  /** 自动化计划。 */
  readonly automation: AutomationPlan | null;
  /** Declip 计划。 */
  readonly declip: DeclipPlan | null;
  /** 是否去点击。 */
  readonly deClick: boolean;
  /** 去哼声开关。 */
  readonly hum: { readonly hum50: boolean; readonly hum60: boolean };
  /** 降噪计划。 */
  readonly denoise: DenoisePlan | null;
  /** 去混响计划。 */
  readonly dereverb: DereverbPlan | null;
  /** 滤波级联。 */
  readonly filters: BiquadCoefficients[];
  /** 低频单声道化分频点。 */
  readonly monoBelow: number | null;
  /** 动态 EQ band。 */
  readonly dynamicEq: DynamicEqBandSettings[] | null;
  /** EQ 每 bin 增益。 */
  readonly eqGain: Float64Array | null;
  /** EQ FFT 长度。 */
  readonly eqFftSize: 2048 | 4096 | 8192;
  /** 去齿音设置。 */
  readonly deEsser: DeEsserSettings | null;
  /** 瞬态整形。 */
  readonly transient: { readonly settings: TransientSettings; readonly scale: number } | null;
  /** 饱和。 */
  readonly saturation: { readonly settings: SaturationSettings; readonly scale: number } | null;
  /** 多段压缩。 */
  readonly dynamics13: { readonly settings: DynamicsSettings; readonly scale: number } | null;
  /** 向上压缩。 */
  readonly dynamics14: { readonly settings: DynamicsSettings; readonly scale: number } | null;
  /** 立体声宽度。 */
  readonly stereo: { readonly settings: StereoWidthSettings; readonly correlationBefore: number } | null;
  /** 响度操作。 */
  readonly loudnessOps: StaticOp[];
  /** 峰值操作。 */
  readonly peakOps: StaticOp[];
  /** 计划级警告（响度/峰值）。 */
  readonly warnings: string[];
  /** 执行遍数。 */
  readonly passes: number;
  /** 降噪预分析（仅规划期内部使用）。 */
  readonly denoiseAnalysis?: DenoiseAnalysisHolder | null;
}

/** 降噪预分析占位（与 DenoiseAnalysis 结构一致，避免循环依赖）。 */
export type DenoiseAnalysisHolder = import("./chunk-stages/spectral").DenoiseAnalysis;

/** 规划输入。 */
export interface PlanInput {
  /** 音频输入。 */
  readonly input: AudioInput;
  /** 采样率。 */
  readonly sampleRate: number;
  /** 参数。 */
  readonly params: ParamState;
  /** 处理前测量。 */
  readonly metricsBefore: MeasurementResult;
  /** 分段。 */
  readonly sections?: readonly SectionMeasurement[];
  /** 自动化状态。 */
  readonly automation?: AutomationState;
  /** 参考档案。 */
  readonly reference?: ReferenceProfile;
  /** 中止信号。 */
  readonly signal?: AbortSignal;
  /** 块大小。 */
  readonly chunkSamples?: number;
  /** 进度回调。 */
  readonly onProgress?: (info: { stageName: string; completedStages: number; totalStages: number }) => void;
  /** 是否在峰值收敛遍收集渲染输出（整段模式可省去最后一遍渲染）。 */
  readonly collectOutput?: boolean;
  /** 独占 Worker 内可复用的电平段输入。 */
  readonly replay?: LevelReplay;
  /** 渲染进度只上报一次，不随收敛轮次重复。 */
  readonly renderProgress?: Pick<PassOptions, "onStage" | "onChunk">;
  /** 收集阶段警告（仅 collectOutput 的收敛遍使用）。 */
  readonly stageWarnings?: Map<string, string[]>;
}

/**
 * 创建基础计划（不含两遍统计）。
 *
 * @param input 规划输入
 * @returns 基础计划
 */
export function basePlan(input: PlanInput): ProductPlan {
  const { params, metricsBefore, sampleRate } = input;
  const peak = metricsBefore.peakDb <= -120 ? 0 : Math.pow(10, metricsBefore.peakDb / 20);
  const preGain = peak > 0 ? Math.pow(10, -3 / 20) / peak : 1;
  const dcMean = [metricsBefore.dcOffset.left, metricsBefore.dcOffset.right];
  const automation: AutomationPlan | null =
    input.automation && input.automation.enabled && input.sections && input.sections.length > 0
      ? {
          enabled: true,
          sections: input.sections,
          state: input.automation,
          defaultGainDb: num(params, "automation.gainDb", 0),
          defaultTiltDb: num(params, "automation.eqTiltDb", 0),
          smoothingSamples: Math.round(num(params, "automation.smoothingSamples", 480)),
        }
      : null;
  const declip: DeclipPlan | null = bool(params, "peak.declip", true)
    ? {
        mode: text(params, "declip.mode", "cubic") === "ar" ? "ar" : "cubic",
        maxRun: Math.round(num(params, "declip.maxRun", 64)),
        arOrder: Math.round(num(params, "declip.arOrder", 8)),
        blend: num(params, "declip.blend", 1),
        clippingLevel: num(params, "diagnosis.clippingLevel", 0.9985),
      }
    : null;
  const autoRepair = bool(params, "filter.autoRepair", true);
  const hum50 = autoRepair && metricsBefore.repair.hum50Db > 12;
  const hum60 = autoRepair && metricsBefore.repair.hum60Db > 12;
  const denoise: DenoisePlan | null = bool(params, "denoise.enabled", false)
    ? {
        mode: text(params, "denoise.mode", "spectral") === "wiener" ? "wiener" : "spectral",
        oversubtraction: num(params, "denoise.oversubtraction", 1.5),
        floorDb: num(params, "denoise.floorDb", -12),
        maxReductionDb: num(params, "denoise.maxReductionDb", 12),
        noisePercentile: Math.round(num(params, "denoise.noisePercentile", 10)),
        analysis: null,
      }
    : null;
  const dereverb: DereverbPlan | null = bool(params, "dereverb.enabled", false)
    ? {
        enabled: true,
        maxReductionDb: num(params, "dereverb.maxReductionDb", 6),
        decayBias: num(params, "dereverb.decayBias", 0.5),
        earlyPreserveSamples: Math.round(num(params, "dereverb.earlyPreserveSamples", 960)),
        mode: text(params, "dereverb.mode", "spectral") === "coherence" ? "coherence" : "spectral",
      }
    : null;
  const filters = filterSections(params, sampleRate);
  const monoBelow = bool(params, "filter.monoBelowEnabled", false) ? num(params, "filter.monoBelowHz", 150) : null;
  const dynamicEq = bool(params, "dynamicEq.enabled", false) ? dynamicEqBands(params) : null;
  const eq = eqSettings(params, null);
  const deEsser: DeEsserSettings | null = bool(params, "deEsser.enabled", false)
    ? {
        enabled: true,
        frequencyHz: num(params, "deEsser.frequencyHz", 6500),
        q: num(params, "deEsser.q", 1),
        thresholdDb: num(params, "deEsser.thresholdDb", -28),
        rangeDb: num(params, "deEsser.rangeDb", -4),
        attackSamples: Math.round(num(params, "deEsser.attackSamples", 96)),
        releaseSamples: Math.round(num(params, "deEsser.releaseSamples", 4800)),
        mode: text(params, "deEsser.mode", "split") === "sidechain" ? "sidechain" : "split",
      }
    : null;
  const transient: TransientSettings | null = bool(params, "transient.enabled", false)
    ? {
        enabled: true,
        attackDb: num(params, "transient.attackDb", 0),
        sustainDb: num(params, "transient.sustainDb", 0),
        sensitivity: num(params, "transient.sensitivity", 0.5),
        fastSamples: Math.round(num(params, "transient.fastSamples", 48)),
        slowSamples: Math.round(num(params, "transient.slowSamples", 960)),
      }
    : null;
  const oversamplingRaw = Number(text(params, "saturation.oversampling", "2"));
  const saturation: SaturationSettings | null = bool(params, "saturation.enabled", false)
    ? {
        enabled: true,
        type: (() => {
          const value = text(params, "saturation.type", "tanh");
          return value === "tube" || value === "tape" ? value : "tanh";
        })(),
        driveDb: num(params, "saturation.driveDb", 3),
        mix: num(params, "saturation.mix", 0.2),
        oversampling: oversamplingRaw === 4 ? 4 : oversamplingRaw === 1 ? 1 : 2,
      }
    : null;
  const dynamicsEnabled = bool(params, "dynamics.enabled", true);
  const dynamics: DynamicsSettings = {
    enabled: dynamicsEnabled,
    thresholdDb: num(params, "dynamics.thresholdDb", -30),
    maxBoostDb: num(params, "dynamics.maxBoostDb", 4),
    ratio: num(params, "dynamics.ratio", 2),
    attackSamples: Math.round(num(params, "dynamics.attackSamples", 480)),
    releaseSamples: Math.round(num(params, "dynamics.releaseSamples", 9600)),
    bandCount: text(params, "dynamics.bandCount", "4") === "1" ? 1 : 4,
    crossoverHz: array(params, "dynamics.crossoverHz"),
    lookaheadSamples: Math.round(num(params, "dynamics.lookaheadSamples", 0)),
    stereoLink: bool(params, "dynamics.stereoLink", true),
  };
  const upward: DynamicsSettings = {
    enabled: dynamicsEnabled,
    thresholdDb: num(params, "dynamics.thresholdDb", -30) - 6,
    maxBoostDb: num(params, "dynamics.maxBoostDb", 4) * 0.5,
    ratio: Math.max(1, num(params, "dynamics.ratio", 2) * 0.5),
    attackSamples: Math.round(num(params, "dynamics.attackSamples", 480) * 2),
    releaseSamples: Math.round(num(params, "dynamics.releaseSamples", 9600) * 2),
    bandCount: 1,
    crossoverHz: [],
    lookaheadSamples: Math.round(num(params, "dynamics.lookaheadSamples", 0)),
    stereoLink: bool(params, "dynamics.stereoLink", true),
  };
  const stereo: StereoWidthSettings | null = bool(params, "stereo.enabled", false)
    ? {
        enabled: true,
        widthPercent: num(params, "stereo.width", 100),
        monoBelowHz: num(params, "stereo.monoBelowHz", 120),
        lowWidthPercent: num(params, "stereo.lowWidth", 100),
        midWidthPercent: num(params, "stereo.midWidth", 100),
        highWidthPercent: num(params, "stereo.highWidth", 100),
        correlationGuard: bool(params, "stereo.correlationGuard", true),
      }
    : null;
  return {
    preGain,
    dcMean,
    automation,
    declip,
    deClick: autoRepair && metricsBefore.repair.clicks.count > 0,
    hum: { hum50, hum60 },
    denoise,
    dereverb,
    filters,
    monoBelow,
    dynamicEq,
    eqGain: null,
    eqFftSize: eq.fftSize,
    deEsser,
    transient: transient ? { settings: transient, scale: 1 } : null,
    saturation: saturation ? { settings: saturation, scale: 1 } : null,
    dynamics13: dynamicsEnabled ? { settings: dynamics, scale: 1 } : null,
    // 第二级为 1:1 且没有增益时使用同一位置的直通阶段。
    dynamics14: dynamicsEnabled && upward.ratio > 1 && upward.maxBoostDb > 0 ? { settings: upward, scale: 1 } : null,
    stereo: stereo ? { settings: stereo, correlationBefore: metricsBefore.correlation } : null,
    loudnessOps: [],
    peakOps: [],
    warnings: [],
    passes: 0,
    denoiseAnalysis: null,
  };
}
