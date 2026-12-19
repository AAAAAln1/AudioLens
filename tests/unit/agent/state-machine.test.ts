import { describe, expect, it } from "vitest";
import { canTransition, createStateMachine, ALLOWED_TRANSITIONS } from "../../../src/core/agent/state-machine";
import type { AgentStage } from "../../../src/core/agent/types";

const STAGES = Object.keys(ALLOWED_TRANSITIONS) as AgentStage[];

describe("Agent 状态机", () => {
  it("全部允许转移均可执行", () => {
    for (const from of STAGES) {
      for (const to of ALLOWED_TRANSITIONS[from]) {
        const machine = createStateMachine(from);
        machine.transition(to, "test", 1);
        expect(machine.stage).toBe(to);
        expect(machine.log).toHaveLength(1);
        expect(canTransition(from, to)).toBe(true);
      }
    }
  });

  it("非法转移被拒绝且不改变状态", () => {
    const machine = createStateMachine("idle");
    expect(() => machine.transition("done", "非法", 1)).toThrow();
    expect(machine.stage).toBe("idle");
    expect(machine.log).toHaveLength(0);
    expect(canTransition("idle", "done")).toBe(false);
  });

  it("任意状态可进入 error，error 只能回到 idle", () => {
    for (const stage of STAGES) {
      if (stage === "error") {
        continue;
      }
      expect(canTransition(stage, "error")).toBe(true);
    }
    expect(ALLOWED_TRANSITIONS.error).toEqual(["idle"]);
    expect(ALLOWED_TRANSITIONS.done).toEqual(["idle", "error"]);
  });
});
