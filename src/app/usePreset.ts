/**
 * Preset 管理：localStorage 保存、导入、导出、删除与应用。
 */
import limits from "../../config/limits.json";
import { AudioLensError } from "../core/errors";
import { buildParamsExport } from "../core/export/params";
import { cloneValue } from "../core/params/defaults";
import { deserializePreset, fromPreset, serializePreset, toPreset } from "../core/params/preset";
import type { ParamSource, ParamState, PresetV1 } from "../core/params/types";
import { triggerDownload, type DownloadFn } from "./download";

/** 存储键。 */
export const PRESET_STORAGE_KEY = "audiolens.presets.v1";

/** Preset 元数据。 */
export interface PresetMeta {
  /** 名称。 */
  readonly name: string;
  /** 备注。 */
  readonly note: string;
  /** 创建者。 */
  readonly createdBy: "default" | "user" | "model";
}

/** 存储接口。 */
export interface PresetStorage {
  /**
   * 读取。
   *
   * @param key 键
   * @returns 值或 null
   */
  getItem(key: string): string | null;
  /**
   * 写入。
   *
   * @param key 键
   * @param value 值
   */
  setItem(key: string, value: string): void;
}

/** usePreset 选项。 */
export interface UsePresetOptions {
  /** 读取当前参数。 */
  readonly getState: () => ParamState;
  /** 应用参数。 */
  readonly setState: (state: ParamState) => void;
  /** 读取当前文件名。 */
  readonly getFileName: () => string | null;
  /** 下载函数。 */
  readonly download?: DownloadFn;
  /** 存储（测试可注入）。 */
  readonly storage?: PresetStorage;
}

/** usePreset 返回值。 */
export interface UsePresetReturn {
  /** 保存当前参数。 */
  save(name: string, note: string): void;
  /** 列出全部 Preset。 */
  list(): PresetMeta[];
  /** 应用指定 Preset。 */
  load(name: string): void;
  /** 删除指定 Preset。 */
  remove(name: string): void;
  /** 导出当前参数为 JSON。 */
  exportCurrent(name: string, note: string): void;
  /** 导入参数 JSON 文件。 */
  importFile(file: File): Promise<void>;
}

/**
 * 判断是否为普通对象。
 *
 * @param value 任意值
 * @returns 是否为对象
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 解析存储中的 Preset 映射。
 *
 * @param storage 存储
 * @returns 映射
 * @throws AudioLensError 存储内容非法
 */
function readStore(storage: PresetStorage): Record<string, PresetV1> {
  let raw: string | null;
  try {
    raw = storage.getItem(PRESET_STORAGE_KEY);
  } catch {
    throw new AudioLensError("PRESET_INVALID", "无法读取本机预设，请检查浏览器存储权限");
  }
  if (raw === null) return Object.create(null);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AudioLensError("PRESET_INVALID", "本地 Preset 存储损坏");
  }
  if (!isRecord(parsed)) {
    throw new AudioLensError("PRESET_INVALID", "本地 Preset 存储必须为对象");
  }
  // 名称是用户输入。保留无法识别的旧记录，保存其他预设时不丢弃它们。
  return Object.assign(Object.create(null), parsed);
}

/**
 * 写入存储。
 *
 * @param storage 存储
 * @param store 映射
 */
function writeStore(storage: PresetStorage, store: Record<string, PresetV1>): void {
  try {
    storage.setItem(PRESET_STORAGE_KEY, JSON.stringify(store));
  } catch {
    throw new AudioLensError("PRESET_INVALID", "本机预设未写入，请检查存储权限和剩余空间，可先导出参数备份");
  }
}

/**
 * 把来源收敛为 user/default。
 *
 * @param state 参数状态
 * @returns 新状态
 */
function sanitizeSources(state: ParamState): ParamState {
  const next: ParamState = {};
  for (const [key, entry] of Object.entries(state)) {
    const source: ParamSource = entry.source === "default" ? "default" : "user";
    next[key] = { value: cloneValue(entry.value), source, reason: entry.reason };
  }
  return next;
}

/**
 * 解析默认存储。
 *
 * @returns 存储
 * @throws AudioLensError 当前环境不支持
 */
function defaultStorage(): PresetStorage {
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch {
    throw new AudioLensError("PRESET_INVALID", "浏览器未允许本地存储，请检查存储权限");
  }
  throw new AudioLensError("PRESET_INVALID", "当前环境不支持本地存储");
}

/**
 * 读取文件文本，优先 File.text，回退 FileReader。
 *
 * @param file 文件
 * @returns 文本
 * @throws AudioLensError 无法读取
 */
async function readFileText(file: File): Promise<string> {
  if (typeof file.text === "function") {
    return file.text();
  }
  if (typeof FileReader !== "undefined") {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(typeof reader.result === "string" ? reader.result : "");
      };
      reader.onerror = () => {
        reject(new AudioLensError("PRESET_INVALID", "Preset 文件读取失败"));
      };
      reader.readAsText(file);
    });
  }
  throw new AudioLensError("PRESET_INVALID", "当前环境不支持读取文件");
}

/**
 * 创建 Preset 管理器。
 *
 * @param options 选项
 * @returns 方法集合
 */
export function usePreset(options: UsePresetOptions): UsePresetReturn {
  const storage = options.storage;
  const download = options.download ?? triggerDownload;

  const requireStorage = (): PresetStorage => storage ?? defaultStorage();

  const save = (name: string, note: string): void => {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new AudioLensError("PRESET_INVALID", "Preset 名称不能为空");
    }
    const preset = toPreset(options.getState(), trimmed, note, "user");
    const text = serializePreset(preset);
    if (new TextEncoder().encode(text).length > limits.maxPresetBytes) {
      throw new AudioLensError("PRESET_TOO_LARGE", `Preset 超过 ${limits.maxPresetBytes} 字节`);
    }
    const storeStorage = requireStorage();
    const store = readStore(storeStorage);
    store[trimmed] = preset;
    writeStore(storeStorage, store);
  };

  const list = (): PresetMeta[] => {
    const store = readStore(requireStorage());
    // 列表只读元数据，加载时再对完整参数执行 fromPreset 校验。
    return Object.entries(store)
      .filter(([name, preset]) =>
        preset?.schemaVersion === 1 && preset.name === name && typeof preset.note === "string" &&
        ["default", "user", "model"].includes(preset.createdBy) && isRecord(preset.params),
      )
      .map(([, preset]): PresetMeta => ({ name: preset.name, note: preset.note, createdBy: preset.createdBy }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  };

  const load = (name: string): void => {
    const store = readStore(requireStorage());
    const raw = store[name];
    if (!raw) {
      throw new AudioLensError("PRESET_INVALID", `找不到 Preset：${name}`);
    }
    const imported = fromPreset(raw);
    options.setState(sanitizeSources(imported.preset.params));
  };

  const remove = (name: string): void => {
    const storeStorage = requireStorage();
    const store = readStore(storeStorage);
    if (!(name in store)) {
      throw new AudioLensError("PRESET_INVALID", `找不到 Preset：${name}`);
    }
    delete store[name];
    writeStore(storeStorage, store);
  };

  const exportCurrent = (name: string, note: string): void => {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new AudioLensError("PRESET_INVALID", "Preset 名称不能为空");
    }
    const exported = buildParamsExport(options.getState(), options.getFileName(), trimmed, note, "user");
    download(new Blob([exported.text], { type: "application/json" }), exported.fileName);
  };

  const importFile = async (file: File): Promise<void> => {
    if (file.size > limits.maxPresetBytes) {
      throw new AudioLensError("PRESET_TOO_LARGE", `Preset 超过 ${limits.maxPresetBytes} 字节`);
    }
    const base = options.getState();
    const text = await readFileText(file);
    if (options.getState() !== base) throw new AudioLensError("PRESET_INVALID", "设置已改变，请重新导入");
    const imported = deserializePreset(text);
    options.setState(sanitizeSources(imported.preset.params));
  };

  return { save, list, load, remove, exportCurrent, importFile };
}
