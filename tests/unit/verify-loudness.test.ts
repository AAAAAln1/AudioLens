import { describe, expect, it } from "vitest";
import { computeMatchGainDb } from "../../src/core/verify/loudness-match";

describe("等响度增益", () => {
  it("gainDb = lufsA - lufsB，误差为 0", () => {
    expect(computeMatchGainDb(-14, -16)).toBe(2);
    expect(computeMatchGainDb(-20, -14)).toBe(-6);
    expect(computeMatchGainDb(-16, -16)).toBe(0);
  });

  it("钳制在 ±24 dB", () => {
    expect(computeMatchGainDb(-5, -40)).toBe(24);
    expect(computeMatchGainDb(-40, -5)).toBe(-24);
  });

  it("-Infinity 或 NaN 时返回 0", () => {
    expect(computeMatchGainDb(-Infinity, -16)).toBe(0);
    expect(computeMatchGainDb(-16, -Infinity)).toBe(0);
    expect(computeMatchGainDb(Number.NaN, -16)).toBe(0);
  });
});
