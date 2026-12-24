import { defaults, dictionary, listening, preset, type Patch } from "./parameters";

/** 网页听音预设顺序与产品文案一致，不改变共享字典与契约中的预设值。 */
export const webPresetOrder = [
  "flat",
  "pop",
  "electronic",
  "concert",
  "vocal",
  "film",
  "night",
  "lesson",
  "game",
  "rest",
] as const;

export type WebPresetId = (typeof webPresetOrder)[number];

export const webPresetGoals: Record<string, string> = {
  flat: "不改变音色，保留当前编辑，便于原声对比。",
  pop: "人声略靠前，低频更饱满，适合流行歌曲。",
  electronic: "加强低频与高频明亮度，突出电子节奏。",
  concert: "扩展立体声宽度，保留现场包围感。",
  vocal: "压低低频轰隆并突出人声，适合纯净人声。",
  film: "突出对白并轻度压缩动态，兼顾配乐与台词。",
  night: "压低大动态差，适合深夜小音量观看。",
  lesson: "提升语音频段并减轻低频，适合网课与讲座。",
  game: "突出人声与脚步方位，收敛低频并略扩宽。",
  rest: "收敛高频并补一点低频，适合长时间聆听。",
};

export function isWebPreset(id: string): boolean {
  return Object.hasOwn(listening, id);
}

export function presetGoal(id: string): string {
  if (!isWebPreset(id)) throw Error("INVALID_PARAM");
  return webPresetGoals[id] ?? "";
}

/** 列出该预设相对平直参数的差异，用于界面说明与复核。 */
export function presetDifference(id: string, intensity: number): string {
  const patch: Patch = preset(id, intensity),
    base = defaults();
  const parts: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const spec = dictionary.get(key);
    if (!spec || value === base[key]) continue;
    const start = key === "width" ? 100 : key === "ratio" ? 1 : 0;
    const sign = spec.unit === "dB" && value > start ? "+" : "";
    parts.push(`${spec.name} ${sign}${value}${spec.unit}`);
  }
  return parts.join(" · ");
}
