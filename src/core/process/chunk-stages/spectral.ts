/**
 * 分块阶段（频域）聚合出口：降噪、去混响、闭环 EQ。
 *
 * 具体实现位于 `denoise-stage.ts`、`dereverb-stage.ts`、`eq-stage.ts`，
 * 此模块保留稳定导入路径。
 */
export { DenoiseAnalyzer, DenoiseProbeStage, DenoiseStage } from "./denoise-stage";
export type { DenoiseAnalysis, DenoisePlan } from "./denoise-stage";
export { DereverbStage } from "./dereverb-stage";
export type { DereverbPlan } from "./dereverb-stage";
export { EqStage, renderBlock } from "./eq-stage";
export { sqrtHann, fftRealInto } from "../../dsp/fft";
