/**
 * UI 错误收敛：把任意异常转成 { code, message }。
 */
import { AudioLensError } from "../core/errors";
import type { UiError } from "../ui/types";

/**
 * 任意异常转 UI 错误。
 *
 * @param error 异常
 * @returns UI 错误
 */
export function toUiError(error: unknown): UiError {
  if (error instanceof AudioLensError) {
    return { code: error.code, message: error.message };
  }
  return { code: "UNKNOWN", message: error instanceof Error ? error.message : String(error) };
}
