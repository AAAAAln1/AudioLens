/**
 * 处理输出合法性校验。
 */
import { AudioLensError } from "../errors";

/**
 * 校验处理结果：长度一致、无 NaN/Infinity、绝对值不超过 1。
 *
 * @param channels 输出声道
 * @param expectedLength 期望长度
 * @throws AudioLensError 输出非法
 */
export function validateProcessingResult(channels: readonly Float32Array[], expectedLength: number): void {
  if (channels.length < 1 || channels.length > 2) {
    throw new AudioLensError("PROCESS_OUTPUT_INVALID", `输出声道数非法：${channels.length}`);
  }
  for (const channel of channels) {
    if (channel.length !== expectedLength) {
      throw new AudioLensError(
        "PROCESS_OUTPUT_INVALID",
        `输出长度不一致：期望 ${expectedLength}，实际 ${channel.length}`,
      );
    }
    for (let i = 0; i < channel.length; i += 1) {
      const value = channel[i] ?? 0;
      if (!Number.isFinite(value)) {
        throw new AudioLensError("PROCESS_OUTPUT_INVALID", `输出包含 NaN/Infinity（样本 ${i}）`);
      }
      if (Math.abs(value) > 1.0000001) {
        throw new AudioLensError("PROCESS_OUTPUT_INVALID", `输出样本超过 1.0（样本 ${i}：${value}）`);
      }
    }
  }
}
