import { defaults, type Patch } from "./parameters";

/**
 * 网页版单项效果定义。
 *
 * 每个效果只拥有已存在的单一处理节点，按起始基线取强度目标，而不是在当前值上累加。
 * 因此从预设、常用入口、助手或高级面板重复进入同一节点时，不会叠加第二份增益。
 */
export type EffectId = "clarity" | "bass" | "soft" | "steady" | "wide" | "deess";
export type EffectLevel = 1 | 2 | 3;

export interface EffectSpec {
  id: EffectId;
  name: string;
  purpose: string;
  keys: readonly string[];
  levels: readonly Patch[];
  combine: "max" | "min" | "set";
}

export const effectSpecs: readonly EffectSpec[] = [
  {
    id: "clarity",
    name: "人声更清楚",
    purpose: "提亮人声频段，让说话与歌词更清晰。",
    keys: ["speech"],
    levels: [{ speech: 4 }, { speech: 6 }, { speech: 8 }],
    combine: "max",
  },
  {
    id: "bass",
    name: "低音更足",
    purpose: "增强低频厚度，保留中高频清晰度。",
    keys: ["bass"],
    levels: [{ bass: 3 }, { bass: 6 }, { bass: 9 }],
    combine: "max",
  },
  {
    id: "soft",
    name: "高音更柔和",
    purpose: "收敛高频，减轻刺耳与尖锐感。",
    keys: ["treble"],
    levels: [{ treble: -2 }, { treble: -4 }, { treble: -6 }],
    combine: "min",
  },
  {
    id: "steady",
    name: "音量更稳",
    purpose: "减小轻声与大声的差距，避免忽大忽小。",
    keys: ["auto", "target"],
    levels: [
      { auto: 1, target: -16 },
      { auto: 1, target: -18 },
      { auto: 1, target: -20 },
    ],
    combine: "set",
  },
  {
    id: "wide",
    name: "空间更宽",
    purpose: "扩展立体声宽度，增加包围感。",
    keys: ["width"],
    levels: [{ width: 115 }, { width: 130 }, { width: 150 }],
    combine: "max",
  },
  {
    id: "deess",
    name: "减少刺耳齿音",
    purpose: "压低齿音起点以上的尖峰，不改变其他频段。",
    keys: ["essOn", "ess"],
    levels: [
      { essOn: 1, ess: 7000 },
      { essOn: 1, ess: 6000 },
      { essOn: 1, ess: 5000 },
    ],
    combine: "set",
  },
];

const specs = new Map(effectSpecs.map((spec) => [spec.id, spec]));
const neutral = defaults();

export function effectSpec(id: EffectId): EffectSpec {
  const spec = specs.get(id);
  if (!spec) throw Error("INVALID_PARAM");
  return spec;
}

function levelIndex(level: EffectLevel) {
  if (level !== 1 && level !== 2 && level !== 3) throw Error("INVALID_PARAM");
  return level - 1;
}

function neutralOf(key: string) {
  return neutral[key] ?? 0;
}

/** 按起始基线计算强度目标。重复应用返回同一组值；强度变化也始终从基线重新合成。 */
export function effectPatch(id: EffectId, level: EffectLevel, base: Patch): Patch {
  const spec = effectSpec(id),
    target = spec.levels[levelIndex(level)]!;
  const result: Patch = {};
  for (const key of spec.keys) {
    const wanted = target[key];
    if (wanted === undefined) continue;
    const start = base[key] ?? neutralOf(key);
    const value =
      spec.combine === "max" ? Math.max(start, wanted) : spec.combine === "min" ? Math.min(start, wanted) : wanted;
    result[key] = value === 0 ? 0 : value;
  }
  return result;
}

/** 移除单项效果：只把该效果拥有的节点还原到基线，其他节点保持不动。 */
export function removeEffectPatch(id: EffectId, base: Patch, current: Patch): Patch {
  const spec = effectSpec(id),
    result: Patch = {};
  for (const key of spec.keys) {
    const start = base[key] ?? neutralOf(key);
    if (current[key] !== start) result[key] = start === 0 ? 0 : start;
  }
  return result;
}

export interface EffectState {
  active: boolean;
  level: EffectLevel | 0;
  custom: boolean;
}

function activeDirection(id: EffectId, params: Patch) {
  switch (id) {
    case "clarity":
      return (params.speech ?? 0) > 0;
    case "bass":
      return (params.bass ?? 0) > 0;
    case "soft":
      return (params.treble ?? 0) < 0;
    case "steady":
      return params.auto === 1;
    case "wide":
      return (params.width ?? 100) > 100;
    case "deess":
      return params.essOn === 1;
  }
}

/**
 * 从当前参数与基线推导单项效果状态。
 *
 * 参数与基线相同表示该效果未启用；方向正确但与三档目标不一致时标为自定义，
 * 与专业面板手改结果保持同一真相，不再额外保存一份效果副本。
 */
export function effectState(id: EffectId, params: Patch, base: Patch): EffectState {
  const spec = effectSpec(id);
  if (!activeDirection(id, params)) return { active: false, level: 0, custom: false };
  const changed = spec.keys.some((key) => params[key] !== (base[key] ?? neutralOf(key)));
  if (!changed) return { active: false, level: 0, custom: false };
  const matched = spec.levels.findIndex((level) => spec.keys.every((key) => params[key] === level[key]));
  if (matched < 0) return { active: true, level: 0, custom: true };
  return { active: true, level: (matched + 1) as EffectLevel, custom: false };
}

export function effectStates(params: Patch, base: Patch) {
  return effectSpecs.map((spec) => ({ id: spec.id, spec, state: effectState(spec.id, params, base) }));
}
