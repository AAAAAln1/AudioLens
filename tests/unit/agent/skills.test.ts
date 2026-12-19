import { describe, expect, it } from "vitest";
import { agentDefaults, loadAgentConfig } from "../../../src/app/agent-config";
import { mergeParamStateChecked } from "../../../src/core/agent/direct";
import { evaluateGoal } from "../../../src/core/agent/goals";
import { edmImpact, subEnergyDb } from "../../../src/core/agent/skills/music";
import { AUDIO_SKILLS, loadSkills, planSkillTurn } from "../../../src/core/agent/skills/registry";
import { SKILL_IDS, type AudioSkill } from "../../../src/core/agent/skills/types";
import { createDefaultState } from "../../../src/core/params/defaults";
import { validateState } from "../../../src/core/params/validate";
import { measurementFixture } from "./measurement-fixture";

const requests = ["优化现场声场", "增强电音底鼓", "减轻底噪并去混响", "控制齿音", "对齐广播响度", "预留转码真峰值"];
const reference = measurementFixture();

function plan(text: string, overrides: Parameters<typeof measurementFixture>[0] = {}) {
  return planSkillTurn(text, measurementFixture(overrides), createDefaultState(), "product");
}

describe("内置技能加载及宿主约束", () => {
  it("全部载入、稳定排序、冻结定义和模块清单", () => {
    expect(AUDIO_SKILLS.errors).toEqual([]);
    expect(AUDIO_SKILLS.skills.map((skill) => skill.id)).toEqual(SKILL_IDS);
    expect(Object.isFrozen(AUDIO_SKILLS.skills)).toBe(true);
    for (const skill of AUDIO_SKILLS.skills) {
      expect(Object.isFrozen(skill) && Object.isFrozen(skill.modules)).toBe(true);
      expect(plan(skill.name)?.action).toBeUndefined();
      expect(plan(skill.name)?.skill?.id).toBe(skill.id);
    }
  });

  it("隔离重复、类型损坏、空匹配、有状态正则和非处理模块", () => {
    const invalid = [
      { id: "other" },
      { name: 2 },
      { instruction: [] },
      { instruction: " " },
      { modules: "eq" },
      { modules: ["output"] },
      { modules: [] },
      { match: /x*/ },
      { match: /x/g },
      { match: /x/y },
      { decide: true },
    ].map((fields) => ({ ...edmImpact, ...fields }) as AudioSkill);
    const result = loadSkills([...invalid, edmImpact, edmImpact]);
    expect(result.skills).toEqual([edmImpact]);
    expect(result.errors).toHaveLength(invalid.length + 1);
  });

  it.each([44100, 48000])("%i Hz 三档的每项参数及交叉约束均有效", (sampleRate) => {
    for (const intensity of ["轻档", "标准档", "强档"]) {
      requests.forEach((text, i) => {
        const action = plan(intensity + text, { sampleRate })?.action;
        expect(action?.goal.skillId, text).toBe(SKILL_IDS[i]);
        const { state, rejected } = mergeParamStateChecked(createDefaultState(), action!.patch);
        expect(rejected).toEqual([]);
        expect(validateState(state).ok).toBe(true);
        expect(Object.keys(action!.patch).every((key) => !/^(?:global|output|export)\./.test(key))).toBe(true);
      });
    }
  });

  it("错误决策不允许部分合并，也不向用户泄露异常详情", () => {
    const original = createDefaultState();
    const decide = edmImpact.decide;
    const invalid: AudioSkill["decide"][] = [
      (input) => ({ ...decide(input), patch: { "eq.enabled": false, "eq.unknown": 0 } }),
      (input) => ({ ...decide(input), target: { crestMin: NaN } }),
      (input) => ({ ...decide(input), tolerance: { crestMin: -1 } }),
      (input) => ({ ...decide(input), target: {} }),
      () => {
        throw new Error("untrusted");
      },
    ];
    for (const bad of invalid) {
      const turn = planSkillTurn(requests[1]!, reference, original, "product", [{ ...edmImpact, decide: bad }]);
      expect(turn?.action).toBeUndefined();
      expect(turn?.message).not.toContain("untrusted");
    }
    expect(original).toEqual(createDefaultState());
  });

  it("默认离线，在线配置只接受自定义模型标识", () => {
    expect(agentDefaults).toMatchObject({ enabled: false, model: "" });
    const online = { ...agentDefaults, enabled: true };
    expect(loadAgentConfig({ ...online, model: "unknown" }).config.enabled).toBe(false);
    const model = "custom:11111111-1111-4111-8111-111111111111";
    expect(loadAgentConfig({ ...online, model }).config).toMatchObject({
      model,
      enabled: true,
      endpoint: "/api/agent",
      maxRetries: 1,
    });
  });
});

describe("基础响应与拒绝边界", () => {
  it.each(["你好！", "hello", "你能做什么？", "技能列表"])("%s 在无文件时可用", (text) => {
    const turn = planSkillTurn(text, null, createDefaultState(), "product");
    expect(turn?.action).toBeUndefined();
    for (const skill of AUDIO_SKILLS.skills) expect(turn?.message).toContain(skill.name);
  });

  it("未命中交回普通规划器，缺文件给专业提示，非产品链禁止执行", () => {
    expect(plan("让声音更清晰一点")).toBeNull();
    expect(planSkillTurn("控制齿音", null, createDefaultState(), "product")?.message).toContain("先载入");
    expect(planSkillTurn("控制齿音", reference, createDefaultState(), "competition")?.action).toBeUndefined();
  });

  it.each([
    "现场还原",
    "分析如何增强电音",
    "不要优化现场感",
    "不去混响",
    "禁止去齿音",
    "增强电音可以吗？",
    "先别处理齿音",
    "讲讲现场还原的原理",
    "勿自动增强底鼓",
    "别直接优化现场感",
  ])("只读 %s", (text) => {
    expect(plan(text)?.message).toContain("仅分析");
    expect(plan(text)?.action).toBeUndefined();
  });

  it.each([
    "只增强 Drop",
    "仅处理副歌的电音",
    "第 25 秒增强电音",
    "局部去齿音",
    "选区去混响",
    "01:25 增强电音",
    "增强电音并导出",
    "去掉底噪并去齿音",
    "撤销现场还原",
  ])("拒绝范围不明确的操作 %s", (text) => {
    expect(plan(text)).not.toBeNull();
    expect(plan(text)?.action).toBeUndefined();
  });

  it("拒绝残缺、静音、非有限值以及不足一个积分块的素材", () => {
    for (const invalid of [
      { channels: 3 },
      { samplesPerChannel: 12 },
      { samplesPerChannel: Infinity },
      { lufs: -120 },
      { peakDb: -120 },
      { rmsDb: NaN },
      { silenceRatio: NaN },
      { sampleRate: 16000 },
      { bands: [] },
      { bands: { length: 17 } },
      { repair: null },
      { stereoBand: null },
      { resonances: [{ frequencyHz: Infinity, q: 4, gainDb: 7 }] },
    ]) {
      const m = { ...reference, ...invalid } as typeof reference;
      expect(planSkillTurn("去齿音", m, createDefaultState(), "product")?.action).toBeUndefined();
    }
  });

  it("音乐模板按档位隔离，改动一次提案的数组不能污染下次请求", () => {
    const first = plan("优化现场感")!.action!.patch;
    const expected = [...(first["eq.target"] as number[])];
    (first["eq.target"] as number[])[1] = 999;
    first["stereo.midWidth"] = 150;
    const second = plan("优化现场感")!.action!.patch;
    expect(second["eq.target"]).toEqual(expected);
    expect(second["stereo.midWidth"]).toBe(109);
    expect(plan("轻档优化现场感")!.action!.patch["eq.target"]).not.toEqual(expected);
  });

  it("相同提案不二次渲染", () => {
    const text = "优化现场声场";
    const { state } = mergeParamStateChecked(createDefaultState(), plan(text)!.action!.patch);
    expect(planSkillTurn(text, reference, state, "product")?.message).toContain("无需重复");
  });
});

describe("素材响应与复测", () => {
  it("整体相关度良好时仍单独保护高相位风险频带", () => {
    const stereoBand = { ...reference.stereoBand, high: { ...reference.stereoBand.high, phaseRisk: true } };
    const patch = plan("优化现场感", { stereoBand })!.action!.patch;
    expect(patch["stereo.midWidth"]).toBeGreaterThan(100);
    expect(patch["stereo.highWidth"]).toBe(100);
    expect(patch["stereo.lowWidth"]).toBe(100);
    expect(patch["dereverb.enabled"]).toBe(false);
  });

  it("单声道、近单声道、反相关及折叠损失过高均不扩宽", () => {
    for (const m of [
      { channels: 1 },
      { sideMidDb: -80 },
      { correlation: -0.1 },
      { stereoBand: { ...reference.stereoBand, monoLossDb: 3 } },
    ]) {
      expect(plan("还原现场", m)!.action!.patch["stereo.enabled"]).toBe(false);
    }
  });

  it("按功率合并次低频，低峰值因数时收窄起音增益并保留延音", () => {
    const bands = reference.bands.map((band, i) => ({ ...band, energyDb: 10 * Math.log10(i < 3 ? 0.25 : 0.25 / 14) }));
    expect(subEnergyDb({ ...reference, bands })).toBeCloseTo(10 * Math.log10(0.75), 8);
    const action = plan("增强电音但不要削低频", { bands, crestDb: 7, sampleRate: 44100 })!.action!;
    expect(action.patch).toMatchObject({
      "transient.attackDb": 1.5,
      "transient.sustainDb": 0,
      "transient.fastSamples": 66,
      "transient.slowSamples": 1323,
      "filter.autoRepair": false,
    });
    expect((action.patch["eq.target"] as number[]).slice(0, 3)).toEqual([0.6, 0.6, 0.6]);
  });

  it("单独降噪不因自相关偏高启用去混响，单独去混响不重写降噪深度", () => {
    const repair = { ...reference.repair, reverbRatio: 0.95, noiseFloorDb: -38, snrDb: 22 };
    const noise = plan("去掉底噪", { repair })!.action!;
    expect(noise.patch["dereverb.enabled"]).toBeUndefined();
    expect(noise.goal.target.reverbMax).toBeUndefined();
    expect(noise.patch["denoise.noisePercentile"]).toBe(10);
    expect(noise.goal.target.snrMin).toBe(22.5);
    const room = plan("只去混响", { repair })!.action!;
    expect(room.patch["denoise.enabled"]).toBe(false);
    expect(room.patch["denoise.maxReductionDb"]).toBeUndefined();
    expect(room.patch["dereverb.earlyPreserveSamples"]).toBe(1680);
  });

  it("没有可靠静段限制降噪深度，保护用户手调开关", () => {
    const repair = { ...reference.repair, snrDb: 1.65, reverbRatio: 0.9 };
    const params = createDefaultState();
    params["eq.enabled"] = { value: true, source: "user", reason: null };
    const turn = planSkillTurn("强档减轻底噪并去混响", { ...reference, repair }, params, "product")!;
    expect(turn.message).toContain("缺少可靠静段");
    expect(turn.action!.patch["eq.enabled"]).toBeUndefined();
    expect(turn.action!.patch["denoise.maxReductionDb"]).toBe(3);
    expect(turn.action!.goal.target.snrMin).toBeCloseTo(2.15);
    expect(
      evaluateGoal(
        turn.action!.goal,
        { ...reference, repair },
        { ...reference, repair: { ...repair, reverbRatio: 0.4 } },
        "test",
        1,
      ).success,
    ).toBe("partial");
  });

  it("按共振 Q 值筛选窄峰并根据有效电平标定分频阈值", () => {
    const turn = plan("控制齿音", {
      resonances: [
        { frequencyHz: 6200, gainDb: 12, q: 1 },
        { frequencyHz: 7351, gainDb: 6, q: 5 },
      ],
      repair: { ...reference.repair, sibilanceRatio: 0.4 },
    });
    expect(turn!.action!.patch).toMatchObject({
      "deEsser.mode": "split",
      "deEsser.frequencyHz": 7400,
      "deEsser.thresholdDb": -36,
      "deEsser.rangeDb": -4,
    });
  });

  it("音乐编码交付不重新匹配默认 EQ，保留已有手调高通和压缩", () => {
    const params = createDefaultState();
    params["filter.highPassHz"] = { value: 25, source: "user", reason: null };
    params["dynamics.enabled"] = { value: true, source: "user", reason: null };
    const action = planSkillTurn("为流媒体预留编码余量", reference, params, "product")!.action!;
    expect(action.patch["eq.enabled"]).toBe(false);
    expect(action.patch["filter.autoRepair"]).toBe(false);
    expect(action.patch["peak.clipMix"]).toBe(0);
    expect(action.patch["filter.highPassHz"]).toBeUndefined();
    expect(action.patch["dynamics.enabled"]).toBeUndefined();
    expect(action.patch["peak.limiterMarginDb"]).toBeUndefined();
  });

  it("优先明确交付值，区分真峰值上限和响度双侧容差", () => {
    const action = plan("对齐广播 −22.5 LUFS，预留 −1.2 dBTP")!.action!;
    expect(action.goal.target).toEqual({ lufs: -22.5, truePeakDbtp: -1.2 });
    const evaluate = (lufs: number, truePeakDbtp: number) =>
      evaluateGoal(action.goal, reference, { ...reference, lufs, truePeakDbtp }, "test", 1).success;
    expect(evaluate(-23, -4)).toBe("met");
    expect(evaluate(-21.99, -4)).toBe("partial");
    expect(evaluate(-23.01, -1.1)).toBe("not_met");
    expect(plan("对齐播客响度")!.action!.goal.target.lufs).toBe(-16);
    expect(plan("对齐广播响度")!.action!.goal.target.lufs).toBe(-23);
    expect(plan("为流媒体预留编码余量")!.action!.goal.target.truePeakDbtp).toBe(-2);
  });

  it.each(["对齐广播 -30 LUFS", "对齐播客 -15.3 LUFS", "设置真峰值 0 dBTP"])("整体拒绝非法目标 %s", (text) => {
    expect(plan(text)?.message).toContain("拒绝整组");
    expect(plan(text)?.action).toBeUndefined();
  });
});
