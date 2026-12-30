/**
 * L01/L02 Live 本地规则：明确数值一套、模糊耐听两套/零套、半量按原点步进。
 */
import { describe, expect, it } from "vitest";
import { parseNativeIntent } from "../../../src/core/live/assistantRules";
import { resolvePreferences } from "../../../src/core/agent/vnext/preference-resolve";
import {
  buildLiveProposal,
  deriveHalfTargets,
  parseLiveNumeric,
  type LiveControlInfo,
  type LiveNumericParam,
} from "../../../src/core/live/liveProposals";

function controls(overrides: Partial<Record<LiveNumericParam, Partial<LiveControlInfo>>> = {}) {
  const base: Record<LiveNumericParam, LiveControlInfo> = {
    speech: { editable: true, min: -12, max: 12, step: 0.1, current: 2, unit: "dB", label: "人声" },
    bass: { editable: true, min: -12, max: 12, step: 0.1, current: 0, unit: "dB", label: "低音" },
    treble: { editable: true, min: -12, max: 12, step: 0.1, current: 0, unit: "dB", label: "高频" },
    width: { editable: true, min: 0, max: 200, step: 1, current: 100, unit: "%", label: "空间宽度" },
  };
  return (param: LiveNumericParam): LiveControlInfo | null => {
    const value = { ...base[param], ...(overrides[param] ?? {}) };
    return value;
  };
}

describe("L01 明确数值只给一套，模糊目标给两套，问原因零套", () => {
  it("M08 盲听与临时详情只改变标签，已调低的通道不叠加记忆偏置", () => {
    const preferences = resolvePreferences({ mode: "live" }, []);
    const hint = {
      sourceDimension: "high_tone",
      direction: "treble",
      sign: "less",
      strength: "moderate",
      recordId: "local",
      revision: 1,
      scope: "common",
      summary: "高频柔和",
      crossMode: true,
    } as const;
    const settings = { ...preferences, hints: [hint], interactions: { detail: "concise", blindLabels: "on" } } as const;
    const trial = (text: string, current = 0) =>
      buildLiveProposal({ text, control: controls({ treble: { current } }), preferences: settings });
    const blind = trial("想耐听一点");
    expect(blind.candidates.map((c) => c.label)).toEqual(["盲听", "盲听"]);
    expect(blind.message).not.toContain("dB");
    const detailed = trial("想耐听一点，这次看技术细节");
    expect(detailed.message).toContain("dB");
    expect(detailed.candidates.map((c) => c.patch)).toEqual(blind.candidates.map((c) => c.patch));
    expect(blind.candidates[0]?.patch).toEqual({ treble: -2 });
    expect(trial("想耐听一点", -1).candidates[0]?.patch).toEqual({ treble: -2.5 });
    expect(trial("高频调到 1 dB").candidates[0]?.patch).toEqual({ treble: 1 });
  });

  it("人声提高 1 dB：精确一套且相对当前值；调到绝对含义不同", () => {
    const relative = buildLiveProposal({ text: "人声提高 1 dB", control: controls() });
    expect(relative.kind).toBe("single");
    expect(relative.candidates).toEqual([{ id: "c1", label: "人声 3dB", patch: { speech: 3 } }]);
    const absolute = buildLiveProposal({ text: "人声调到 1 dB", control: controls() });
    expect(absolute.candidates[0]?.patch).toEqual({ speech: 1 });
    expect(parseLiveNumeric("人声提高 1 dB")).toEqual({ param: "speech", mode: "relative", value: 1 });
    expect(parseLiveNumeric("低音降低 2.5 dB")).toEqual({ param: "bass", mode: "relative", value: -2.5 });
    expect(parseNativeIntent("高频提高 1.5 dB")).toMatchObject({ kind: "numeric", param: "treble", value: 1.5 });
  });

  it("步长、范围、单位或设备不支持时说明原因并给可选范围，不偷换成默认量", () => {
    const step = buildLiveProposal({ text: "人声提高 0.25 dB", control: controls() });
    expect(step.kind).toBe("none");
    expect(step.message).toContain("步长 0.1dB");
    expect(step.message).toContain("-12–12dB");
    const range = buildLiveProposal({ text: "人声提高 20 dB", control: controls() });
    expect(range.kind).toBe("none");
    expect(range.message).toContain("超出可调范围");
    const unit = buildLiveProposal({ text: "人声提高 1 %", control: controls() });
    expect(unit.kind).toBe("none");
    expect(unit.message).toContain("dB");
    const unsupported = buildLiveProposal({
      text: "人声提高 1 dB",
      control: controls({ speech: { editable: false } }),
    });
    expect(unsupported.kind).toBe("none");
    expect(unsupported.message).toContain("不支持");
    const same = buildLiveProposal({ text: "人声调到 2 dB", control: controls() });
    expect(same.kind).toBe("none");
    expect(same.message).toContain("没有变化");
    const forbidden = parseNativeIntent("把输入增益提高 1 dB");
    expect(forbidden.kind).not.toBe("numeric");
  });

  it("想耐听一点：同基线两套可比较的高频设置，仅可编辑节点；受限时只给一套", () => {
    const proposal = buildLiveProposal({ text: "想耐听一点", control: controls() });
    expect(proposal.kind).toBe("two");
    expect(proposal.candidates).toHaveLength(2);
    expect(proposal.candidates[0]?.patch).toEqual({ treble: -1.5 });
    expect(proposal.candidates[1]?.patch).toEqual({ treble: -3 });
    expect(proposal.candidates[0]?.patch["speech"]).toBeUndefined();
    expect(parseNativeIntent("想耐听一点")).toEqual({ kind: "comfort" });
    const nearBoundary = buildLiveProposal({
      text: "想耐听一点",
      control: controls({ treble: { current: -11.5 } }),
    });
    expect(nearBoundary.kind).toBe("single");
    expect(nearBoundary.candidates).toHaveLength(1);
    const impossible = buildLiveProposal({
      text: "想耐听一点",
      control: controls({ treble: { editable: false } }),
    });
    expect(impossible.kind).toBe("none");
    expect(impossible.candidates).toEqual([]);
  });

  it("问原因/诊断零套：不生成方案不改参数", () => {
    expect(parseNativeIntent("怎么没区别")).toEqual({ kind: "diagnose" });
    const proposal = buildLiveProposal({ text: "怎么没区别", control: controls() });
    expect(proposal.kind).toBe("none");
    expect(proposal.candidates).toEqual([]);
  });
});

describe("L02 再轻一半：按原点与步进量化的连续确认值", () => {
  it("2 → 4 后减半到 3，再减到 2.5；收窄后再减半回到中间值", () => {
    const control = (key: string): LiveControlInfo | null =>
      key === "speech" ? { editable: true, min: -12, max: 12, step: 0.1, current: 0, unit: "dB", label: "人声" } : null;
    const first = deriveHalfTargets({ current: { speech: 4 }, origin: { speech: 2 }, control });
    expect(first.patch).toEqual({ speech: 3 });
    const second = deriveHalfTargets({ current: { speech: 3 }, origin: { speech: 2 }, control });
    expect(second.patch).toEqual({ speech: 2.5 });
    const third = deriveHalfTargets({ current: { speech: 2.5 }, origin: { speech: 2 }, control });
    expect(third.patch).toEqual({ speech: 2.3 });
    // 已回原点时没有可减半幅度。
    expect(deriveHalfTargets({ current: { speech: 2 }, origin: { speech: 2 }, control }).patch).toEqual({});
    // 保护项不参与减半。
    expect(
      deriveHalfTargets({ current: { speech: 4 }, origin: { speech: 2 }, control, protectedKeys: ["speech"] }).patch,
    ).toEqual({});
    // 开关型参数跳过。
    const toggles = (key: string): LiveControlInfo | null =>
      key === "bypass" ? { editable: true, min: 0, max: 1, step: 1, current: 1, unit: "", label: "旁路" } : null;
    expect(deriveHalfTargets({ current: { bypass: 1 }, origin: { bypass: 0 }, control: toggles }).patch).toEqual({});
  });
});
