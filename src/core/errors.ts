/**
 * AudioLens 统一错误类型。
 *
 * 所有对外抛出的错误必须为 {@link AudioLensError}，禁止静默失败。
 */

/** 全部可被 UI 与门禁识别的错误码。 */
export type ErrorCode =
  | "DSP_UNSTABLE_FILTER"
  | "DSP_INVALID_LENGTH"
  | "PROCESS_ABORTED"
  | "PROCESS_OUTPUT_INVALID"
  | "WORKER_ERROR"
  | "PARAM_UNKNOWN_KEY"
  | "PARAM_INVALID"
  | "PARAM_MISSING"
  | "PRESET_INVALID"
  | "PRESET_TOO_LARGE"
  | "PLAYER_ERROR"
  | "PIPELINE_INVALID_TRANSITION"
  | "LLM_ABORTED"
  | "LLM_PARSE_FAILED"
  | "LLM_RESPONSE_INVALID"
  | "LLM_UNAVAILABLE"
  | "LLM_STREAM_UNSUPPORTED"
  | "UNSUPPORTED_FORMAT"
  | "FILE_TOO_LARGE"
  | "STREAMING_UNAVAILABLE"
  | "CHUNK_STATE_INVALID"
  | "DECODE_FAILED"
  | "EXPORT_FAILED"
  | "WORKSPACE_PERMISSION_DENIED"
  | "WORKSPACE_TOO_LARGE"
  | "WORKSPACE_WRITE_UNSUPPORTED"
  | "WORKSPACE_UNAVAILABLE"
  | "WORKSPACE_FILE_NOT_FOUND"
  | "NO_VIDEO_STREAM"
  | "NO_AUDIO_STREAM"
  | "EXTRACT_FAILED"
  | "MUX_VERIFY_FAILED"
  | "MUX_APPROVAL_REQUIRED"
  | "VIDEO_TOO_LARGE"
  | "AGENT_INVALID_TRANSITION"
  | "AGENT_TOOL_NOT_ALLOWED"
  | "AGENT_TOOL_FAILED"
  | "AGENT_APPROVAL_REQUIRED"
  | "AGENT_TURN_LIMIT"
  | "AGENT_NO_CONVERGENCE"
  | "AGENT_GOAL_INVALID"
  | "AGENT_GOAL_NOT_MET"
  | "AGENT_EVALUATION_FAILED"
  | "AGENT_OSCILLATION"
  | "AGENT_ROLLBACK_FAILED"
  | "AGENT_DIRECT_APPLY_DISABLED"
  | "AGENT_TRANSACTION_EXPIRED"
  | "VISUALIZATION_RENDER_FAILED"
  | "PANEL_RESIZE_INVALID"
  | "ENV_MISSING"
  | "NODE_VERSION_MISMATCH"
  | "FFMPEG_MISSING"
  | "DEPENDENCY_INSTALL_FAILED"
  | "TYPE_ERROR"
  | "LINT_ERROR"
  | "FORMAT_ERROR"
  | "UNIT_TEST_FAILED"
  | "CONTRACT_TEST_FAILED"
  | "E2E_TEST_FAILED"
  | "PERF_GATE_FAILED"
  | "BUNDLE_SCAN_FAILED"
  | "ARTIFACT_MISSING"
  | "CHECKSUM_MISMATCH"
  | "DEPLOY_CONFIG_MISSING"
  | "DEPLOY_FAILED"
  | "RELEASE_GATE_FAILED";

/**
 * 携带错误码与可选上下文的错误类型。
 *
 * @example
 * throw new AudioLensError("UNSUPPORTED_FORMAT", "仅支持 WAV/MP3/M4A/MP4", { fileName });
 */
export class AudioLensError extends Error {
  /** 机器可读错误码。 */
  readonly code: ErrorCode;
  /** 附加上下文，仅允许可序列化值。 */
  readonly details: Record<string, unknown> | null;

  /**
   * @param code 错误码
   * @param message 面向用户的错误描述
   * @param details 附加上下文
   */
  constructor(code: ErrorCode, message: string, details: Record<string, unknown> | null = null) {
    super(message);
    this.name = "AudioLensError";
    this.code = code;
    this.details = details;
  }
}

/**
 * 判断未知值是否为 AudioLensError。
 *
 * @param value 任意值
 * @returns 是否为 AudioLensError
 */
export function isAudioLensError(value: unknown): value is AudioLensError {
  return value instanceof AudioLensError;
}

/**
 * 把任意异常收敛为 AudioLensError；非 AudioLensError 使用指定兜底错误码。
 *
 * @param value 任意异常值
 * @param fallbackCode 兜底错误码
 * @returns AudioLensError 实例
 */
export function toAudioLensError(value: unknown, fallbackCode: ErrorCode): AudioLensError {
  if (value instanceof AudioLensError) {
    return value;
  }
  const message = value instanceof Error ? value.message : String(value);
  return new AudioLensError(fallbackCode, message, null);
}
