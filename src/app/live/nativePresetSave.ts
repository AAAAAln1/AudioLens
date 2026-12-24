import { addSound, bookKey, names, openBook } from "../../core/live/nativePresetBook";
import type { NativeSnapshot } from "./nativeProtocol";

const builtinNames = [
  "原声直通",
  "原声",
  "流行",
  "电子",
  "现场演出",
  "纯净人声",
  "电影",
  "深夜",
  "网课",
  "游戏",
  "长时间聆听",
  ...names,
];

function checkedName(name: string) {
  const clean = typeof name === "string" ? name.trim() : "";
  if (!clean || clean.length > 48 || /[\r\n\t]/.test(clean)) throw Error("请输入 1 至 48 个字符的音效名称");
  if (builtinNames.some((builtin) => builtin.toLowerCase() === clean.toLowerCase()))
    throw Error("不能覆盖内置音效，请换一个名称");
  return clean;
}

/** 只读检查名称与适用设备；不写入存储，确认另存后才会真正保存。 */
export function validatePresetName(
  storage: Pick<Storage, "getItem" | "setItem">,
  snapshot: Pick<NativeSnapshot, "outputId" | "channelId">,
  name: string,
) {
  const clean = checkedName(name);
  const key = bookKey(snapshot.outputId, snapshot.channelId);
  const { initial } = openBook(storage, key);
  if (initial.saved.some((item) => item.name.toLowerCase() === clean.toLowerCase()))
    throw Error("名称已存在（含已删除音效），不能覆盖同名副本，请换一个名称");
  return { name: clean, key };
}

/** 另存当前实时声音：只写用户副本，不覆盖内置版或同名副本。 */
export function saveSoundAs(
  storage: Pick<Storage, "getItem" | "setItem">,
  snapshot: Pick<NativeSnapshot, "outputId" | "channelId" | "params">,
  name: string,
) {
  const clean = checkedName(name);
  const store = openBook(storage, bookKey(snapshot.outputId, snapshot.channelId));
  let id = "";
  store.update((data) => {
    id = addSound(data, clean, snapshot.params);
    data.last = id;
  });
  return { id, name: clean, key: bookKey(snapshot.outputId, snapshot.channelId) };
}
