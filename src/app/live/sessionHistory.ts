import type { Patch } from "../../core/live/parameters";

export interface Edit {
  index: number;
  before: Patch;
  after: Patch;
  frame: string;
  source: string;
  scene?: { before: Patch[]; after: Patch[] };
}

// 拖动未改变任何参数时保留原有的撤销和重做栈。
export function gestureChange(before: Patch, after: Patch, params: Patch) {
  const startValues: Patch = {},
    endValues: Patch = {};
  let changed = false;
  for (const key of Object.keys(after)) {
    const start = before[key] ?? params[key]!,
      end = after[key]!;
    startValues[key] = start;
    endValues[key] = end;
    if (start !== end) changed = true;
  }
  return changed ? { before: startValues, after: endValues } : null;
}
