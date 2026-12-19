/**
 * 意图翻译编排：中止旧请求、调用翻译器、按处理链过滤并写入参数。
 */
import { AudioLensError } from "../core/errors";
import { loudnessRequest } from "../core/agent/loudness";
import { createDefaultState } from "../core/params/defaults";
import type { ParamState } from "../core/params/types";
import type { ProcessChain } from "../core/process/chain-profile";
import { buildProposalState } from "./pipeline-params";
import type { PipelineState } from "./pipeline-state";
import type { IntentTranslation, TranslateFn } from "./pipeline-types";

/** 意图翻译依赖。 */
export interface IntentTranslatorInput {
  /** 翻译实现。 */
  readonly translate: TranslateFn;
  /** 处理链。 */
  readonly chain: ProcessChain;
  /** 读取当前状态。 */
  getState(): PipelineState;
  getRevision?(): string;
  /** 写入参数。 */
  setParams(params: ParamState): void;
}

/** 意图翻译器。 */
export interface IntentTranslator {
  /**
   * 翻译意图并写入参数。
   *
   * @param text 用户原文
   * @returns 翻译结果
   */
  translate(text: string): Promise<IntentTranslation>;
  /** 取消正在进行的翻译。 */
  cancel(): void;
}

/**
 * 创建意图翻译器。
 *
 * @param input 依赖
 * @returns 翻译器
 */
export function createIntentTranslator(input: IntentTranslatorInput): IntentTranslator {
  let activeTranslation: AbortController | null = null;

  const translate = async (text: string): Promise<IntentTranslation> => {
    const current = input.getState();
    const revision = input.getRevision?.();
    if (current.stage !== "ready" && current.stage !== "done") {
      throw new AudioLensError("PIPELINE_INVALID_TRANSITION", "诊断完成后才能生成参数");
    }
    if (!current.diagnosis || !current.measurement) {
      throw new AudioLensError("PARAM_MISSING", "缺少诊断或测量结果");
    }
    if (text.trim().length === 0) {
      input.setParams(createDefaultState());
      return { proposal: {}, warnings: [], mode: "template" };
    }
    activeTranslation?.abort();
    const controller = new AbortController();
    activeTranslation = controller;
    let translation: IntentTranslation;
    try {
      translation = await input.translate(
        {
          intent: text,
          diagnosis: current.diagnosis,
          measurement: current.measurement,
          params: current.params,
        },
        { signal: controller.signal },
      );
    } catch (error) {
      if (error instanceof AudioLensError && error.code === "LLM_ABORTED") {
        return { proposal: {}, warnings: ["LLM_ABORTED"], mode: "template" };
      }
      throw error;
    } finally {
      if (activeTranslation === controller) {
        activeTranslation = null;
      }
    }
    if (controller.signal.aborted || input.getRevision?.() !== revision)
      return { proposal: {}, warnings: ["LLM_ABORTED"], mode: "template" };
    const source = translation.mode === "template" ? "derived" : "model";
    if (input.chain === "product") {
      const request = loudnessRequest(text, current.measurement.lufs);
      const proposal = { ...translation.proposal };
      proposal["loudness.preserveInput"] = {
        value: request.preserve,
        reason: request.preserve ? "保护输入响度" : "明确指定响度",
      };
      if (request.preserve) {
        delete proposal["loudness.enabled"];
        delete proposal["loudness.normalize"];
      } else if (request.lufs !== undefined) {
        proposal["loudness.targetLufs"] = { value: request.lufs, reason: "按要求调整响度" };
      }
      translation = { ...translation, proposal };
    }
    const next = buildProposalState(translation.proposal, source, input.chain, current.params);
    input.setParams(next);
    return translation;
  };

  const cancel = (): void => {
    activeTranslation?.abort();
    activeTranslation = null;
  };

  return { translate, cancel };
}
