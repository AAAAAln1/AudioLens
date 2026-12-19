/**
 * 参数 JSON 导出：Preset Schema v1、键排序、全量参数与来源。
 */
import limits from "../../../config/limits.json";
import { AudioLensError } from "../errors";
import { serializePreset, toPreset } from "../params/preset";
import type { ParamState, PresetV1 } from "../params/types";
import { paramsExportFileName, sanitizeBaseName } from "./filename";

/** 参数导出结果。 */
export interface ParamsExport {
  /** JSON 文本。 */
  readonly text: string;
  /** 文件名。 */
  readonly fileName: string;
  /** 字节数。 */
  readonly byteLength: number;
}

/**
 * 构造参数 JSON 导出。
 *
 * @param state 参数状态
 * @param sourceFileName 原文件名
 * @param name 名称，默认取文件名主干
 * @param note 备注
 * @param createdBy 创建者
 * @returns 导出文本与文件名
 * @throws AudioLensError 状态非法或超过大小限制
 */
export function buildParamsExport(
  state: ParamState,
  sourceFileName: string | null,
  name?: string,
  note = "",
  createdBy: PresetV1["createdBy"] = "user",
): ParamsExport {
  const presetName = name && name.trim().length > 0 ? name.trim() : sanitizeBaseName(sourceFileName ?? "audio");
  const preset = toPreset(state, presetName, note, createdBy);
  const text = serializePreset(preset);
  const byteLength = new TextEncoder().encode(text).length;
  if (byteLength > limits.maxPresetBytes) {
    throw new AudioLensError("PRESET_TOO_LARGE", `参数 JSON 超过 ${limits.maxPresetBytes} 字节`);
  }
  return { text, fileName: paramsExportFileName(sourceFileName), byteLength };
}
