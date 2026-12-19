import { describe, expect, it, vi } from "vitest";
import { useBuiltInPreset } from "../../src/app/useBuiltInPreset";
import { createDefaultState } from "../../src/core/params/defaults";
import type { ParamState } from "../../src/core/params/types";
import type { ProcessResult } from "../../src/core/process/types";
import type { VerifyReport } from "../../src/core/verify/types";

/**
 * 构造验证报告。
 *
 * @returns 报告
 */
function report(): VerifyReport {
  return {
    schemaVersion: 1,
    loudnessMatchGainDb: 0.4,
    metrics: [
      {
        key: "lufs",
        label: "综合响度",
        before: -15.5,
        after: -16,
        delta: -0.5,
        unit: "LUFS",
        direction: "target",
        status: "pass",
      },
      {
        key: "truePeak",
        label: "真峰值",
        before: -10.3,
        after: -6.9,
        delta: 3.4,
        unit: "dBTP",
        direction: "target",
        status: "pass",
      },
    ],
    overallStatus: "pass",
  };
}

/**
 * 构造宿主。
 *
 * @param cancelled 是否取消
 * @returns 宿主与记录
 */
function host(cancelled = false) {
  let params = createDefaultState();
  const applied: ParamState[] = [];
  const invalidated: string[] = [];
  return {
    applied,
    invalidated,
    deps: {
      getParams: (): ParamState => params,
      applyParams: vi.fn(async (next: ParamState) => {
        applied.push(next);
        if (!cancelled) {
          params = next;
        }
        return { cancelled, result: cancelled ? null : ({} as ProcessResult) };
      }),
      setParams: vi.fn((next: ParamState) => {
        params = next;
      }),
      invalidateResult: vi.fn((reason: string) => {
        invalidated.push(reason);
      }),
      getVerifyReport: () => (cancelled ? null : report()),
      isBusy: () => false,
    },
  };
}

describe("内置预设用例", () => {
  it("应用预设写入参数、生成指标摘要并支持撤销", async () => {
    const fixture = host();
    const preset = useBuiltInPreset(fixture.deps);
    await preset.apply("general-enhance");
    expect(fixture.deps.applyParams).toHaveBeenCalledTimes(1);
    expect(fixture.applied[0]?.["loudness.targetLufs"]?.value).toBe(-16);
    expect(preset.activeId.value).toBe("general-enhance");
    expect(preset.undoAvailable.value).toBe(true);
    expect(preset.resultSummary.value).toContain("通用音质增强");
    expect(preset.resultSummary.value).toContain("LUFS");
    preset.undo();
    expect(fixture.deps.setParams).toHaveBeenCalledTimes(1);
    expect(fixture.invalidated.length).toBe(1);
    expect(preset.activeId.value).toBeNull();
    expect(preset.undoAvailable.value).toBe(false);
    expect(preset.note.value).toContain("已撤销内置预设");
  });

  it("再次确认增强时使用新强度且保留撤销快照", async () => {
    const fixture = host();
    const preset = useBuiltInPreset(fixture.deps);
    await preset.apply("deess");
    await preset.apply("deess", "strong");
    expect(fixture.deps.applyParams).toHaveBeenCalledTimes(2);
    const strong = fixture.applied[1]?.["deEsser.rangeDb"]?.value as number;
    const standard = fixture.applied[0]?.["deEsser.rangeDb"]?.value as number;
    expect(Math.abs(strong)).toBeGreaterThanOrEqual(Math.abs(standard));
    expect(preset.undoAvailable.value).toBe(true);
  });

  it("处理取消时保留预设状态并给出提示", async () => {
    const fixture = host(true);
    const preset = useBuiltInPreset(fixture.deps);
    await preset.apply("podcast");
    expect(preset.note.value).toContain("处理已取消");
    expect(preset.resultSummary.value).toContain("处理已取消");
    preset.reset();
    expect(preset.undoAvailable.value).toBe(false);
    expect(preset.note.value).toBeNull();
  });

  it("未知预设与忙碌状态不产生副作用", async () => {
    const fixture = host();
    const preset = useBuiltInPreset(fixture.deps);
    await preset.apply("nope");
    expect(fixture.deps.applyParams).not.toHaveBeenCalled();
    const busy = useBuiltInPreset({ ...fixture.deps, isBusy: () => true });
    await busy.apply("general-enhance");
    expect(fixture.deps.applyParams).not.toHaveBeenCalled();
  });
});
