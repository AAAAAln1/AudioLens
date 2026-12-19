/**
 * @audiolens/sdk 契约 v1（L1 内部模块）。
 *
 * 本文件只定义类型、常量与纯校验函数；不提供 Worker 沙箱或第三方加载能力。
 * 音频块使用 Float32Array[] + sampleRate，跨 Worker 时使用 Transferable。
 */
import type { AudioModuleDefinition } from "../modules/types";

/** SDK API 主版本。 */
export const SDK_API_VERSION = "1.0" as const;

/** 插件能力。 */
export type PluginCapability = "dsp.module" | "ui.panel" | "agent.tool" | "export.format";

/** 插件权限；默认最小化，网络能力不在允许列表内。 */
export type PluginPermission = "audio.read" | "audio.write" | "params.read" | "params.write" | "ui.mount";

/** 插件清单。 */
export interface PluginManifest {
  /** 反向域名 ID。 */
  readonly id: string;
  /** 展示名。 */
  readonly name: string;
  /** 语义化版本。 */
  readonly version: string;
  /** 兼容的 SDK 主版本，例如 "1.0"。 */
  readonly apiVersion: string;
  /** 入口文件。 */
  readonly entry: string;
  /** 能力列表。 */
  readonly capabilities: readonly PluginCapability[];
  /** 权限列表。 */
  readonly permissions: readonly PluginPermission[];
  /** 最低应用版本。 */
  readonly minAppVersion?: string;
}

/** 模块清单。 */
export interface ModuleManifest extends PluginManifest {
  /** 依赖模块 ID。 */
  readonly requires: readonly string[];
  /** 冲突模块 ID。 */
  readonly conflicts: readonly string[];
  /** 是否确定性。 */
  readonly deterministic: boolean;
  /** 算法延迟（采样点）。 */
  readonly latencySamples: number;
}

/** 音频块。 */
export interface AudioBlock {
  /** 每声道采样；所有权归调用方，处理方不得修改输入。 */
  readonly channels: readonly Float32Array[];
  /** 采样率。 */
  readonly sampleRate: number;
}

/** 模块上下文：只读参数、采样率、中止信号、日志与指标。 */
export interface ModuleContext {
  /** 只读参数快照。 */
  readonly params: Readonly<Record<string, unknown>>;
  /** 采样率。 */
  readonly sampleRate: number;
  /** 中止信号。 */
  readonly signal?: AbortSignal;
  /** 日志。 */
  readonly log: (message: string) => void;
  /** 指标。 */
  readonly metrics: (name: string, value: number) => void;
}

/** 处理上下文。 */
export interface ProcessContext {
  /** 阶段索引。 */
  readonly stage: number;
  /** 处理序号。 */
  readonly index: number;
  /** 进度回调 0–1。 */
  readonly onProgress?: (ratio: number) => void;
}

/** 音频模块契约。 */
export interface AudioModule {
  /** 模块清单。 */
  readonly manifest: ModuleManifest;
  /** 初始化。 */
  prepare?(ctx: ModuleContext): Promise<void>;
  /** 处理一个音频块。 */
  process(block: AudioBlock, ctx: ProcessContext): Promise<AudioBlock>;
  /** 释放资源。 */
  dispose?(): void;
}

/** 清单校验结果。 */
export interface ManifestValidationResult {
  /** 是否通过。 */
  readonly ok: boolean;
  /** 错误列表。 */
  readonly errors: readonly string[];
}

/** 允许的能力。 */
const CAPABILITIES: readonly PluginCapability[] = ["dsp.module", "ui.panel", "agent.tool", "export.format"];

/** 允许的权限。 */
const PERMISSIONS: readonly PluginPermission[] = [
  "audio.read",
  "audio.write",
  "params.read",
  "params.write",
  "ui.mount",
];

/** 反向域名 ID。 */
const ID_PATTERN = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;

/** 语义化版本。 */
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/**
 * 判断普通对象。
 *
 * @param value 任意值
 * @returns 是否对象
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 校验插件清单。
 *
 * @param value 任意值
 * @returns 校验结果
 */
export function validatePluginManifest(value: unknown): ManifestValidationResult {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { ok: false, errors: ["manifest 必须为对象"] };
  }
  if (typeof value.id !== "string" || !ID_PATTERN.test(value.id)) {
    errors.push("id 必须为反向域名格式");
  }
  if (typeof value.name !== "string" || value.name.trim().length === 0) {
    errors.push("name 不能为空");
  }
  if (typeof value.version !== "string" || !VERSION_PATTERN.test(value.version)) {
    errors.push("version 必须为语义化版本");
  }
  if (value.apiVersion !== SDK_API_VERSION) {
    errors.push(`apiVersion 必须为 ${SDK_API_VERSION}`);
  }
  if (typeof value.entry !== "string" || value.entry.trim().length === 0) {
    errors.push("entry 不能为空");
  }
  if (!Array.isArray(value.capabilities) || value.capabilities.length === 0) {
    errors.push("capabilities 不能为空");
  } else {
    for (const capability of value.capabilities) {
      if (!CAPABILITIES.includes(capability as PluginCapability)) {
        errors.push(`未知能力：${String(capability)}`);
      }
    }
  }
  if (!Array.isArray(value.permissions)) {
    errors.push("permissions 必须为数组");
  } else {
    for (const permission of value.permissions) {
      if (!PERMISSIONS.includes(permission as PluginPermission)) {
        errors.push(`未知权限：${String(permission)}`);
      }
    }
  }
  if (
    value.minAppVersion !== undefined &&
    (typeof value.minAppVersion !== "string" || !VERSION_PATTERN.test(value.minAppVersion))
  ) {
    errors.push("minAppVersion 必须为语义化版本");
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 校验音频模块契约。
 *
 * @param value 任意值
 * @returns 校验结果
 */
export function validateAudioModule(value: unknown): ManifestValidationResult {
  const errors = [...validatePluginManifest(isRecord(value) ? value.manifest : undefined).errors];
  if (!isRecord(value)) {
    return { ok: false, errors: ["module 必须为对象", ...errors] };
  }
  if (typeof value.process !== "function") {
    errors.push("process 必须为函数");
  }
  if (value.dispose !== undefined && typeof value.dispose !== "function") {
    errors.push("dispose 必须为函数");
  }
  const manifest = isRecord(value.manifest) ? value.manifest : {};
  if (!Array.isArray(manifest.requires)) {
    errors.push("manifest.requires 必须为数组");
  }
  if (!Array.isArray(manifest.conflicts)) {
    errors.push("manifest.conflicts 必须为数组");
  }
  if (manifest.deterministic !== true) {
    errors.push("L1 模块必须声明 deterministic=true");
  }
  if (!Number.isInteger(manifest.latencySamples) || (manifest.latencySamples as number) < 0) {
    errors.push("latencySamples 必须为非负整数");
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 把内置注册表模块映射为 SDK 模块清单。
 *
 * @param module 注册表模块
 * @returns 模块清单
 */
export function registryModuleToManifest(module: AudioModuleDefinition): ModuleManifest {
  return {
    id: `audiolens.${module.id}`,
    name: module.name,
    version: "1.0.0",
    apiVersion: SDK_API_VERSION,
    entry: `internal:${module.id}`,
    capabilities: ["dsp.module"],
    permissions: ["audio.read", "audio.write", "params.read"],
    requires: module.requires.map((required) => `audiolens.${required}`),
    conflicts: module.conflicts.map((conflict) => `audiolens.${conflict}`),
    deterministic: module.deterministic,
    latencySamples: module.latencySamples,
  };
}
