/**
 * 导出文件名清洗。
 *
 * 移除路径分隔符、控制字符与 Windows 非法字符；空名回退 audio；
 * 截断到 120 字符；导出文件名不使用原始扩展名。
 */

/** 最大主干长度。 */
const MAX_BASE_LENGTH = 120;

/**
 * 清洗文件名主干。
 *
 * @param name 原始文件名或名称
 * @returns 安全主干
 */
export function sanitizeBaseName(name: string): string {
  const withoutSeparators = name.replace(/[\\/]/g, "");
  const withoutExtension = withoutSeparators.replace(/\.[^.]*$/, "");
  const cleaned = withoutExtension
    .replace(/[\u0000-\u001f]/g, "")
    .replace(/[<>:"|?*]/g, "")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  const truncated = cleaned.slice(0, MAX_BASE_LENGTH).replace(/^[\s.]+|[\s.]+$/g, "");
  return truncated.length > 0 ? truncated : "audio";
}

/**
 * WAV 导出文件名。
 *
 * @param sourceFileName 原文件名
 * @returns `<原文件名>-audiolens.wav`
 */
export function wavExportFileName(sourceFileName: string | null): string {
  return `${sanitizeBaseName(sourceFileName ?? "audio")}-audiolens.wav`;
}

/**
 * 参数 JSON 导出文件名。
 *
 * @param sourceFileName 原文件名
 * @returns `<原文件名>-params.json`
 */
export function paramsExportFileName(sourceFileName: string | null): string {
  return `${sanitizeBaseName(sourceFileName ?? "audio")}-params.json`;
}
