/**
 * 翻译用例集成：把适配器结果转换为可直接写入参数状态的提案。
 */
import { createTranslationAdapter } from "../core/llm/adapter";
import type { AdapterOptions, TranslationAdapter, TranslationRequest, TranslationResult } from "../core/llm/types";

/** 参数提案条目。 */
export interface TranslationProposalEntry {
  /** 提议值。 */
  readonly value: unknown;
  /** 中文理由。 */
  readonly reason: string | null;
}

/** 提案结果。 */
export interface TranslationProposal {
  /** 变更参数。 */
  readonly proposal: Record<string, TranslationProposalEntry>;
  /** 警告。 */
  readonly warnings: string[];
  /** 模式。 */
  readonly mode: "llm" | "template";
}

/** useTranslation 返回值。 */
export interface UseTranslationReturn {
  /** 适配器。 */
  readonly adapter: TranslationAdapter;
  /**
   * 执行翻译。
   *
   * @param request 请求
   * @param signal 中止信号
   * @returns 翻译结果
   */
  translate(request: TranslationRequest, signal?: AbortSignal): Promise<TranslationResult>;
  /**
   * 转换为参数提案。
   *
   * @param result 翻译结果
   * @returns 提案
   */
  toProposal(result: TranslationResult): TranslationProposal;
}

/**
 * 创建翻译服务。
 *
 * @param options 适配器配置
 * @returns 服务
 */
export function useTranslation(options: AdapterOptions = {}): UseTranslationReturn {
  const adapter = createTranslationAdapter(options);
  return {
    adapter,
    translate: (request, signal) => adapter.translate(request, signal),
    toProposal: (result) => {
      const proposal: Record<string, TranslationProposalEntry> = {};
      for (const key of result.changedKeys) {
        proposal[key] = {
          value: result.params[key],
          reason: result.reasons[key] ?? null,
        };
      }
      return { proposal, warnings: [...result.warnings], mode: result.mode };
    },
  };
}
