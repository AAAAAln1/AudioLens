/**
 * 输出模块参数定义。
 */
import type { ParamDefinition } from "../types";

/** 输出参数。 */
export const OUTPUT_PARAMS: readonly ParamDefinition[] = [
  {
    key: "output.format",
    module: "output",
    label: "导出格式",
    type: "enum",
    options: ["wav"],
    default: "wav",
    unit: "—",
    tier: 2,
    hint: "仅支持 WAV",
    impact: "固定导出格式",
  },
  {
    key: "output.bitDepth",
    module: "output",
    label: "位深",
    type: "enum",
    options: ["16", "24", "32"],
    default: "24",
    unit: "bit",
    tier: 2,
    hint: "16/24 为 PCM，32 为 float",
    impact: "16-bit 强制 TPDF 抖动",
  },
  {
    key: "output.sampleRate",
    module: "output",
    label: "采样率",
    type: "enum",
    options: ["44100", "48000"],
    default: "48000",
    unit: "Hz",
    tier: 2,
    hint: "导出采样率",
    impact: "与当前采样率不一致时会重采样",
  },
  {
    key: "output.dither",
    module: "output",
    label: "抖动",
    type: "enum",
    options: ["none", "tpdf"],
    default: "tpdf",
    unit: "—",
    tier: 3,
    hint: "16-bit 必须使用 TPDF，32-bit 必须为 none",
    impact: "影响量化噪声",
  },
  {
    key: "output.metadataPreserve",
    module: "output",
    label: "保留元数据",
    type: "boolean",
    default: true,
    unit: "—",
    tier: 3,
    hint: "导出时保留文件元数据",
    impact: "不影响音频数据",
  },
];
