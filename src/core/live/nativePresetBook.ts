import { checked, listening, preset, type Patch } from "./parameters";

// 只为存储格式和参数集合编号。内置配方与用户草稿分开选择，更新配方不影响已保存的音效。
export const presetVersion = 1;
export const names = Object.keys(listening);
export const strengths = [0.5, 1, 1.5];
export const choices = names.flatMap((id, index) =>
  strengths.slice(0, id === "flat" ? 1 : 3).map((value, level) => {
    const strength = id === "flat" ? 1 : value;
    return { id, index, strength, level, key: `${id}:${strength}`, values: preset(id, strength) };
  }),
);
// 旁路属于临时原声对比，不写入音效库或导出文件。
const keys = Object.keys(preset("flat", 1)).filter((key) => key !== "bypass");
export function sound(params: Patch): Patch {
  return checked(Object.fromEntries(keys.map((key) => [key, params[key]!])), 48000);
}
export function matches(params: Patch, values: Patch, ignoreInputGain = false) {
  return keys.every((key) => (ignoreInputGain && key === "input.gainDb") || params[key] === values[key]);
}
export interface SavedSound {
  id: string;
  name: string;
  values: Patch;
  deleted: boolean;
}
export interface PresetBook {
  revision: number;
  saved: SavedSound[];
  drafts: Record<string, Patch>;
  last: string;
}
export function bookKey(outputId: string, channel: string, version = presetVersion) {
  if (!outputId.trim() || !channel.trim()) throw Error("无法识别输出设备");
  return `audiolens.native.presets.${JSON.stringify([outputId, channel, version])}`;
}
function validateName(name: string) {
  if (typeof name !== "string" || !name.trim() || name.length > 48 || /[\r\n\t]/.test(name))
    throw Error("请输入 1 至 48 个字符的音效名称");
  return name.trim();
}
function validateValues(values: Patch) {
  if (!values || Object.keys(values).length !== keys.length) throw Error("音效参数不完整或包含额外字段");
  return sound(values);
}
export function exportSound({ name, values }: SavedSound) {
  return JSON.stringify({ format: "AudioLens.native", version: presetVersion, name, values }, null, 2);
}
export function importSound(text: string) {
  if (text.length > 32768) throw Error("音效文件过大");
  const item = JSON.parse(text);
  if (item?.format !== "AudioLens.native" || item.version !== presetVersion || Object.keys(item).length !== 4)
    throw Error("音效格式或版本不匹配");
  return { name: validateName(item.name), values: validateValues(item.values) };
}
function checkName(book: PresetBook, name: string, except?: string) {
  const clean = validateName(name);
  if (book.saved.some((item) => item.id !== except && item.name.toLowerCase() === clean.toLowerCase()))
    throw Error("名称已存在（含已删除音效），请更换名称");
  return clean;
}
export function addSound(book: PresetBook, name: string, params: Patch) {
  // 每个另存版本使用独立标识，重命名不迁移草稿，复制不共享草稿。
  const item = { id: `saved:${book.revision + 1}`, name: checkName(book, name), values: sound(params), deleted: false };
  book.saved.push(item);
  return item.id;
}
export function renameSound(book: PresetBook, id: string, name: string) {
  const item = book.saved.find((entry) => entry.id === id && !entry.deleted);
  if (!item) throw Error("找不到音效");
  item.name = checkName(book, name, id);
}
function parseBook(raw: string | null): PresetBook {
  if (raw === null) return { revision: 0, saved: [], drafts: {}, last: "" };
  const book: PresetBook = JSON.parse(raw);
  const ids = new Set(["custom", ...choices.map((choice) => choice.key)]);
  if (
    !Number.isSafeInteger(book.revision) ||
    book.revision < 1 ||
    !Array.isArray(book.saved) ||
    !book.drafts ||
    typeof book.drafts !== "object" ||
    Array.isArray(book.drafts)
  )
    throw Error("音效库损坏");
  const labels = new Set<string>();
  for (const item of book.saved) {
    const label = validateName(item.name).toLowerCase();
    if (
      typeof item.id !== "string" ||
      !/^saved:[1-9]\d*$/.test(item.id) ||
      Number(item.id.slice(6)) > book.revision ||
      ids.has(item.id) ||
      labels.has(label) ||
      typeof item.deleted !== "boolean"
    )
      throw Error("音效库损坏");
    ids.add(item.id);
    labels.add(label);
    validateValues(item.values);
  }
  if (book.last !== "" && !ids.has(book.last)) throw Error("音效版本不匹配");
  for (const [id, values] of Object.entries(book.drafts)) {
    if (!ids.has(id)) throw Error("草稿版本不匹配");
    validateValues(values);
  }
  return book;
}
export function openBook(storage: Pick<Storage, "getItem" | "setItem">, key: string) {
  let raw = storage.getItem(key);
  const initial = parseBook(raw);
  function assertCurrent() {
    if (storage.getItem(key) !== raw) throw Error("音效库已在其他窗口更改，请重新加载后再试");
  }
  return {
    initial,
    assertCurrent,
    update(change: (book: PresetBook) => void) {
      // 基于上次成功读取的副本修改，冲突和写入失败时均不污染界面中的旧副本。
      const next = parseBook(raw);
      change(next);
      next.revision++;
      const text = JSON.stringify(next);
      assertCurrent();
      storage.setItem(key, text);
      raw = text;
      return next;
    },
  };
}
