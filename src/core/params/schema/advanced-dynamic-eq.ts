/**
 * 动态 EQ 六个 band 的参数定义（Phase 13）。
 *
 * 从 advanced.ts 拆出，保持单文件行数受控。
 */
import type { ParamDefinition } from "../types";

/** 动态 EQ band 默认中心频率。 */
const BAND_FREQUENCIES = [250, 900, 3500, 6500, 9000, 14000] as const;

/**
 * 构造单个动态 EQ band 的 8 个参数。
 *
 * @param band 1–6
 * @returns 参数定义列表
 */
function dynamicEqBand(band: number): ParamDefinition[] {
  const prefix = `dynamicEq.band${band}`;
  const frequency = BAND_FREQUENCIES[band - 1] ?? 1000;
  return [
    {
      key: `${prefix}.frequencyHz`,
      module: "dynamicEq",
      label: `动态 EQ ${band} 中心频率`,
      type: "number",
      min: 20,
      max: 20000,
      step: 1,
      default: frequency,
      unit: "Hz",
      tier: 2,
      hint: "该 band 的动态检测中心",
      impact: "决定被动态处理的频段",
    },
    {
      key: `${prefix}.q`,
      module: "dynamicEq",
      label: `动态 EQ ${band} Q`,
      type: "number",
      min: 0.3,
      max: 10,
      step: 0.1,
      default: 1.0,
      unit: "—",
      tier: 3,
      hint: "band 带宽",
      impact: "越高作用越窄",
    },
    {
      key: `${prefix}.thresholdDb`,
      module: "dynamicEq",
      label: `动态 EQ ${band} 阈值`,
      type: "number",
      min: -60,
      max: 0,
      step: 1,
      default: -30,
      unit: "dB",
      tier: 3,
      hint: "超过该电平开始衰减",
      impact: "越低越容易触发",
    },
    {
      key: `${prefix}.ratio`,
      module: "dynamicEq",
      label: `动态 EQ ${band} 压缩比`,
      type: "number",
      min: 1,
      max: 6,
      step: 0.1,
      default: 2,
      unit: ":1",
      tier: 3,
      hint: "超过阈值后的衰减比例",
      impact: "越大压制越强",
    },
    {
      key: `${prefix}.rangeDb`,
      module: "dynamicEq",
      label: `动态 EQ ${band} 最大衰减`,
      type: "number",
      min: -12,
      max: 0,
      step: 0.5,
      default: -6,
      unit: "dB",
      tier: 3,
      hint: "该 band 允许的最大衰减量",
      impact: "限制过度处理",
    },
    {
      key: `${prefix}.attackSamples`,
      module: "dynamicEq",
      label: `动态 EQ ${band} 启动`,
      type: "number",
      min: 1,
      max: 4800,
      step: 1,
      default: 480,
      unit: "samples",
      tier: 3,
      hint: "包络启动时间",
      impact: "越短越灵敏",
    },
    {
      key: `${prefix}.releaseSamples`,
      module: "dynamicEq",
      label: `动态 EQ ${band} 释放`,
      type: "number",
      min: 1,
      max: 96000,
      step: 1,
      default: 9600,
      unit: "samples",
      tier: 3,
      hint: "包络释放时间",
      impact: "越长越平滑",
    },
    {
      key: `${prefix}.sidechainHz`,
      module: "dynamicEq",
      label: `动态 EQ ${band} 侧链频率`,
      type: "number",
      min: 20,
      max: 20000,
      step: 1,
      default: frequency,
      unit: "Hz",
      tier: 3,
      hint: "触发检测所用频率",
      impact: "默认与中心频率一致",
    },
  ];
}

/** 全部 6 个 band 的参数定义（按 band 顺序展开）。 */
export const DYNAMIC_EQ_BAND_PARAMS: readonly ParamDefinition[] = [
  ...dynamicEqBand(1),
  ...dynamicEqBand(2),
  ...dynamicEqBand(3),
  ...dynamicEqBand(4),
  ...dynamicEqBand(5),
  ...dynamicEqBand(6),
];
