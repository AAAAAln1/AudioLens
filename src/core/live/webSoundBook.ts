import { dictionary, defaults, maxHz, type Patch } from "./parameters";

/** 网页自定义音效存储。键与记录均带版本，旧记录不会被新版本覆盖或误读。 */
export const soundKey = "audiolens.web.soundbook.v1";
export const soundSchema = 1;
export const soundLimit = 24;
const limitBytes = 65536;
const protectedKeys = new Set([
  "mute",
  "level",
  "pan",
  "pre",
  "solo",
  "side",
  "duck",
  "duckThreshold",
  "duckDepth",
  "duckAttack",
  "hold",
  "duckRelease",
  "send0",
  "send1",
  "send2",
]);
export const soundSafeKeys = [...dictionary.keys()].filter((id) => !protectedKeys.has(id));

export interface WebSound {
  id: string;
  name: string;
  patch: Patch;
}
export interface SoundStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function checksum(text: string) {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    hash = BigInt.asUintN(64, (hash ^ BigInt(code & 255)) * 0x100000001b3n);
    hash = BigInt.asUintN(64, (hash ^ BigInt(code >>> 8)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

function validValue(id: string, value: unknown): value is number {
  const spec = dictionary.get(id);
  if (!spec || typeof value !== "number" || !Number.isFinite(value)) return false;
  return (
    value >= spec.min &&
    value <= spec.max &&
    Math.abs(Math.round(value / spec.step) * spec.step - value) <= 1e-6
  );
}

/** 从当前参数提取可保存的音效补丁：排除路由、推子与发送，强制退出原声旁路。 */
export function soundPatch(params: Patch): Patch {
  const result: Patch = {};
  for (const key of soundSafeKeys) {
    const value = params[key];
    result[key] = validValue(key, value) ? (value === 0 ? 0 : value) : defaults()[key]!;
  }
  result.bypass = 0;
  return result;
}

/** 按当前采样率限制参数 EQ 频率，避免在 44.1 kHz 等设备上保存 20 kHz 后无法加载。 */
export function soundForRate(patch: Patch, rate: number): Patch {
  const result: Patch = {};
  for (const key of soundSafeKeys) {
    let value = patch[key];
    if (typeof value !== "number" || !validValue(key, value)) continue;
    if (key.endsWith(".hz")) {
      const spec = dictionary.get(key)!;
      const ceiling = maxHz(rate);
      if (value > ceiling) value = Math.floor(ceiling / spec.step) * spec.step;
      if (value > ceiling || !validValue(key, value)) continue;
    }
    result[key] = value === 0 ? 0 : value;
  }
  return result;
}

function validName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.trim().length > 0 &&
    [...name.trim()].length <= 24 &&
    !/[\p{Cc}\p{Cf}]/u.test(name)
  );
}

function encode(sounds: WebSound[]) {
  const body = { schemaVersion: soundSchema, sounds };
  return JSON.stringify({ ...body, checksum: checksum(JSON.stringify(body)) });
}

function decode(raw: string | null): WebSound[] {
  if (raw === null) return [];
  if (raw.length > limitBytes) throw Error("INCOMPLETE_SESSION");
  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    throw Error("INCOMPLETE_SESSION");
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) throw Error("INCOMPLETE_SESSION");
  const data = record as Record<string, unknown>;
  if (data.schemaVersion !== soundSchema) throw Error("UNSUPPORTED");
  if (
    Object.keys(data).length !== 3 ||
    !Object.hasOwn(data, "sounds") ||
    !Object.hasOwn(data, "checksum") ||
    data.checksum !== checksum(JSON.stringify({ schemaVersion: data.schemaVersion, sounds: data.sounds }))
  )
    throw Error("INCOMPLETE_SESSION");
  if (!Array.isArray(data.sounds) || data.sounds.length > soundLimit) throw Error("INCOMPLETE_SESSION");
  const ids = new Set<string>(),
    names = new Set<string>();
  const sounds = data.sounds.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw Error("INCOMPLETE_SESSION");
    const row = item as Record<string, unknown>;
    if (Object.keys(row).length !== 3 || !Object.hasOwn(row, "id") || !Object.hasOwn(row, "name") || !Object.hasOwn(row, "patch"))
      throw Error("INCOMPLETE_SESSION");
    if (typeof row.id !== "string" || !/^[\w-]{1,80}$/.test(row.id) || ids.has(row.id)) throw Error("INCOMPLETE_SESSION");
    if (!validName(row.name) || names.has(row.name.trim().toLocaleLowerCase())) throw Error("INCOMPLETE_SESSION");
    if (!row.patch || typeof row.patch !== "object" || Array.isArray(row.patch)) throw Error("INCOMPLETE_SESSION");
    const patch = row.patch as Record<string, unknown>;
    if (Object.keys(patch).length !== soundSafeKeys.length || !soundSafeKeys.every((key) => Object.hasOwn(patch, key)))
      throw Error("INCOMPLETE_SESSION");
    const values: Patch = {};
    for (const key of soundSafeKeys) {
      if (!validValue(key, patch[key])) throw Error("INCOMPLETE_SESSION");
      values[key] = patch[key] === 0 ? 0 : (patch[key] as number);
    }
    ids.add(row.id);
    names.add(row.name.trim().toLocaleLowerCase());
    return { id: row.id, name: row.name.trim(), patch: values };
  });
  return sounds;
}

export function loadSounds(storage: SoundStorage): WebSound[] {
  return decode(storage.getItem(soundKey));
}

export function saveSound(
  storage: SoundStorage,
  name: string,
  params: Patch,
  reserved: readonly string[] = [],
): { sounds: WebSound[]; sound: WebSound } {
  if (!validName(name)) throw Error("INVALID_NAME");
  const trimmed = name.trim();
  const lower = trimmed.toLocaleLowerCase();
  if (reserved.some((item) => item.trim().toLocaleLowerCase() === lower)) throw Error("INVALID_NAME");
  const sounds = loadSounds(storage);
  if (sounds.length >= soundLimit) throw Error("STORAGE_FULL");
  if (sounds.some((item) => item.name.toLocaleLowerCase() === lower)) throw Error("INVALID_NAME");
  const sound: WebSound = {
    id: `sound-${crypto.randomUUID()}`,
    name: trimmed,
    patch: soundPatch(params),
  };
  const next = [...sounds, sound];
  storage.setItem(soundKey, encode(next));
  return { sounds: next, sound };
}

export function removeSound(storage: SoundStorage, id: string): WebSound[] {
  const sounds = loadSounds(storage);
  const next = sounds.filter((item) => item.id !== id);
  if (next.length === sounds.length) return sounds;
  if (next.length === 0) storage.removeItem(soundKey);
  else storage.setItem(soundKey, encode(next));
  return next;
}
