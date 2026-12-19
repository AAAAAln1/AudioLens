import { describe, expect, it } from "vitest";
import { cloneValue, createDefaultState } from "../../src/core/params/defaults";
import { PARAM_SCHEMA } from "../../src/core/params/schema/index";
import {
  applyModelProposal,
  getProvenanceSummary,
  getValue,
  markDerived,
  resetAll,
  resetValue,
  setValue,
  snapshot,
} from "../../src/core/params/store";

describe("参数状态存储", () => {
  it("默认状态覆盖全部参数且来源为 default", () => {
    const state = createDefaultState();
    expect(Object.keys(state)).toHaveLength(PARAM_SCHEMA.length);
    for (const definition of PARAM_SCHEMA) {
      expect(state[definition.key]?.source).toBe("default");
      expect(state[definition.key]?.reason).toBeNull();
      expect(state[definition.key]?.value).toEqual(definition.default);
    }
  });

  it("getValue 读取已知键，未知键抛出 PARAM_UNKNOWN_KEY", () => {
    const state = createDefaultState();
    expect(getValue(state, "loudness.targetLufs").value).toBe(-16);
    try {
      getValue(state, "nope");
      expect.unreachable();
    } catch (error) {
      expect((error as { code?: string }).code).toBe("PARAM_UNKNOWN_KEY");
    }
  });

  it("setValue 返回新状态、记录来源与理由、不修改旧状态", () => {
    const state = createDefaultState();
    const next = setValue(state, "loudness.targetLufs", -14, "user", "用户希望更响");
    expect(next).not.toBe(state);
    expect(next["loudness.targetLufs"]?.value).toBe(-14);
    expect(next["loudness.targetLufs"]?.source).toBe("user");
    expect(next["loudness.targetLufs"]?.reason).toBe("用户希望更响");
    expect(state["loudness.targetLufs"]?.value).toBe(-16);
  });

  it("setValue 对数组做深拷贝", () => {
    const state = createDefaultState();
    const target = Array.from({ length: 17 }, () => 0);
    const next = setValue(state, "eq.target", target);
    const stored = next["eq.target"]?.value as number[];
    stored[0] = 99;
    expect((next["eq.target"]?.value as number[])[0]).toBe(99);
    expect(target[0]).toBe(0);
  });

  it("setValue 拒绝未知键与非法值", () => {
    const state = createDefaultState();
    expect(() => setValue(state, "unknown.key", 1)).toThrow();
    expect(() => setValue(state, "eq.iterations", 99)).toThrow();
    expect(() => setValue(state, "eq.enabled", "yes")).toThrow();
    expect(() => setValue(state, "eq.target", [1, 2, 3])).toThrow();
  });

  it("setValue 执行交叉约束", () => {
    const state = createDefaultState();
    expect(() => setValue(state, "output.bitDepth", "32")).toThrow();
    const withoutDither = setValue(state, "output.dither", "none");
    const bitDepth32 = setValue(withoutDither, "output.bitDepth", "32");
    expect(bitDepth32["output.bitDepth"]?.value).toBe("32");
    expect(() => setValue(createDefaultState(), "global.processingMode", "preview")).toThrow();
  });

  it("resetValue 与 resetAll 恢复默认", () => {
    const state = setValue(createDefaultState(), "eq.iterations", 4);
    const reset = resetValue(state, "eq.iterations");
    expect(reset["eq.iterations"]?.value).toBe(2);
    expect(reset["eq.iterations"]?.source).toBe("default");
    const all = resetAll();
    expect(all["eq.iterations"]?.value).toBe(2);
    expect(() => resetValue(state, "unknown.key")).toThrow();
  });

  it("resetValue 校验交叉约束", () => {
    let state = createDefaultState();
    state = setValue(state, "peak.softClipCeiling", 0.9);
    state = setValue(state, "peak.limiterMarginDb", 0.7);
    expect(() => resetValue(state, "peak.softClipCeiling")).toThrow();
  });

  it("snapshot 为独立深拷贝", () => {
    const state = createDefaultState();
    const copy = snapshot(state);
    (copy["eq.target"]?.value as number[])[0] = 999;
    copy["loudness.targetLufs"] = { value: -9, source: "user", reason: null };
    expect((state["eq.target"]?.value as number[])[0]).not.toBe(999);
    expect(state["loudness.targetLufs"]?.value).toBe(-16);
  });

  it("getProvenanceSummary 统计四种来源", () => {
    let state = createDefaultState();
    state = setValue(state, "loudness.targetLufs", -14, "user", null);
    state = setValue(state, "eq.iterations", 3, "model", "模型建议");
    state = markDerived(state, ["eq.step"], "由测量推导");
    const summary = getProvenanceSummary(state);
    expect(summary.user).toBe(1);
    expect(summary.model).toBe(1);
    expect(summary.derived).toBe(2);
    expect(summary.default).toBe(PARAM_SCHEMA.length - 4);
  });

  it("markDerived 标记来源，未知键抛出", () => {
    const state = createDefaultState();
    const next = markDerived(state, ["eq.iterations", "eq.step"], "推导");
    expect(next["eq.iterations"]?.source).toBe("derived");
    expect(next["eq.step"]?.reason).toBe("推导");
    expect(() => markDerived(state, ["unknown.key"], "x")).toThrow();
    const missing = createDefaultState() as Record<string, { value: unknown; source: string; reason: null }>;
    delete missing["eq.step"];
    expect(() => markDerived(missing as never, ["eq.step"], "x")).toThrow();
  });

  it("applyModelProposal 先校验后整体写入", () => {
    const state = createDefaultState();
    const next = applyModelProposal(state, {
      "loudness.targetLufs": { value: -14, reason: "目标更响" },
      "eq.iterations": { value: 3, reason: null },
    });
    expect(next["loudness.targetLufs"]?.value).toBe(-14);
    expect(next["loudness.targetLufs"]?.source).toBe("model");
    expect(next["eq.iterations"]?.source).toBe("model");
    expect(state["loudness.targetLufs"]?.value).toBe(-16);
  });

  it("applyModelProposal 拒绝未知键、非法值与交叉冲突且不部分写入", () => {
    const state = createDefaultState();
    expect(() => applyModelProposal(state, { "unknown.key": { value: 1, reason: null } })).toThrow();
    expect(() => applyModelProposal(state, { "eq.iterations": { value: 99, reason: null } })).toThrow();
    expect(() => applyModelProposal(state, { "output.bitDepth": { value: "32", reason: null } })).toThrow();
    expect(state["output.bitDepth"]?.value).toBe("24");
    expect(() => applyModelProposal(state, { "eq.enabled": { value: true, reason: 42 as never } })).toThrow();
    expect(() =>
      applyModelProposal(state, {
        "loudness.targetLufs": { value: -14, reason: "ok" },
        "eq.iterations": { value: 99, reason: "bad" },
      }),
    ).toThrow();
    expect(state["loudness.targetLufs"]?.value).toBe(-16);
  });

  it("cloneValue 深拷贝数组", () => {
    const input = [1, 2, 3];
    const copy = cloneValue(input);
    copy[0] = 9;
    expect(input[0]).toBe(1);
  });
});
