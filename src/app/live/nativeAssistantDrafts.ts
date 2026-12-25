import { dictionary, type Patch } from "../../core/live/parameters";
import type { NativeIntent } from "../../core/live/assistantRules";
import type { AssistantPort } from "./nativeAssistant";
import { transaction, type NativeSnapshot } from "./nativeProtocol";
import { control } from "./systemEqualizer";

export type Change = { before: Patch; after: Patch; origin: Patch };

export function sameTarget(a: NativeSnapshot, b: NativeSnapshot) {
  return (
    a.sessionId === b.sessionId &&
    a.epoch === b.epoch &&
    a.channelId === b.channelId &&
    a.mode === b.mode &&
    a.inputId === b.inputId &&
    a.outputId === b.outputId &&
    a.micId === b.micId &&
    a.micGainDb === b.micGainDb &&
    a.outputSuppressed === b.outputSuppressed &&
    a.rate === b.rate
  );
}

export function samePatch(a: Patch, b: Patch) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

function roundStep(value: number, step: number) {
  const scale = 1 / step;
  return Number((Math.round(value * scale) / scale).toFixed(3));
}

function valueText(id: string, value: number) {
  const unit = dictionary.get(id)?.unit ?? "";
  return unit === "%" ? `${value}%` : `${value}${unit ? ` ${unit}` : ""}`;
}

function nameOf(id: string) {
  return dictionary.get(id)?.name ?? id;
}

export function formatPatch(patch: Patch) {
  return Object.entries(patch)
    .map(([id, value]) => `${nameOf(id)} ${valueText(id, value)}`)
    .join(" · ");
}

export function formatChange(before: Patch, after: Patch) {
  return Object.keys(after)
    .filter((id) => before[id] !== after[id])
    .map((id) => `${nameOf(id)} ${before[id] ?? 0} → ${valueText(id, after[id]!)}`)
    .join(" · ");
}

export function assistantDrafts(caps: AssistantPort["caps"], history: readonly Change[]) {
  function valid(s: NativeSnapshot, patch: Patch) {
    try {
      if (!patch || !Object.keys(patch).length) return false;
      transaction(s, caps.value, patch, "assistant");
      return true;
    } catch {
      return false;
    }
  }
  function pick(s: NativeSnapshot, keys: string[]) {
    const patch: Patch = {};
    for (const key of keys) patch[key] = s.params[key]!;
    return patch;
  }
  function toneDraft(intent: Extract<NativeIntent, { kind: "tone" }>, s: NativeSnapshot, peak?: number) {
    const keys: ("speech" | "width")[] = [];
    if (intent.speech) keys.push("speech");
    if (intent.width) keys.push("width");
    if (!keys.length) return "未识别调整目标，请描述人声或空间感。";
    const high = peak !== undefined && peak > Math.pow(10, -6 / 20);
    const before: Patch = {};
    const after: Patch = {};
    const origin: Patch = {};
    const last = history.at(-1);
    for (const key of keys) {
      const ctrl = control(s, caps.value, key);
      if (!ctrl.editable) return `当前设备不支持调节${key === "speech" ? "人声" : "空间宽度"}。`;
      const current = s.params[key]!;
      const direction = key === "speech" ? intent.speech! : intent.width!;
      const raw = key === "speech" ? current + (direction > 0 ? (high ? 2 : 4) : -4) : current + direction * 10;
      const target = roundStep(Math.min(ctrl.max, Math.max(ctrl.min, raw)), ctrl.step);
      if (target === current) return "当前范围或步进内没有可用的调整。";
      before[key] = current;
      after[key] = target;
      if (last && Object.hasOwn(last.after, key) && last.after[key] === current && Object.hasOwn(last.origin, key)) {
        const previousDelta = last.after[key]! - last.origin[key]!;
        const nextDelta = target - current;
        origin[key] =
          previousDelta !== 0 && Math.sign(previousDelta) === Math.sign(nextDelta) ? last.origin[key]! : current;
      } else origin[key] = current;
    }
    if (intent.speech && intent.speech > 0 && peak !== undefined && peak >= 1)
      return "输入已达满幅，请先降低音源音量。";
    if (!valid(s, after)) return "当前范围或步进内没有可用的调整。";
    return { before, after, origin } satisfies Change;
  }
  function historyDraft(kind: "half" | "more", s: NativeSnapshot, peak?: number) {
    const last = history.at(-1);
    if (!last) return kind === "half" ? "没有可减半的已保留调整。" : "没有可继续加强的已保留调整。";
    const keys = Object.keys(last.after).filter(
      (key) => last.after[key] !== last.origin[key] || last.before[key] !== last.after[key],
    );
    if (!keys.length) return "上次调整没有可调幅度。";
    const before: Patch = {};
    const after: Patch = {};
    const origin: Patch = {};
    for (const key of keys) {
      if (s.params[key] !== last.after[key]) return "上次调整已失效，请重新描述听感。";
      const ctrl = control(s, caps.value, key);
      if (!ctrl.editable) return `当前设备不支持调节${key === "speech" ? "人声" : "空间宽度"}。`;
      const current = last.after[key]!;
      const originValue = last.origin[key] ?? last.before[key]!;
      const raw = kind === "half" ? current + (current - originValue) * -0.5 : current + (current - originValue);
      const target = roundStep(Math.min(ctrl.max, Math.max(ctrl.min, raw)), ctrl.step);
      if (target === current) continue;
      before[key] = current;
      after[key] = target;
      origin[key] = originValue;
    }
    if (!Object.keys(after).length)
      return kind === "half" ? "已经回到上次调整前的状态，无需再减半。" : "当前范围或步进内没有可用的调整。";
    if (kind === "more") {
      const increases = Object.entries(after)
        .filter(([id, value]) => dictionary.get(id)?.unit === "dB" && value > before[id]!)
        .map(([id, value]) => value - before[id]!);
      if (increases.length && peak !== undefined && peak >= 1) return "输入已达满幅，请先降低音源音量。";
    }
    if (!valid(s, after)) return "当前范围或步进内没有可用的调整。";
    return { before, after, origin } satisfies Change;
  }
  function onlineDraft(result: { param: string; delta: number }, s: NativeSnapshot): Change | string {
    const ctrl = control(s, caps.value, result.param);
    if (!ctrl.editable) return `当前设备不支持调节${nameOf(result.param)}。`;
    const current = s.params[result.param]!;
    const target = roundStep(Math.min(ctrl.max, Math.max(ctrl.min, current + result.delta)), ctrl.step);
    if (target === current) return "当前范围或步进内没有可用的调整。";
    const before: Patch = { [result.param]: current };
    const after: Patch = { [result.param]: target };
    const origin: Patch = { [result.param]: current };
    const last = history.at(-1);
    if (
      last &&
      Object.hasOwn(last.after, result.param) &&
      last.after[result.param] === current &&
      Object.hasOwn(last.origin, result.param)
    ) {
      const previousDelta = last.after[result.param]! - last.origin[result.param]!;
      const nextDelta = target - current;
      if (previousDelta !== 0 && Math.sign(previousDelta) === Math.sign(nextDelta))
        origin[result.param] = last.origin[result.param]!;
    }
    if (!valid(s, after)) return "当前范围或步进内没有可用的调整。";
    return { before, after, origin } satisfies Change;
  }
  return { valid, pick, toneDraft, historyDraft, onlineDraft };
}
