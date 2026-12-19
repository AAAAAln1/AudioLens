import { describe, expect, it } from "vitest";
import { auditModuleRegistry } from "../../src/core/modules/audit";

describe("模块注册表审计", () => {
  it("默认注册表审计通过且覆盖 19 阶段", () => {
    const result = auditModuleRegistry();
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.registryVersion).toBe(1);
    expect(result.entries).toHaveLength(19);
    expect(new Set(result.entries.map((entry) => entry.stage)).size).toBe(19);
  });

  it("缺失参数与阶段时审计失败", () => {
    const result = auditModuleRegistry(
      [
        {
          id: "a",
          name: "A",
          stage: 0,
          params: ["missing.key"],
          requires: [],
          conflicts: [],
          cpuCost: "high",
          latencySamples: 0,
          deterministic: false,
          profile: "product",
        },
      ],
      new Set(["eq.enabled"]),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.some((error) => error.includes("参数不存在"))).toBe(true);
    expect(result.errors.some((error) => error.includes("阶段未覆盖"))).toBe(true);
  });
});
