import { describe, expect, it } from "vitest";
import { PARAM_SCHEMA } from "../../../src/core/params/schema/index";
import { pickControl, type ControlKind } from "../../../src/ui/params/control-kind";

describe("pickControl", () => {
  it("173 个参数的控件分类总和与分布固定", () => {
    const counts = new Map<ControlKind, number>();
    for (const definition of PARAM_SCHEMA) {
      const kind = pickControl(definition);
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
    expect(total).toBe(173);
    expect(counts.get("toggle")).toBe(30);
    expect(counts.get("segmented")).toBe(20);
    expect(counts.get("band")).toBe(4);
    expect(counts.get("fader")).toBe(4);
    expect(counts.get("stepper")).toBe(30);
    expect(counts.get("knob")).toBe(85);
    expect(counts.get("menu")).toBeUndefined();
    expect(counts.get("text")).toBeUndefined();
  });

  it("关键参数逐个符合预期", () => {
    const expected: Readonly<Record<string, ControlKind>> = {
      "loudness.targetLufs": "knob",
      "loudness.targetTruePeakDbtp": "knob",
      "eq.step": "knob",
      "dynamics.maxBoostDb": "knob",
      "eq.iterations": "stepper",
      "dynamics.attackSamples": "stepper",
      "eq.smoothingBins": "stepper",
      "dynamicEq.bandCount": "stepper",
      "saturation.mix": "fader",
      "declip.blend": "fader",
      "peak.clipMix": "fader",
      "eq.enabled": "toggle",
      "eq.fixedGain": "toggle",
      "filter.autoRepair": "toggle",
      "output.bitDepth": "segmented",
      "saturation.type": "segmented",
      "eq.target": "band",
      "dynamics.crossoverHz": "band",
    };
    for (const [key, kind] of Object.entries(expected)) {
      const definition = PARAM_SCHEMA.find((item) => item.key === key);
      expect(definition, key).toBeDefined();
      expect(pickControl(definition!), key).toBe(kind);
    }
  });
});
