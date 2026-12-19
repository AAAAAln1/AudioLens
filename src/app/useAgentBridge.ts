/**
 * Agent 宿主桥接：参数应用/撤销、结果指纹、选区与临时预览。
 */
import type { Ref } from "vue";
import { verifyStreamOutput } from "../core/agent/direct";
import { AudioLensError } from "../core/errors";
import type { MeasurementResult } from "../core/measure/types";
import type { ParamState } from "../core/params/types";
import type { ProcessResult } from "../core/process/types";
import type { UsePipelineReturn } from "./usePipeline";

/** 桥接依赖。 */
export interface AgentBridgeDeps {
  /** 流水线。 */
  readonly pipeline: UsePipelineReturn;
  /** 可视化选区。 */
  readonly selection: Ref<{ startSample: number; endSample: number } | null>;
  /** 记录参数历史。 */
  readonly recordHistory: (reason: string) => void;
}

/** Agent 桥接 API。 */
export interface AgentBridge {
  /** 写入参数并处理，返回真实处理结果。 */
  applyAgentParams(params: ParamState, signal?: AbortSignal): Promise<ProcessResult>;
  /** 恢复参数并失效结果。 */
  restoreAgentParams(params: ParamState): void;
  /** 当前结果指纹。 */
  getAgentResultFingerprint(): string | null;
  /** 记录可视化选区。 */
  updateSelection(start: number, end: number): void;
  /** 临时预览。 */
  previewAgentPatch(patch: Record<string, unknown>): Promise<{ before: MeasurementResult; after: MeasurementResult }>;
}

/**
 * 创建 Agent 宿主桥接。
 *
 * @param deps 依赖
 * @returns 桥接 API
 */
export function useAgentBridge(deps: AgentBridgeDeps): AgentBridge {
  const { pipeline, selection } = deps;

  /**
   * Agent 参数应用：写入参数并处理，返回真实处理结果。
   *
   * @param params 目标参数
   * @returns 处理结果
   * @throws AudioLensError 处理取消或失败
   */
  const applyAgentParams = async (params: ParamState, signal?: AbortSignal): Promise<ProcessResult> => {
    const aborted = new AudioLensError("PROCESS_ABORTED", "处理已取消");
    if (signal?.aborted) throw aborted;
    const audio = pipeline.state.value.audioInfo;
    deps.recordHistory("Agent 直接执行");
    let verified: ProcessResult | undefined;
    const { cancelled, result } = await pipeline.applyParams({
      params,
      ...(signal ? { signal } : {}),
      ...(audio?.mode === "streaming" && {
        async verifyStream(rendered, blob, bitDepth) {
          verified = await verifyStreamOutput(rendered, blob, bitDepth);
        },
      }),
    });
    if (signal?.aborted || cancelled || !result) throw aborted;
    if (pipeline.state.value.audioInfo !== audio || pipeline.state.value.processResult !== result) throw aborted;
    const invalid = new AudioLensError("PROCESS_OUTPUT_INVALID", "处理产物与音源不匹配");
    if (
      !audio ||
      result.sampleRate !== audio.sampleRate ||
      ![result.metricsBefore, result.metricsAfter].every(
        (metrics) =>
          metrics?.channels === audio.channels &&
          metrics.samplesPerChannel === audio.samplesPerChannel &&
          metrics.sampleRate === audio.sampleRate,
      )
    )
      throw invalid;
    if (audio.mode === "streaming") {
      const output = pipeline.getProcessedAudio();
      if (
        !output ||
        output.channels !== audio.channels ||
        output.sampleRate !== audio.sampleRate ||
        output.totalSamples !== audio.samplesPerChannel ||
        !verified
      )
        throw invalid;
      return verified;
    }
    if (
      !Array.isArray(result.samples) ||
      result.samples.length !== audio.channels ||
      !Array.from(result.samples).every((ch) => ch instanceof Float32Array && ch.length === audio.samplesPerChannel)
    ) {
      throw invalid;
    }
    return result;
  };

  /**
   * Agent 撤销/回滚：恢复参数快照并使当前处理结果失效，保证参数与结果一致。
   *
   * @param params 参数
   */
  const restoreAgentParams = (params: ParamState): void => {
    pipeline.setParamState(params);
    pipeline.invalidateResult("Agent 撤销：清空处理结果");
  };

  const getAgentResultFingerprint = (): string | null =>
    pipeline.state.value.processResult?.deterministicFingerprint ?? null;

  /**
   * 记录可视化选区，供 Agent 作为上下文。
   *
   * @param start 起点
   * @param end 终点
   */
  const updateSelection = (start: number, end: number): void => {
    selection.value = { startSample: start, endSample: end };
  };

  /**
   * Agent 临时预览：不写入全局参数与处理结果。
   *
   * @param patch 参数补丁
   * @returns 处理前后测量
   */
  const previewAgentPatch = async (
    patch: Record<string, unknown>,
  ): Promise<{ before: MeasurementResult; after: MeasurementResult }> => {
    const result = await pipeline.previewWithPatch(patch);
    return { before: result.metricsBefore, after: result.metricsAfter };
  };

  return {
    applyAgentParams,
    restoreAgentParams,
    getAgentResultFingerprint,
    updateSelection,
    previewAgentPatch,
  };
}
