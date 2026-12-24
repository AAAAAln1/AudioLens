import { initialEq, snapshot, type EqState } from "./eqDraft";
import { layoutOf, type Patch } from "./parameters";

export interface EqScope {
  outputId: string;
  channel: number;
  presetId: string;
  presetVersion: string | number;
}
export interface EqBook {
  saved: EqState | null;
  draft: EqState | null;
}
export interface EqStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

// 同步 FNV-1a 64 仅用于检测本地损坏，不作身份认证。按 UTF-16 码元的低、高字节依次处理。
function checksum(text: string) {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    hash = BigInt.asUintN(64, (hash ^ BigInt(code & 255)) * 0x100000001b3n);
    hash = BigInt.asUintN(64, (hash ^ BigInt(code >>> 8)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

/** 字段顺序固定。值类型由 snapshot 严格验证，排除审计时间、版本等元数据。 */
export function eqHash(p: Patch) {
  return checksum(JSON.stringify(snapshot(p)));
}

export function eqKey({ outputId, channel, presetId, presetVersion }: EqScope) {
  if (
    typeof outputId !== "string" ||
    !Number.isSafeInteger(channel) ||
    channel < 0 ||
    typeof presetId !== "string" ||
    !presetId.trim() ||
    !(typeof presetVersion === "string" ? presetVersion.trim() : Number.isSafeInteger(presetVersion))
  )
    throw Error("INVALID_PARAM");
  // 空 ID 表示浏览器默认输出这一逻辑目标，绝不按设备名称匹配。
  return `audiolens.graphic.${checksum(JSON.stringify([outputId, channel, presetId, presetVersion]))}`;
}

function exact(value: object, fields: string[]) {
  if (
    !value ||
    Array.isArray(value) ||
    Object.keys(value).length !== fields.length ||
    !fields.every((k) => Object.hasOwn(value, k))
  )
    throw Error("INCOMPLETE_SESSION");
}

function validateState(state: EqState | null): EqState | null {
  if (state === null) return null;
  exact(state, ["current", "trip"]);
  const { current, trip } = state;
  const result = initialEq(current);
  exact(current, Object.keys(result.current));
  if (trip !== null) {
    exact(trip, ["source", "converted"]);
    const source = snapshot(trip.source),
      converted = snapshot(trip.converted);
    exact(trip.source, Object.keys(source));
    exact(trip.converted, Object.keys(converted));
    const n = layoutOf(converted);
    if (
      layoutOf(source) === n ||
      layoutOf(current) !== n ||
      source.eqOff !== converted.eqOff ||
      Object.keys(source).some(
        (k) => k.startsWith(`g${layoutOf(source)}.`) && (source[k] !== converted[k] || current[k] !== source[k]),
      )
    )
      throw Error("INCOMPLETE_SESSION");
    result.trip = { source, converted };
  }
  return result;
}

function validateBook(book: EqBook): EqBook {
  exact(book, ["saved", "draft"]);
  return { saved: validateState(book.saved), draft: validateState(book.draft) };
}

const schemaVersion = 1;
function encode(key: string, book: EqBook) {
  const parameters = validateBook(book);
  // 参数散列可跨预设版本比对。整条记录另校验绑定、源快照和上次保存的副本。
  const parameterHash = {
    saved: parameters.saved && eqHash(parameters.saved.current),
    draft: parameters.draft && eqHash(parameters.draft.current),
  };
  const body = { schemaVersion, key, parameters, parameterHash };
  return JSON.stringify({ ...body, checksum: checksum(JSON.stringify(body)) });
}

function decode(key: string, raw: string | null): EqBook {
  if (raw === null) return { saved: null, draft: null };
  if (raw.length > 32768) throw Error("INCOMPLETE_SESSION");
  const record = JSON.parse(raw);
  if (record?.schemaVersion !== schemaVersion) throw Error("UNSUPPORTED");
  exact(record, ["schemaVersion", "key", "parameters", "parameterHash", "checksum"]);
  const book = validateBook(record.parameters);
  if (record.key !== key || encode(key, book) !== raw) throw Error("INCOMPLETE_SESSION");
  return book;
}

/** 每次操作只写一个键。检查上次读到的原文，避免用过期窗口覆盖已保存副本。 */
export function openEqBook(storage: EqStorage, key: string) {
  let previous = storage.getItem(key);
  let book = decode(key, previous);
  return {
    get book() {
      return book;
    },
    write(next: EqBook) {
      if (storage.getItem(key) !== previous) throw Error("REVISION_CONFLICT");
      const raw = next.saved || next.draft ? encode(key, next) : null;
      if (raw === null) storage.removeItem(key);
      else storage.setItem(key, raw);
      previous = raw;
      book = next;
    },
  };
}
