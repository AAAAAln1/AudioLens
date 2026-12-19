/**
 * 契约测试运行器：可复现地执行六种 Mock 场景。
 */
import { diagnose } from "../diagnose/index";
import { measure } from "../measure/index";
import { buildSchemaSummary } from "../params/schema/index";
import { createTranslationAdapter } from "./adapter";
import { createMockFetch, type MockScenario } from "./mock";
import type { AdapterOptions, TranslationRequest, TranslationResult } from "./types";

/** 契约样本采样率。 */
const CONTRACT_SAMPLE_RATE = 48000;

/** 契约运行结果。 */
export interface ContractRun {
  /** 翻译结果。 */
  readonly result: TranslationResult;
  /** 请求记录（url 与 body）。 */
  readonly calls: readonly { readonly url: string; readonly body: string }[];
}

/**
 * 生成契约样本：1 秒双声道确定性信号，不依赖外部文件。
 *
 * @returns 声道
 */
function contractSignal(): Float32Array[] {
  const left = new Float32Array(CONTRACT_SAMPLE_RATE);
  const right = new Float32Array(CONTRACT_SAMPLE_RATE);
  for (let index = 0; index < left.length; index += 1) {
    const t = index / CONTRACT_SAMPLE_RATE;
    const value = 0.15 * Math.sin(2 * Math.PI * 180 * t) + 0.1 * Math.sin(2 * Math.PI * 250 * t);
    left[index] = value;
    right[index] = value;
  }
  return [left, right];
}

/**
 * 创建契约请求（固定样本与意图）。
 *
 * @param intent 用户意图
 * @returns 请求
 */
export function createContractRequest(intent = "让声音更清晰一点，别太刺耳"): TranslationRequest {
  const measurement = measure(contractSignal(), CONTRACT_SAMPLE_RATE);
  return {
    diagnosis: diagnose(measurement),
    measurement,
    intent,
    schema: buildSchemaSummary(),
    locale: "zh-CN",
  };
}

/**
 * 运行一个 Mock 场景。
 *
 * @param scenario 场景
 * @param request 请求
 * @param options 额外适配器配置
 * @returns 运行结果
 */
export async function runContractScenario(
  scenario: MockScenario,
  request: TranslationRequest = createContractRequest(),
  options: AdapterOptions = {},
): Promise<ContractRun> {
  const mock = createMockFetch(scenario);
  const adapter = createTranslationAdapter({
    mode: "llm",
    endpoint: "http://127.0.0.1:9/v1/chat/completions",
    model: "mock-model",
    ...options,
    fetchImpl: mock.fetchImpl,
  });
  const result = await adapter.translate(request);
  return { result, calls: mock.calls };
}

/**
 * 运行确定性模式并返回 fetch 调用次数。
 *
 * @param request 请求
 * @returns 结果与调用次数
 */
export async function runDeterministic(request: TranslationRequest = createContractRequest()): Promise<{
  readonly result: TranslationResult;
  readonly fetchCalls: number;
}> {
  let fetchCalls = 0;
  const adapter = createTranslationAdapter({
    mode: "deterministic",
    fetchImpl: (async () => {
      fetchCalls += 1;
      throw new TypeError("确定性模式禁止网络");
    }) as typeof fetch,
  });
  const result = await adapter.translate(request);
  return { result, fetchCalls };
}
