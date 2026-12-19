/**
 * 产品链运行时选项构建。
 *
 * 产品链要求显式传入 sections/automation 才会执行分段自动化；本模块把
 * 参数状态与音频转换为产品链选项，供 Worker 与主线程回退共用。
 */
import { measureSections } from "../measure/sections";
import type { ParamState } from "../params/types";
import type { AutomationState } from "./automation";
import type { ProductChainOptions } from "./product-chain";

/**
 * 读取数字参数。
 *
 * @param params 参数状态
 * @param key 键
 * @param fallback 回退值
 * @returns 数字
 */
function num(params: ParamState, key: string, fallback: number): number {
  const value = params[key]?.value;
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * 读取布尔参数。
 *
 * @param params 参数状态
 * @param key 键
 * @param fallback 回退值
 * @returns 布尔
 */
function bool(params: ParamState, key: string, fallback: boolean): boolean {
  const value = params[key]?.value;
  return typeof value === "boolean" ? value : fallback;
}

/**
 * 根据参数状态补充产品链的分段自动化选项。
 *
 * - `sections.enabled` 与 `automation.enabled` 同时为真时才测量分段；
 * - 当前 UI 没有按段覆盖入口，自动化使用全局 gainDb/eqTiltDb 默认值；
 * - 参考曲匹配需要外部参考档案，未提供时保持原样（由参数消费者表标注）。
 *
 * @param params 参数状态
 * @param channels 输入声道
 * @param sampleRate 采样率
 * @param base 基础选项（信号与阶段回调）
 * @returns 产品链选项
 */
export function buildProductChainOptions(
  params: ParamState,
  channels: readonly Float32Array[],
  sampleRate: number,
  base: ProductChainOptions,
): ProductChainOptions {
  if (!bool(params, "automation.enabled", false) || !bool(params, "sections.enabled", true)) {
    return base;
  }
  if (channels.length === 0 || (channels[0]?.length ?? 0) === 0) {
    return base;
  }
  const sections = measureSections(channels, sampleRate, {
    blockSamples: Math.round(num(params, "sections.blockSamples", 240000)),
    clusterCount: Math.round(num(params, "sections.clusterCount", 3)),
    minSectionBlocks: Math.round(num(params, "sections.minSectionBlocks", 2)),
  });
  if (sections.length === 0) {
    return base;
  }
  const automation: AutomationState = { enabled: true, sections: [] };
  return { ...base, sections, automation };
}
