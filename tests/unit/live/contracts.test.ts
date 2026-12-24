import { describe, expect, it } from "vitest";
import presets from "../../../contracts/live/presets.v1.json";
import parameters from "../../../contracts/live/parameters.v1.json";
import { dictionary, listening, preset } from "../../../src/core/live/parameters";

const factors = { light: 0.5, standard: 1, strong: 1.5 } as const;

describe("Live 版本化契约", () => {
  it("参数字典与 TS 控件定义的范围、步长、默认值一致", () => {
    expect(parameters.version).toBe(1);
    expect(parameters.schemaVersion).toBe(1);
    const ids = parameters.parameters.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(dictionary.size);
    for (const spec of parameters.parameters) {
      const control = dictionary.get(spec.id);
      expect(control, spec.id).toBeDefined();
      expect({ min: spec.min, max: spec.max, step: spec.step, default: spec.default }).toEqual({
        min: control!.min,
        max: control!.max,
        step: control!.step,
        default: control!.default,
      });
    }
  });

  it("预设契约逐值等于 TS 听音预设的轻/标准/强输出", () => {
    expect(Object.keys(presets.presets)).toEqual(Object.keys(listening));
    for (const id of Object.keys(listening)) {
      for (const [level, factor] of Object.entries(factors)) {
        expect(
          presets.presets[id as keyof typeof presets.presets][level as keyof typeof factors],
          `${id}/${level}`,
        ).toEqual(preset(id, factor));
      }
    }
  });

  it("每个非直通预设的强度严格递增且不写入路由、监听或录音发送参数", () => {
    const protectedKeys = [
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
    ];
    const distance = (id: string, factor: number) => {
      const patch = preset(id, factor);
      return Object.entries(patch).reduce((sum, [key, value]) => {
        const base = key === "width" ? 100 : key === "ratio" ? 1 : 0;
        return sum + Math.abs(value - base);
      }, 0);
    };
    for (const id of Object.keys(listening)) {
      if (id !== "flat") {
        expect(distance(id, 0.5), `${id} 轻 < 标准`).toBeLessThan(distance(id, 1));
        expect(distance(id, 1), `${id} 标准 < 强`).toBeLessThan(distance(id, 1.5));
      }
      for (const key of protectedKeys) expect(Object.hasOwn(preset(id, 1), key), `${id}/${key}`).toBe(false);
      const patch = preset(id, 1);
      for (const [key, value] of Object.entries(patch)) {
        const spec = dictionary.get(key);
        expect(spec, `${id}/${key}`).toBeDefined();
        expect(Number.isFinite(value), `${id}/${key} 非有限`).toBe(true);
        expect(value, `${id}/${key} 下界`).toBeGreaterThanOrEqual(spec!.min);
        expect(value, `${id}/${key} 上界`).toBeLessThanOrEqual(spec!.max);
      }
    }
  });
});
