/**
 * 参数消费者表（ARC-04）。
 *
 * 每个参数显式声明在哪些处理链中真实生效：
 * - core：竞赛链与产品链都会读取；
 * - competition：仅 13 段竞赛链读取；
 * - product：仅 19 段产品链读取；
 * - none：当前没有运行时消费者，UI 必须隐藏。
 */
import type { ProcessChain } from "../process/chain-profile";

/** 参数可用范围。 */
export type ParamAvailability = "core" | "competition" | "product" | "none";

/** 参数消费者信息。 */
export interface ParamConsumerInfo {
  /** 可用范围。 */
  readonly availability: ParamAvailability;
  /** 消费者模块列表（供审计与测试）。 */
  readonly consumers: readonly string[];
}

/** 按模块登记的默认消费者。 */
const MODULE_CONSUMERS: Readonly<Record<string, ParamConsumerInfo>> = {
  eq: { availability: "core", consumers: ["process/eq.ts"] },
  dynamics: { availability: "core", consumers: ["process/dynamics.ts"] },
  loudness: {
    availability: "core",
    consumers: ["process/loudness.ts", "process/limiter.ts"],
  },
  peak: { availability: "core", consumers: ["process/limiter.ts", "process/declip.ts"] },
  filter: { availability: "core", consumers: ["process/chain.ts", "process/product-chain.ts"] },
  diagnosis: { availability: "none", consumers: [] },
  output: { availability: "core", consumers: ["core/export/wav.ts"] },
  global: { availability: "core", consumers: ["app/usePipeline.ts"] },
  dynamicEq: { availability: "product", consumers: ["process/dynamic-eq.ts"] },
  deEsser: { availability: "product", consumers: ["process/de-esser.ts"] },
  transient: { availability: "product", consumers: ["process/transient.ts"] },
  saturation: { availability: "product", consumers: ["process/saturation.ts"] },
  stereo: { availability: "product", consumers: ["process/stereo-width.ts"] },
  denoise: { availability: "product", consumers: ["process/denoise.ts"] },
  dereverb: { availability: "product", consumers: ["process/dereverb.ts"] },
  reference: { availability: "none", consumers: [] },
  sections: { availability: "product", consumers: ["measure/sections.ts", "process/automation.ts"] },
  automation: { availability: "product", consumers: ["process/automation.ts"] },
  declip: { availability: "product", consumers: ["process/declip-advanced.ts"] },
};

/** 按参数键覆盖模块默认。 */
const KEY_OVERRIDES: Readonly<Record<string, ParamConsumerInfo>> = {
  "filter.autoRepair": { availability: "product", consumers: ["process/product-plan-base.ts"] },
  "eq.fixedGain": { availability: "product", consumers: ["process/product-plan.ts"] },
  "eq.maskingThresholdDb": { availability: "none", consumers: [] },
  "loudness.preserveInput": { availability: "product", consumers: ["process/product-plan.ts"] },
  "loudness.targetMode": { availability: "none", consumers: [] },
  "peak.oversampling": { availability: "none", consumers: [] },
  "diagnosis.clippingLevel": { availability: "core", consumers: ["diagnose/rules.ts", "process/declip.ts"] },
  "diagnosis.mudDb": { availability: "none", consumers: [] },
  "diagnosis.harshDb": { availability: "none", consumers: [] },
  "diagnosis.lraLow": { availability: "none", consumers: [] },
  "diagnosis.hfCutoffHz": { availability: "none", consumers: [] },
  "diagnosis.correlationMin": { availability: "none", consumers: [] },
  "diagnosis.resonanceMinQ": { availability: "none", consumers: [] },
  "diagnosis.resonanceMinGainDb": { availability: "none", consumers: [] },
  "output.format": { availability: "none", consumers: [] },
  "output.dither": { availability: "none", consumers: [] },
  "output.metadataPreserve": { availability: "none", consumers: [] },
  "global.uiDensity": { availability: "none", consumers: [] },
  "global.showAdvanced": { availability: "none", consumers: [] },
  "global.locale": { availability: "none", consumers: [] },
  "global.uiTheme": { availability: "none", consumers: [] },
  "filter.deEssEnabled": { availability: "competition", consumers: ["process/chain.ts"] },
  "filter.deEssHz": { availability: "competition", consumers: ["process/chain.ts"] },
  "filter.deEssAmountDb": { availability: "competition", consumers: ["process/chain.ts"] },
  "filter.deEssQ": { availability: "competition", consumers: ["process/chain.ts"] },
  "declip.mode": { availability: "product", consumers: ["process/declip-advanced.ts"] },
  "declip.maxRun": { availability: "product", consumers: ["process/declip-advanced.ts"] },
  "declip.arOrder": { availability: "product", consumers: ["process/declip-advanced.ts"] },
  "declip.blend": { availability: "product", consumers: ["process/declip-advanced.ts"] },
};

/**
 * 查询参数消费者。
 *
 * @param key 参数键
 * @returns 消费者信息；未登记时返回 undefined
 */
export function getParamConsumer(key: string): ParamConsumerInfo | undefined {
  const override = KEY_OVERRIDES[key];
  if (override) {
    return override;
  }
  const moduleName = key.split(".")[0] ?? "";
  return MODULE_CONSUMERS[moduleName];
}

/**
 * 判断参数在指定处理链中是否生效。
 *
 * @param key 参数键
 * @param chain 处理链
 * @returns 是否生效
 */
export function isParamAvailable(key: string, chain: ProcessChain): boolean {
  const info = getParamConsumer(key);
  if (!info) {
    return false;
  }
  if (info.availability === "core") {
    return true;
  }
  if (info.availability === "competition") {
    return chain === "competition";
  }
  if (info.availability === "product") {
    return chain === "product";
  }
  return false;
}

/**
 * 未登记消费者信息的参数键。
 *
 * @param keys 参数键列表
 * @returns 未登记键
 */
export function listUnknownConsumers(keys: readonly string[]): string[] {
  return keys.filter((key) => getParamConsumer(key) === undefined);
}

/**
 * 指定处理链下不可用的参数键。
 *
 * @param keys 参数键列表
 * @param chain 处理链
 * @returns 不可用键
 */
export function listUnavailableParams(keys: readonly string[], chain: ProcessChain): string[] {
  return keys.filter((key) => !isParamAvailable(key, chain));
}
