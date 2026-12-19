import config from "../../../config/agent.json";

export const AGENT_CONFIG_LIMITS = {
  timeoutMs: { min: 1000, max: 600000 },
  maxRetries: { min: 0, max: 10 },
  maxIterations: { min: 1, max: 32 },
  maxTurns: { min: 0, max: 10000 },
  maxToolCalls: { min: 1, max: 128 },
} as const;

export type RuntimeField = keyof typeof AGENT_CONFIG_LIMITS;

export function validBudget(key: RuntimeField, value: number): boolean {
  const { min, max } = AGENT_CONFIG_LIMITS[key];
  return Number.isInteger(value) && value >= min && value <= max;
}

// 仅提取五个运行字段。配置文件损坏时，离线调音仍有合法的运行预算。
function budget(key: RuntimeField): number {
  return validBudget(key, config[key]) ? config[key] : AGENT_CONFIG_LIMITS[key].min;
}

export const AGENT_DEFAULTS = Object.freeze({
  timeoutMs: budget("timeoutMs"),
  maxRetries: budget("maxRetries"),
  maxIterations: budget("maxIterations"),
  maxTurns: budget("maxTurns"),
  maxToolCalls: budget("maxToolCalls"),
});
