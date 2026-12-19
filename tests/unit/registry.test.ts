import { describe, expect, it } from "vitest";
import {
  getModule,
  getModulesByStage,
  MODULE_REGISTRY,
  REGISTRY_VERSION,
  validateRegistry,
} from "../../src/core/modules/registry";
import { PARAM_SCHEMA } from "../../src/core/params/schema/index";

describe("模块注册表", () => {
  it("注册表校验通过且覆盖 19 个阶段", () => {
    const result = validateRegistry();
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(REGISTRY_VERSION).toBe(1);
    const stages = MODULE_REGISTRY.map((module) => module.stage).sort((a, b) => a - b);
    expect(stages).toEqual(Array.from({ length: 19 }, (_, index) => index));
  });

  it("模块参数全部存在于 Schema", () => {
    const keys = new Set(PARAM_SCHEMA.map((definition) => definition.key));
    for (const module of MODULE_REGISTRY) {
      for (const key of module.params) {
        expect(keys.has(key)).toBe(true);
      }
    }
  });

  it("getModulesByStage 按阶段升序且 getModule 可查询", () => {
    const ordered = getModulesByStage();
    expect(ordered.map((module) => module.stage)).toEqual(Array.from({ length: 19 }, (_, index) => index));
    expect(getModule("denoise").stage).toBe(4);
    expect(() => getModule("missing")).toThrow();
  });

  it("非法注册表可被识别", () => {
    const result = validateRegistry({ params: [{ key: "eq.enabled" }] });
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });
});
