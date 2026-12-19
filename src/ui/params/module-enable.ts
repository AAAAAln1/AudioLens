/**
 * 模块启用键与处理链模块清单。
 *
 * 没有总开关的模块（峰值、滤波、输出）视为常开。
 */
import { isParamAvailable } from "../../core/params/consumers";
import { PARAM_MODULES, PARAM_SCHEMA } from "../../core/params/schema/index";
import type { ParamModule, ParamState } from "../../core/params/types";
import type { ProcessChain } from "../../core/process/chain-profile";

/** 模块总开关参数键；缺省表示常开。 */
export const MODULE_ENABLE_KEY: Readonly<Partial<Record<ParamModule, string>>> = {
  eq: "eq.enabled",
  dynamics: "dynamics.enabled",
  loudness: "loudness.enabled",
  dynamicEq: "dynamicEq.enabled",
  deEsser: "deEsser.enabled",
  transient: "transient.enabled",
  saturation: "saturation.enabled",
  stereo: "stereo.enabled",
  denoise: "denoise.enabled",
  dereverb: "dereverb.enabled",
  sections: "sections.enabled",
  automation: "automation.enabled",
};

/**
 * 列出指定处理链下至少有一个可用参数的模块（排除诊断与全局）。
 *
 * @param chain 处理链
 * @returns 模块列表
 */
export function listChainModules(chain: ProcessChain): readonly ParamModule[] {
  return PARAM_MODULES.filter(
    (module) =>
      module !== "diagnosis" &&
      module !== "global" &&
      PARAM_SCHEMA.some((definition) => definition.module === module && isParamAvailable(definition.key, chain)),
  );
}

/**
 * 判断模块当前是否启用。
 *
 * @param module 模块
 * @param params 参数状态
 * @returns 是否启用；常开模块恒为 true
 */
export function isModuleEnabled(module: ParamModule, params: ParamState): boolean {
  const key = MODULE_ENABLE_KEY[module];
  if (key === undefined) {
    return true;
  }
  return params[key]?.value === true;
}
