/**
 * Preset 序列化、反序列化与差异比较。
 */
import limits from "../../../config/limits.json";
import { AudioLensError } from "../errors";
import { cloneValue, createDefaultState } from "./defaults";
import { PARAM_SCHEMA_MAP, PARAM_KEYS } from "./schema/index";
import type { ParamSource, ParamState, ParamValue, PresetDiffEntry, PresetImportResult, PresetV1 } from "./types";
import { validateState, validateValue, valuesEqual } from "./validate";

const SOURCES: readonly ParamSource[] = ["default", "derived", "model", "user"];
const CREATORS: readonly string[] = ["default", "user", "model"];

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
 * 递归排序对象键，生成稳定 JSON。
 *
 * @param value 任意 JSON 值
 * @returns 键排序后的结构
 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (isRecord(value)) {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      output[key] = canonicalize(value[key]);
    }
    return output;
  }
  return value;
}

/**
 * 计算 JSON 最大嵌套深度。
 *
 * @param value 任意值
 * @param current 当前深度
 * @returns 最大深度
 */
function jsonDepth(value: unknown, current = 1): number {
  if (Array.isArray(value)) {
    let depth = current;
    for (const item of value) {
      depth = Math.max(depth, jsonDepth(item, current + 1));
    }
    return depth;
  }
  if (isRecord(value)) {
    let depth = current;
    for (const item of Object.values(value)) {
      depth = Math.max(depth, jsonDepth(item, current + 1));
    }
    return depth;
  }
  return current;
}

/**
 * 生成 Preset。写入前校验状态与参数。
 *
 * @param state 参数状态
 * @param name 名称
 * @param note 备注
 * @param createdBy 创建者
 * @returns Preset
 * @throws AudioLensError 状态非法或字段非法
 */
export function toPreset(state: ParamState, name: string, note: string, createdBy: PresetV1["createdBy"]): PresetV1 {
  const result = validateState(state);
  if (!result.ok) {
    throw new AudioLensError("PRESET_INVALID", result.message);
  }
  if (typeof name !== "string" || name.length === 0) {
    throw new AudioLensError("PRESET_INVALID", "Preset 名称不能为空");
  }
  if (typeof note !== "string") {
    throw new AudioLensError("PRESET_INVALID", "Preset 备注必须为字符串");
  }
  if (!CREATORS.includes(createdBy)) {
    throw new AudioLensError("PRESET_INVALID", "createdBy 非法");
  }
  const params: Record<string, ParamValue> = {};
  for (const key of PARAM_KEYS) {
    const entry = state[key];
    if (!entry) {
      throw new AudioLensError("PRESET_INVALID", `缺少参数：${key}`);
    }
    params[key] = { value: cloneValue(entry.value), source: entry.source, reason: entry.reason };
  }
  return { schemaVersion: 1, name, note, createdBy, params };
}

/**
 * 解析并校验 Preset 对象；缺失键用默认值补齐。
 *
 * @param json 任意 JSON 值
 * @returns Preset 与补齐键
 * @throws AudioLensError 结构、版本、未知键或取值非法
 */
export function fromPreset(json: unknown): PresetImportResult {
  if (!isRecord(json)) {
    throw new AudioLensError("PRESET_INVALID", "Preset 必须为对象");
  }
  if (json.schemaVersion !== 1) {
    throw new AudioLensError("PRESET_INVALID", "schemaVersion 必须为 1");
  }
  const name = json.name;
  const note = json.note;
  const createdBy = json.createdBy;
  if (typeof name !== "string" || name.length === 0) {
    throw new AudioLensError("PRESET_INVALID", "name 非法");
  }
  if (typeof note !== "string") {
    throw new AudioLensError("PRESET_INVALID", "note 非法");
  }
  if (typeof createdBy !== "string" || !CREATORS.includes(createdBy)) {
    throw new AudioLensError("PRESET_INVALID", "createdBy 非法");
  }
  if (!isRecord(json.params)) {
    throw new AudioLensError("PRESET_INVALID", "params 必须为对象");
  }
  const rawParams = json.params;
  for (const key of Object.keys(rawParams)) {
    if (!PARAM_SCHEMA_MAP[key]) {
      throw new AudioLensError("PRESET_INVALID", `未知参数键：${key}`);
    }
  }
  const state = createDefaultState() as Record<string, ParamValue>;
  const filledKeys: string[] = [];
  for (const key of PARAM_KEYS) {
    if (!(key in rawParams)) {
      filledKeys.push(key);
    }
  }
  for (const [key, rawEntry] of Object.entries(rawParams)) {
    const definition = PARAM_SCHEMA_MAP[key];
    if (!definition) {
      throw new AudioLensError("PRESET_INVALID", `未知参数键：${key}`);
    }
    if (!isRecord(rawEntry) || !("value" in rawEntry)) {
      throw new AudioLensError("PRESET_INVALID", `${key}: 参数条目非法`);
    }
    const valueResult = validateValue(definition, rawEntry.value);
    if (!valueResult.ok) {
      throw new AudioLensError("PRESET_INVALID", `${key}: ${valueResult.message}`);
    }
    const source = rawEntry.source;
    if (typeof source !== "string" || !SOURCES.includes(source as ParamSource)) {
      throw new AudioLensError("PRESET_INVALID", `${key}: source 非法`);
    }
    const reason = rawEntry.reason ?? null;
    if (reason !== null && typeof reason !== "string") {
      throw new AudioLensError("PRESET_INVALID", `${key}: reason 非法`);
    }
    state[key] = {
      value: cloneValue(rawEntry.value),
      source: source as ParamSource,
      reason,
    };
  }
  // 旧版预设没有保护开关，保留用户手调及广播预设的明确目标。
  const target = state["loudness.targetLufs"];
  if (
    !("loudness.preserveInput" in rawParams) &&
    (target?.source === "user" || (target?.value === -23 && target.reason === "内置预设：广播"))
  ) {
    state["loudness.preserveInput"] = { value: false, source: "derived", reason: "沿用旧预设的目标响度" };
  }
  const stateResult = validateState(state);
  if (!stateResult.ok) {
    throw new AudioLensError("PRESET_INVALID", stateResult.message);
  }
  return {
    preset: {
      schemaVersion: 1,
      name,
      note,
      createdBy: createdBy as PresetV1["createdBy"],
      params: state,
    },
    filledKeys,
  };
}

/**
 * 比较两个 Preset，返回值发生变化的参数。
 *
 * @param a Preset A
 * @param b Preset B
 * @returns 差异列表（按参数键排序）
 */
export function diffPreset(a: PresetV1, b: PresetV1): PresetDiffEntry[] {
  const keys = new Set([...Object.keys(a.params), ...Object.keys(b.params)]);
  const diffs: PresetDiffEntry[] = [];
  for (const key of Array.from(keys).sort()) {
    const before = a.params[key];
    const after = b.params[key];
    if (!before || !after) {
      continue;
    }
    if (!valuesEqual(before.value, after.value)) {
      diffs.push({
        key,
        before: { value: cloneValue(before.value), source: before.source, reason: before.reason },
        after: { value: cloneValue(after.value), source: after.source, reason: after.reason },
      });
    }
  }
  return diffs;
}

/**
 * 序列化 Preset：键按字典序排序，输出紧凑 JSON。
 *
 * @param preset Preset
 * @returns 稳定 JSON 字符串
 */
export function serializePreset(preset: PresetV1): string {
  return JSON.stringify(canonicalize(preset));
}

/**
 * 反序列化 Preset：限制字节数与 JSON 深度。
 *
 * @param text JSON 字符串
 * @returns 导入结果
 * @throws AudioLensError 超限、JSON 非法或校验失败
 */
export function deserializePreset(text: string): PresetImportResult {
  if (typeof text !== "string") {
    throw new AudioLensError("PRESET_INVALID", "Preset 必须为字符串");
  }
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > limits.maxPresetBytes) {
    throw new AudioLensError("PRESET_TOO_LARGE", `Preset 超过 ${limits.maxPresetBytes} 字节`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new AudioLensError("PRESET_INVALID", `JSON 解析失败：${error instanceof Error ? error.message : "未知"}`);
  }
  if (jsonDepth(parsed) > limits.maxJsonDepth) {
    throw new AudioLensError("PRESET_INVALID", `JSON 深度超过 ${limits.maxJsonDepth}`);
  }
  return fromPreset(parsed);
}
