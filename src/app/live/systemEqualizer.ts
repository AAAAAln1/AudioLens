import { centers, dictionary, type Patch } from "../../core/live/parameters";
import { transaction, writable, type Capabilities, type NativeSnapshot } from "./nativeProtocol";

export const bands = centers[10].map((hz, i) => ({ id: `g10.${i}`, label: hz < 1000 ? String(hz) : `${hz / 1000}k` }));

export type AuditionMode = "loopback" | "file";
export interface Audition {
  mode: AuditionMode;
  inputId: string;
  tone: Patch;
}

// 只暂存用户主动转去试听的图示 EQ 和音色。不携带麦克风授权、音量、发送、静音或旁路状态。
export function prepareAudition(snapshot: NativeSnapshot, mode: AuditionMode): Audition | undefined {
  if (
    snapshot.mode !== "loopback" ||
    !snapshot.inputId ||
    !snapshot.outputSuppressed ||
    snapshot.state !== "running" ||
    snapshot.emergency ||
    snapshot.recording !== "off"
  )
    return;
  const values = snapshot.params;
  const layout = values.graphic31 === 1 ? 31 : 10;
  const keys = ["graphic31", "bass", "speech", "treble", "width", ...centers[layout].map((_, i) => `g${layout}.${i}`)];
  const tone = Object.fromEntries(keys.filter((k) => Object.hasOwn(values, k)).map((k) => [k, values[k]!]));
  return { mode, inputId: snapshot.inputId, tone };
}

export function control(snapshot: NativeSnapshot, caps: Capabilities, id: string) {
  const spec = dictionary.get(id)!;
  const cap = caps[id];
  const value = snapshot.params[id];
  const available = writable(cap) && cap !== undefined;
  // 先求交集，再向内收至参数字典的有效步进。
  const scale = 1 / spec.step;
  const min = available ? Math.ceil(Math.max(spec.min, cap.range[0]!) * scale) / scale : spec.min;
  const max = available ? Math.floor(Math.min(spec.max, cap.range[1]!) * scale) / scale : spec.max;
  const editable = available && min < max && value !== undefined && value >= min && value <= max;
  return { ...spec, min, max, value, editable };
}

export function flatPatch(snapshot: NativeSnapshot, caps: Capabilities): Patch | undefined {
  if (snapshot.params.graphic31 !== 0) return;
  const patch: Patch = {};
  for (const { id } of bands) {
    if (snapshot.params[id] === undefined) return;
    if (snapshot.params[id] !== 0) patch[id] = 0;
  }
  // 缺少任一变更项的授权时，不能偷偷只复位部分频段。
  try {
    transaction(snapshot, caps, patch, "flat");
    return patch;
  } catch {
    return;
  }
}
