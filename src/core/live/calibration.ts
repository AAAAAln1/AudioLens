import { centers, checked, defaults, frequencies, graphic, maxHz, response, type Patch } from "./parameters";
import { eqKey } from "./eqDraftStore";

export interface Measurement {
  model: string;
  source: string;
  conditions: string;
  license: string;
  target: string;
  measuredDb: number[];
  targetDb: number[];
}
export interface Calibration {
  version: 1;
  name: string;
  measurement: Measurement | null;
  bandsDb: number[];
  preampDb: number;
  pan: number;
}
export const calibrationBytes = 32768;
export function neutralCalibration(): Calibration {
  return { version: 1, name: "", measurement: null, bandsDb: centers[10].map(() => 0), preampDb: 0, pan: 0 };
}

function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((k) => Object.hasOwn(value, k))
  )
    throw Error("INVALID_CALIBRATION");
}
function text(value: unknown, max = 512) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /\p{Cc}|\p{Cf}/u.test(value))
    throw Error(max === 48 ? "INVALID_NAME" : "INVALID_MEASUREMENT");
  return value.trim();
}
function vector(values: unknown) {
  if (!Array.isArray(values) || values.length !== centers[10].length) throw Error("INVALID_MEASUREMENT");
  return Array.from(values, (v: unknown) => {
    if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > 200) throw Error("INVALID_MEASUREMENT");
    return v;
  });
}
function measurement(m: unknown): Measurement {
  exact(m, ["model", "source", "conditions", "license", "target", "measuredDb", "targetDb"]);
  return {
    model: text(m.model),
    source: text(m.source),
    conditions: text(m.conditions),
    license: text(m.license),
    target: text(m.target),
    measuredDb: vector(m.measuredDb),
    targetDb: vector(m.targetDb),
  };
}

/** 只写独立监听图的十二个参数，拒绝频带被内核静默跳过。 */
export function calibrationPatch(c: Calibration, rate: number): Patch {
  if (!Number.isSafeInteger(rate) || maxHz(rate) < centers[10][9]! || c.preampDb > 0) throw Error("INVALID_PARAM");
  const patch = defaults();
  patch.pan = c.pan;
  patch["input.gainDb"] = c.preampDb;
  vector(c.bandsDb).forEach((value, i) => {
    patch[`g10.${i}`] = value;
  });
  return checked(patch, rate);
}

/** 计算十段串联合成峰值，按 0.1 dB 向上预留。 */
export function calibrationHeadroom(c: Calibration, rate: number) {
  const sections = graphic(calibrationPatch(c, rate), rate);
  let peak = 0,
    hz = 0;
  for (const f of frequencies(rate)) {
    const db = response(sections, f, rate);
    if (db > peak) {
      peak = db;
      hz = f;
    }
  }
  return { peak, hz, suggested: peak ? -Math.ceil(peak * 10) / 10 : 0 };
}

function profile(value: unknown, draft = false): Calibration {
  exact(value, Object.keys(neutralCalibration()));
  if (value.version !== 1) throw Error("UNSUPPORTED");
  if (typeof value.pan !== "number" || typeof value.preampDb !== "number") throw Error("INVALID_PARAM");
  const c: Calibration = {
    version: 1,
    name: draft && value.name === "" ? "" : text(value.name, 48),
    measurement: value.measurement === null ? null : measurement(value.measurement),
    bandsDb: vector(value.bandsDb),
    preampDb: value.preampDb,
    pan: value.pan,
  };
  calibrationPatch(c, 48000);
  return c;
}

export function importCalibration(raw: string, rate: number): Calibration {
  if (raw.length > calibrationBytes || new TextEncoder().encode(raw).length > calibrationBytes)
    throw Error("TOO_LARGE");
  const value: unknown = JSON.parse(raw);
  if (value && typeof value === "object" && Object.keys(value).length === 3) {
    exact(value, ["version", "name", "measurement"]);
    if (value.version !== 1) throw Error("UNSUPPORTED");
    const m = measurement(value.measurement);
    // 两组相同参考电平的读数相减。超出均衡器范围时拒绝，不截断原始测量。
    const bandsDb = m.targetDb.map((db, i) => {
      const delta = db - m.measuredDb[i]!;
      if (Math.abs(delta) > 12 + 1e-9) throw Error("INVALID_PARAM");
      return Math.round(delta * 10) / 10;
    });
    const c = { ...neutralCalibration(), name: text(value.name, 48), measurement: m, bandsDb };
    c.preampDb = calibrationHeadroom(c, rate).suggested;
    return profile(c);
  }
  const c = profile(value);
  calibrationPatch(c, rate);
  return c;
}
export function exportCalibration(c: Calibration) {
  return JSON.stringify(profile(c), null, 2);
}

export function calibrationKey(outputId: string) {
  if (
    typeof outputId !== "string" ||
    !outputId ||
    outputId !== outputId.trim() ||
    /^(default|communications|unknown|none|system|system-default)$/i.test(outputId)
  )
    return "";
  const key = eqKey({ outputId, channel: 0, presetId: "calibration", presetVersion: 1 });
  return `audiolens.calibration.v1.${key.split(".").pop()}`;
}
export interface CalibrationBook {
  saved: Calibration[];
  selected: string;
  draft: Calibration;
}
export function emptyBook(): CalibrationBook {
  return { saved: [], selected: "", draft: neutralCalibration() };
}
export type CalibrationAction = "save" | "copy" | "rename" | "delete" | "restore" | "reset";
export function editBook(book: CalibrationBook, action: CalibrationAction, name: string): CalibrationBook {
  const { saved, selected, draft } = book;
  const current = saved.find((c) => c.name === selected);
  if (action === "reset") return { ...book, draft: { ...neutralCalibration(), name: draft.name } };
  if (action !== "save" && !current) throw Error("NO_SELECTION");
  if (action === "restore") return { ...book, draft: profile(current) };
  const rest = saved.filter((c) => c !== current);
  if (action === "delete")
    return { saved: rest, selected: rest[0]?.name ?? "", draft: rest[0] ? profile(rest[0]) : neutralCalibration() };
  const label = text(name, 48);
  const items = action === "rename" ? rest : saved;
  if (items.some((c) => c.name === label)) throw Error("DUPLICATE");
  if (items.length >= 32) throw Error("FULL");
  const next = profile({ ...(action === "save" ? draft : current), name: label });
  return {
    saved: [next, ...items],
    selected: label,
    draft:
      action === "rename" && draft.name === selected
        ? { ...draft, name: label }
        : action === "rename"
          ? draft
          : profile(next),
  };
}

// 本地损坏检测，校验范围包含设备引用、未保存草稿及所有来源字段。
export function encodeBook(key: string, book: CalibrationBook) {
  if (!key) throw Error("NO_OUTPUT");
  const body = JSON.stringify({ version: 1, key, book });
  let sum = 2166136261;
  for (let i = 0; i < body.length; i++) sum = Math.imul(sum ^ body.charCodeAt(i), 16777619);
  return JSON.stringify({ body, sum });
}
export function decodeBook(key: string, raw: string | null): CalibrationBook {
  if (!key) throw Error("NO_OUTPUT");
  if (raw === null) return emptyBook();
  if (raw.length > 524288) throw Error("TOO_LARGE");
  const { body } = JSON.parse(raw);
  const { book } = JSON.parse(body);
  exact(book, ["saved", "selected", "draft"]);
  if (!Array.isArray(book.saved) || book.saved.length > 32 || typeof book.selected !== "string")
    throw Error("INVALID_BOOK");
  const saved = book.saved.map((c: unknown) => profile(c));
  const names = new Set(saved.map((c) => c.name));
  const result = { saved, selected: book.selected, draft: profile(book.draft, true) };
  if (
    names.size !== saved.length ||
    (saved.length ? !names.has(result.selected) : result.selected !== "") ||
    encodeBook(key, result) !== raw
  )
    throw Error("INVALID_BOOK");
  return result;
}
