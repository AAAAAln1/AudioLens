import { centers, checked, convert, defaults, layoutOf, maxHz, type Patch } from "./parameters";

const ids = ["graphic31", "eqOff", ...([10, 31] as const).flatMap((n) => centers[n].map((_, i) => `g${n}.${i}`))];

/** 同时保留两个布局（含当前采样率不能发声的段），禁止混入参数 EQ、预增益或监听设置。 */
export function snapshot(p: Patch): Patch {
  const result: Patch = {};
  for (const k of ids) {
    const value = p[k];
    if (typeof value !== "number") throw Error("INVALID_PARAM");
    result[k] = value === 0 ? 0 : value;
  }
  // 图示参数只有开关和 dB，校验不依赖采样率。
  return Object.freeze(checked(result, 48000));
}

export function sameEq(a: Patch, b: Patch) {
  return ids.every((k) => a[k] === b[k]);
}

export function difference(a: Patch, b: Patch): Patch {
  return Object.fromEntries(ids.filter((k) => a[k] !== b[k]).map((k) => [k, b[k]!]));
}

export interface EqState {
  current: Patch;
  trip: { source: Patch; converted: Patch } | null;
}

export function initialEq(p: Patch = defaults()): EqState {
  return { current: snapshot(p), trip: null };
}

export function editEq(state: EqState, patch: Patch): EqState {
  const n = layoutOf(state.current);
  for (const id of Object.keys(patch)) {
    if (!ids.includes(id) || (id !== "eqOff" && !id.startsWith(`g${n}.`))) throw Error("INVALID_PARAM");
  }
  return { ...state, current: snapshot({ ...state.current, ...patch }) };
}

export function targetEdited({ current, trip }: EqState) {
  return !!trip && ids.some((k) => k !== "eqOff" && current[k] !== trip.converted[k]);
}

export function restoreSource({ current, trip }: EqState) {
  if (!trip) throw Error("INVALID_PARAM");
  return initialEq({ ...trip.source, eqOff: current.eqOff! });
}

// 重复往返同一条曲线时复用纯数值拟合，缓存中不含设备、草稿和授权状态。
let lastFit: { key: string; result: ReturnType<typeof convert> } | undefined;
function fit(p: Patch, rate: number) {
  const n = layoutOf(p);
  const key = JSON.stringify([rate, n, ...centers[n].map((_, i) => p[`g${n}.${i}`])]);
  if (lastFit?.key !== key) lastFit = { key, result: convert(p, rate) };
  return lastFit.result;
}

/** 预览与提交分离。拒绝、失效及已消费的预览均不可再提交。 */
export function previewEq(state: EqState, rate: number) {
  if (!Number.isFinite(rate) || rate < 8000) throw Error("INVALID_PARAM");
  if (state.trip && !targetEdited(state)) return { kind: "restore" as const, next: restoreSource(state) };
  const source = snapshot(state.current);
  const { preview, max, at, rms } = fit(source, rate);
  const n = layoutOf(preview);
  const values = { ...source, ...preview };
  centers[n].forEach((hz, i) => {
    if (hz > maxHz(rate)) values[`g${n}.${i}`] = source[`g${n}.${i}`]!;
  });
  const converted = snapshot(values);
  let warned = false,
    closed = false;
  return {
    kind: "preview" as const,
    max,
    at,
    rms,
    converted,
    cancel() {
      closed = true;
    },
    confirm(actual: Patch, actualRate: number): EqState | null {
      if (closed || actualRate !== rate || !sameEq(actual, source)) {
        closed = true;
        throw Error("REVISION_CONFLICT");
      }
      if (max > 1 && !warned) {
        warned = true;
        return null;
      }
      closed = true;
      return { current: converted, trip: { source, converted } };
    },
  };
}
