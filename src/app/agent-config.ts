/**
 * 运行时 Agent 配置加载。浏览器仅保存经过白名单校验的非敏感字段。
 *
 * 非法配置不崩溃：记录错误并降级为离线模板。
 */
import rawConfig from "../../config/agent.json";
import { reactive } from "vue";
import { isCustomModel, supportsEffort } from "../core/llm/models";
import { AGENT_CONFIG_LIMITS, createOfflineAgentConfig, type AgentGatewayConfig } from "../core/llm/gateway";
import { createLlmTelemetry, type LlmTelemetry } from "../core/llm/telemetry";

/** 配置加载结果。 */
export interface AgentConfigLoadResult {
  /** 生效配置（非法时为离线配置）。 */
  readonly config: AgentGatewayConfig;
  /** 校验错误；为空表示配置合法。 */
  readonly errors: readonly string[];
}

/**
 * 校验配置；非法时降级离线。
 *
 * @param raw 原始配置
 * @returns 加载结果
 */
export function loadAgentConfig(raw: unknown = { ...rawConfig, enabled: false, model: "" }): AgentConfigLoadResult {
  try {
    return { config: checkedSettings(raw), errors: [] };
  } catch {
    return {
      config: { ...createOfflineAgentConfig(), model: "", endpoint: "/api/agent", reasoningEffort: "off" },
      errors: ["助手配置无效，已切换到离线模式"],
    };
  }
}

const STORAGE = "audiolens.agent.v1";
const fields = Object.keys(AGENT_CONFIG_LIMITS) as Array<keyof typeof AGENT_CONFIG_LIMITS>;
const allowed = new Set(["schemaVersion", "enabled", "endpoint", "model", "reasoningEffort", ...fields]);
type ParametersDraft = { -readonly [K in keyof typeof AGENT_CONFIG_LIMITS]: number };

export function runtimeParameters(config: ParametersDraft): ParametersDraft {
  const { timeoutMs, maxRetries, maxIterations, maxTurns, maxToolCalls } = config;
  return { timeoutMs, maxRetries, maxIterations, maxTurns, maxToolCalls };
}

export const localAgent =
  typeof document !== "undefined" &&
  ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname) &&
  Boolean(document.querySelector('meta[name="audiolens-local-agent"]'));
export const agentDefaults: AgentGatewayConfig = loadAgentConfig().config;

export function checkedSettings(raw: unknown): AgentGatewayConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((key) => !allowed.has(key)))
    throw new Error("助手配置字段无效");
  const config = raw as AgentGatewayConfig;
  const { schemaVersion, enabled, endpoint, model, reasoningEffort = "off" } = config;
  if (
    schemaVersion !== 1 ||
    endpoint !== "/api/agent" ||
    typeof enabled !== "boolean" ||
    (enabled ? !isCustomModel(model) : model !== "") ||
    !supportsEffort(model, reasoningEffort)
  )
    throw new Error("请重新选择模型或切换到离线模式");
  const params = runtimeParameters(config);
  for (const field of fields) {
    const { min, max } = AGENT_CONFIG_LIMITS[field];
    const value = params[field];
    if (!Number.isInteger(value) || value < min || value > max) throw new Error("请在标注范围内填写整数");
  }
  return { schemaVersion, enabled, endpoint, model, reasoningEffort, ...params };
}

export function restoreSettings(): AgentConfigLoadResult {
  try {
    const stored = typeof window !== "undefined" && window.localStorage.getItem(STORAGE);
    if (stored) {
      const raw = JSON.parse(stored);
      // 旧版模型和自选路径不再生效，仅继承有效的运行参数。
      if (raw?.schemaVersion === 1 && (!raw.enabled || !isCustomModel(raw.model) || raw.endpoint !== "/api/agent")) {
        return { config: checkedSettings({ ...agentDefaults, ...runtimeParameters(raw) }), errors: [] };
      }
      return { config: checkedSettings(raw), errors: [] };
    }
  } catch {
    return { config: { ...agentDefaults, enabled: false }, errors: ["未能读取已保存的参数，请重新保存"] };
  }
  return { config: agentDefaults, errors: [] };
}

function initialSettings(): AgentConfigLoadResult {
  const restored = restoreSettings();
  if (localAgent || !restored.config.enabled) return restored;
  // 静态页面没有本机目录，不能沿用同源本机服务曾经选中的模型。
  return { ...restored, config: { ...agentDefaults, ...runtimeParameters(restored.config) } };
}

export const AGENT_CONFIG_LOAD = reactive(initialSettings());

/** 生效配置。 */
export const AGENT_CONFIG: AgentGatewayConfig = reactive({ ...AGENT_CONFIG_LOAD.config });

function applySettings(config: AgentGatewayConfig): void {
  Object.assign(AGENT_CONFIG, config);
  Object.assign(AGENT_CONFIG_LOAD, { config, errors: [] });
}

export function saveSettings(raw: unknown): void {
  const config = checkedSettings(raw);
  try {
    localStorage.setItem(STORAGE, JSON.stringify(config));
  } catch {
    throw new Error("浏览器未允许保存设置，请检查本地存储权限");
  }
  applySettings(config);
}

export function resetMissingModel(): void {
  applySettings({ ...agentDefaults, ...runtimeParameters(AGENT_CONFIG) });
}

export function saveRuntimeParameters(draft: ParametersDraft): void {
  // 以提交时的模型为准，避免旧表单覆盖刚刚切换的模型或思考档位。
  saveSettings({ ...AGENT_CONFIG, ...runtimeParameters(draft) });
}

/** 全局 LLM 遥测（有界、无敏感数据）。 */
export const agentTelemetry: LlmTelemetry = createLlmTelemetry();

/**
 * Agent 在线状态。
 *
 * @returns configured 表示 Gateway 已配置；offline 表示离线模板。
 */
export function agentGatewayStatus(): "configured" | "offline" {
  return AGENT_CONFIG.enabled ? "configured" : "offline";
}
