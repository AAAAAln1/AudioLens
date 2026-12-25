import { describe, expect, it } from "vitest";
import { defaults, preset, type Patch } from "../../../src/core/live/parameters";
import {
  effectPatch,
  effectSpecs,
  effectState,
  effectStates,
  removeEffectPatch,
} from "../../../src/core/live/webEffects";

function base() {
  return { ...defaults() };
}

describe("网页单项效果", () => {
  it("三档强度从基线合成，重复进入或改强度不叠加第二份增益", () => {
    const neutral = base();
    expect(effectPatch("clarity", 2, neutral)).toEqual({ speech: 6 });
    expect(effectPatch("clarity", 2, { ...neutral, speech: 6 })).toEqual({ speech: 6 });
    expect(effectPatch("clarity", 1, { ...neutral, speech: 6 })).toEqual({ speech: 6 });
    expect(effectPatch("bass", 3, neutral)).toEqual({ bass: 9 });
    expect(effectPatch("soft", 2, neutral)).toEqual({ treble: -4 });
    expect(effectPatch("soft", 2, { ...neutral, treble: -6 })).toEqual({ treble: -6 });
    expect(effectPatch("wide", 1, neutral)).toEqual({ width: 115 });
    expect(effectPatch("steady", 3, neutral)).toEqual({ auto: 1, target: -20 });
    expect(effectPatch("deess", 1, neutral)).toEqual({ essOn: 1, ess: 7000 });
    for (const spec of effectSpecs) {
      for (const level of [1, 2, 3] as const) {
        const patch = effectPatch(spec.id, level, neutral);
        expect(Object.keys(patch).sort()).toEqual([...spec.keys].sort());
      }
      expect(() => effectPatch(spec.id, 4 as never, neutral)).toThrow("INVALID_PARAM");
    }
  });

  it("移除单项只还原该效果拥有的节点，其他节点保持不动", () => {
    const neutral = base();
    const film: Patch = { ...preset("film", 1) };
    const clarity = { ...film, ...effectPatch("clarity", 2, film) };
    expect(clarity.speech).toBe(6);
    const steady = { ...clarity, ...effectPatch("steady", 2, film) };
    expect(steady).toMatchObject({ speech: 6, auto: 1, target: -18, compOn: 1, threshold: -14, ratio: 1.2 });
    const withoutClarity = { ...steady, ...removeEffectPatch("clarity", film, steady) };
    expect(withoutClarity).toMatchObject({ speech: film.speech, auto: 1, target: -18, compOn: 1 });
    const withoutSteady = { ...withoutClarity, ...removeEffectPatch("steady", film, withoutClarity) };
    expect(withoutSteady).toMatchObject({ speech: film.speech, auto: 0, target: -18, compOn: 1 });
    const single = { ...neutral, ...effectPatch("soft", 2, neutral) };
    expect(removeEffectPatch("soft", neutral, single)).toEqual({ treble: 0 });
  });

  it("效果状态由当前参数与基线推导，方向不符或未偏离基线均为未启用", () => {
    const neutral = base();
    expect(effectState("clarity", neutral, neutral)).toEqual({ active: false, level: 0, custom: false });
    expect(effectState("clarity", { ...neutral, speech: 6 }, neutral)).toEqual({ active: true, level: 2, custom: false });
    expect(effectState("clarity", { ...neutral, speech: 3 }, neutral)).toEqual({ active: true, level: 0, custom: true });
    expect(effectState("clarity", { ...neutral, speech: -3 }, neutral).active).toBe(false);
    expect(effectState("soft", { ...neutral, treble: -4 }, neutral)).toEqual({ active: true, level: 2, custom: false });
    expect(effectState("soft", { ...neutral, treble: 4 }, neutral).active).toBe(false);
    expect(effectState("wide", { ...neutral, width: 115 }, neutral)).toEqual({ active: true, level: 1, custom: false });
    expect(effectState("wide", { ...neutral, width: 140 }, neutral)).toEqual({ active: true, level: 0, custom: true });
    expect(effectState("wide", { ...neutral, width: 90 }, neutral).active).toBe(false);
    expect(effectState("steady", { ...neutral, auto: 1, target: -18 }, neutral)).toEqual({
      active: true,
      level: 2,
      custom: false,
    });
    expect(effectState("deess", { ...neutral, essOn: 1, ess: 6000 }, neutral)).toEqual({
      active: true,
      level: 2,
      custom: false,
    });
    const film = { ...preset("film", 1) };
    expect(effectState("clarity", film, film).active).toBe(false);
    expect(effectState("clarity", { ...film, speech: 6 }, film)).toEqual({ active: true, level: 2, custom: false });
    expect(effectStates({ ...neutral, bass: 6, auto: 1, target: -18 }, neutral)).toMatchObject([
      { id: "clarity", state: { active: false, level: 0, custom: false } },
      { id: "bass", state: { active: true, level: 2, custom: false } },
      { id: "soft", state: { active: false, level: 0, custom: false } },
      { id: "steady", state: { active: true, level: 2, custom: false } },
      { id: "wide", state: { active: false, level: 0, custom: false } },
      { id: "deess", state: { active: false, level: 0, custom: false } },
    ]);
  });
});
