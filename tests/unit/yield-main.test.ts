import { describe, expect, it } from "vitest";
import { yieldToMain } from "../../src/app/yield-main";

describe("yieldToMain", () => {
  it("让出事件循环后继续执行", async () => {
    let resumed = false;
    const pending = yieldToMain().then(() => {
      resumed = true;
    });
    expect(resumed).toBe(false);
    await pending;
    expect(resumed).toBe(true);
  });
});
