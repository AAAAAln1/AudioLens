/**
 * 分块阶段（动态与色彩）聚合出口：动态 EQ、De-esser、瞬态、饱和、压缩、立体声宽度。
 *
 * 具体实现位于 `dynamic-eq-stage.ts`、`color-stages.ts`、`compressor-stage.ts`、
 * `stereo-stage.ts`，此模块保留稳定导入路径。
 */
export { DynamicEqStage } from "./dynamic-eq-stage";
export { DeEsserStage, SaturationStage, TransientStage } from "./color-stages";
export { CompressorStage } from "./compressor-stage";
export { StereoWidthStage } from "./stereo-stage";
