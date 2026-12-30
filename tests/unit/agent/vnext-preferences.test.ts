/**
 * P01–P04 与 M01–M08 核心：成对偏好估计、显式调整、方向网格、本机偏好表与读取解析。
 */
import { describe, expect, it, vi } from "vitest";
import {
  buildDirectionGrid,
  gridValues,
  type PreferenceGrid,
} from "../../../src/core/agent/vnext/preference-directions";
import { summarizeTaste } from "../../../src/core/agent/vnext/preference-records";
import {
  minimalPreferenceSummary,
  resolvePreferences,
  strengthToRatio,
} from "../../../src/core/agent/vnext/preference-resolve";
import {
  applyPreferenceEvent,
  createPreferenceState,
  distributionFromVotes,
  explicitChallenger,
  firstRoundPair,
  isValidPairVote,
  preferenceLikelihood,
  probabilityReferenceWins,
  replayPreferenceEvents,
  selectNextChallenger,
  suggestWiderSpacing,
  type PreferenceEvent,
  type PreferenceState,
} from "../../../src/core/agent/vnext/preferences";
import { createDefaultState } from "../../../src/core/params/defaults";
import { measurementFixture } from "./measurement-fixture";

function sibilanceGrid(max = 6): PreferenceGrid {
  return buildDirectionGrid("sibilance", {
    base: createDefaultState(),
    limits: { max, step: 0.5, useSkillDefaults: false },
  });
}

function reference(state: PreferenceState, grid: PreferenceGrid, point: number): PreferenceState {
  return applyPreferenceEvent(state, grid, { type: "reference", point });
}

function vote(
  state: PreferenceState,
  grid: PreferenceGrid,
  id: string,
  roundId: string,
  winner: number,
  loser: number,
): PreferenceState {
  return applyPreferenceEvent(state, grid, { type: "vote", vote: { id, roundId, winner, loser, at: 1 } });
}

describe("P01 成对偏好估计算例与对称性", () => {
  it("0–6 dB 齿音网格：偏好 4.5 胜过 1.5 时权重乘约 0.953/0.047 并归一化", () => {
    const grid = sibilanceGrid(6);
    expect(grid.points).toHaveLength(13);
    expect(grid.points[3]).toMatchObject({
      value: 1.5,
      u: 0.25,
      patch: { "deEsser.enabled": true, "deEsser.rangeDb": -1.5 },
    });
    expect(grid.points[9]).toMatchObject({
      value: 4.5,
      u: 0.75,
      patch: { "deEsser.enabled": true, "deEsser.rangeDb": -4.5 },
    });
    const initial = createPreferenceState(grid);
    expect(initial.weights.every((weight) => Math.abs(weight - 1 / 13) < 1e-12)).toBe(true);
    const after = vote(reference(initial, grid, 9), grid, "v1", "r1", 9, 3);
    const ratio = after.weights[9]! / after.weights[3]!;
    const expectedRatio = preferenceLikelihood(0.75, 0.25, 0.75) / preferenceLikelihood(0.75, 0.25, 0.25);
    expect(expectedRatio).toBeCloseTo(0.952574 / 0.047426, 3);
    expect(preferenceLikelihood(0.75, 0.25, 0.75)).toBeCloseTo(0.952574, 5);
    expect(preferenceLikelihood(0.75, 0.25, 0.25)).toBeCloseTo(0.047426, 5);
    expect(Math.abs(ratio - expectedRatio) / expectedRatio).toBeLessThan(1e-3);
    expect(after.weights[9]).toBeGreaterThan(after.weights[3]!);
    expect(after.weights.reduce((sum, weight) => sum + weight, 0)).toBeCloseTo(1, 9);
    // 靠近胜者的理想点获得更高权重。
    expect(after.weights[10]).toBeGreaterThan(after.weights[2]!);
  });

  it("反向投票镜像；交换展示顺序不改变权重；重复事件只计一次", () => {
    const grid = sibilanceGrid(6);
    const initial = createPreferenceState(grid);
    const forward = vote(reference(initial, grid, 9), grid, "v1", "r1", 9, 3);
    const reverse = vote(reference(initial, grid, 3), grid, "v1", "r1", 3, 9);
    expect(reverse.weights[3]! / reverse.weights[9]!).toBeCloseTo(forward.weights[9]! / forward.weights[3]!, 6);
    expect(reverse.reference).toBe(3);
    // 展示顺序只是编号映射：事件携带的仍是同一网格点，权重相同。
    const swapped = vote(reference(initial, grid, 9), grid, "v2", "r1", 9, 3);
    expect(swapped.weights).toEqual(forward.weights);
    const duplicated = vote(forward, grid, "v1", "r1", 9, 3);
    expect(duplicated).toBe(forward);
    // 同一轮改选只保留新票。
    const changed = vote(forward, grid, "v2", "r1", 3, 9);
    const fresh = vote(reference(initial, grid, 9), grid, "v2", "r1", 3, 9);
    expect(changed.weights).toEqual(fresh.weights);
    expect(changed.votes).toHaveLength(1);
  });

  it("撤回、分支回退与重放得到相同参照、权重、候选与保护项", () => {
    const grid = sibilanceGrid(6);
    const initial = createPreferenceState(grid);
    const events: PreferenceEvent[] = [
      { type: "reference", point: 9 },
      { type: "vote", vote: { id: "v1", roundId: "r1", winner: 9, loser: 3, at: 1 } },
      { type: "reference", point: 8 },
    ];
    const replay = replayPreferenceEvents(grid, events);
    const sequential = events.reduce((state, event) => applyPreferenceEvent(state, grid, event), initial);
    expect(replay.weights).toEqual(sequential.weights);
    expect(replay.reference).toBe(8);
    expect(selectNextChallenger(grid, replay)).toBe(selectNextChallenger(grid, sequential));
    const withdrawn = applyPreferenceEvent(replay, grid, { type: "withdraw", roundId: "r1" });
    expect(withdrawn.votes).toHaveLength(0);
    expect(withdrawn.weights.every((weight) => Math.abs(weight - 1 / 13) < 1e-12)).toBe(true);
    expect(withdrawn.comparedPairs).toEqual([]);
    const backToPrefix = replayPreferenceEvents(grid, events.slice(0, 1));
    expect(backToPrefix.reference).toBe(9);
    expect(selectNextChallenger(grid, backToPrefix)).not.toBeNull();
  });

  it("下一轮挑战者使 |P(ref胜)−0.5| 最小，且排除已比较与已拒绝", () => {
    const grid = sibilanceGrid(6);
    const initial = createPreferenceState(grid);
    const state = vote(reference(initial, grid, 9), grid, "v1", "r1", 9, 3);
    const challenger = selectNextChallenger(grid, state)!;
    expect(challenger).not.toBe(9);
    expect(challenger).not.toBe(3);
    const eligible: number[] = [];
    for (let index = 0; index < grid.points.length; index += 1) {
      if (index === 9 || index === 3) continue;
      eligible.push(index);
    }
    const score = (index: number) => Math.abs(probabilityReferenceWins(grid, state, 9, index) - 0.5);
    for (const index of eligible) expect(score(challenger)).toBeLessThanOrEqual(score(index) + 1e-9);
    // 拒绝最不确定的候选后，下一次挑战者跳过它。
    const rejected = applyPreferenceEvent(state, grid, { type: "reject", roundId: "r1", points: [challenger] });
    const next = selectNextChallenger(grid, rejected);
    expect(next).not.toBe(challenger);
    expect(rejected.weights).toEqual(state.weights);
    expect(rejected.reference).toBe(9);
  });

  it("显式更轻/更强/一半优先于统计提案，且按步长量化", () => {
    const grid = sibilanceGrid(6);
    expect(explicitChallenger(grid, 9, "lighter")).toBe(8); // 4.5 → 4.0
    expect(explicitChallenger(grid, 8, "lighter")).toBe(7);
    expect(explicitChallenger(grid, 3, "stronger")).toBe(4);
    expect(explicitChallenger(grid, 0, "lighter")).toBeNull();
    expect(explicitChallenger(grid, 12, "stronger")).toBeNull();
    // 4 → 2，3 → 1.5（向原点取一半并量化）。
    expect(explicitChallenger(grid, 8, "half")).toBe(4);
    expect(explicitChallenger(grid, 6, "half")).toBe(3);
    expect(explicitChallenger(grid, 1, "half")).toBe(0);
    expect(explicitChallenger(grid, 4, "half", { rejected: [2] })).toBe(1);
    // 技能上限只有 2 dB 时网格重建，旧数字不再生效。
    const capped = sibilanceGrid(2);
    expect(capped.points.map((point) => point.value)).toEqual([0, 0.5, 1, 1.5, 2]);
    expect(capped.points.length).toBe(5);
  });

  it("首轮约 25%/75%，可按种子均衡展示顺序且可用合法提案替换；≤17 点覆盖端点", () => {
    const grid = sibilanceGrid(6);
    const pair = firstRoundPair(grid, { seed: 7, roundId: "r1" });
    expect(pair).toHaveLength(2);
    expect(new Set(pair).size).toBe(2);
    expect(pair.map((index) => index).sort()).toEqual([3, 9]);
    const flipped = firstRoundPair(grid, { seed: 8, roundId: "r1" });
    expect(flipped.slice().sort()).toEqual([3, 9]);
    const proposal = firstRoundPair(grid, { seed: 7, roundId: "r1", proposal: 4 });
    expect(proposal).toContain(4);
    expect(proposal).toHaveLength(2);
    const wide = gridValues(0, 18, 1);
    expect(wide.length).toBeLessThanOrEqual(17);
    expect(wide[0]).toBe(0);
    expect(wide[wide.length - 1]).toBe(18);
    expect(wide.every((value) => Number.isInteger(value))).toBe(true);
  });
});

describe("P02 非正向反馈与有效票门槛", () => {
  it("有效票需两版各至少 min(1 秒, 可听长度) 播放且同组同段同轴", () => {
    expect(
      isValidPairVote({
        audibleSeconds: 12,
        leftSeconds: 1,
        rightSeconds: 1,
        matchedGroup: true,
        sameClip: true,
        sameAxis: true,
      }),
    ).toBe(true);
    expect(
      isValidPairVote({
        audibleSeconds: 12,
        leftSeconds: 0.9,
        rightSeconds: 3,
        matchedGroup: true,
        sameClip: true,
        sameAxis: true,
      }),
    ).toBe(false);
    expect(
      isValidPairVote({
        audibleSeconds: 0.5,
        leftSeconds: 0.5,
        rightSeconds: 0.5,
        matchedGroup: true,
        sameClip: true,
        sameAxis: true,
      }),
    ).toBe(true);
    expect(
      isValidPairVote({
        audibleSeconds: 2,
        leftSeconds: 1,
        rightSeconds: 1,
        matchedGroup: false,
        sameClip: true,
        sameAxis: true,
      }),
    ).toBe(false);
    expect(
      isValidPairVote({
        audibleSeconds: 2,
        leftSeconds: 1,
        rightSeconds: 1,
        matchedGroup: true,
        sameClip: false,
        sameAxis: true,
      }),
    ).toBe(false);
    expect(
      isValidPairVote({
        audibleSeconds: 2,
        leftSeconds: 1,
        rightSeconds: 1,
        matchedGroup: true,
        sameClip: true,
        sameAxis: false,
      }),
    ).toBe(false);
  });

  it("都不合适：保留参照、排除挑战者、权重不更新；无候选时停止；听不出区别可拉大间隔", () => {
    const grid = sibilanceGrid(6);
    const initial = createPreferenceState(grid);
    const state = reference(initial, grid, 9);
    const rejected = applyPreferenceEvent(state, grid, { type: "reject", roundId: "r1", points: [6, 8] });
    expect(rejected.weights).toEqual(state.weights);
    expect(rejected.reference).toBe(9);
    expect(rejected.rejected).toEqual([6, 8]);
    const next = selectNextChallenger(grid, rejected);
    expect(next).not.toBe(6);
    expect(next).not.toBe(8);
    // 拉开同一轴：比当前 0.25 归一化间隔更远且最近的可比点。
    const wider = suggestWiderSpacing(grid, rejected, 0.25);
    expect(wider).not.toBeNull();
    expect(Math.abs(grid.points[wider!]!.u - grid.points[9]!.u)).toBeGreaterThan(0.25);
    // 全部可选点都被拒绝/比较后返回 null（暂停，不反复试算）。
    const allRejected = applyPreferenceEvent(state, grid, {
      type: "reject",
      roundId: "r2",
      points: grid.points.map((point) => point.index).filter((index) => index !== 9),
    });
    expect(selectNextChallenger(grid, allRejected)).toBeNull();
    expect(strengthToRatio("slight")).toBeLessThan(strengthToRatio("moderate"));
    expect(strengthToRatio("clear")).toBeGreaterThan(strengthToRatio("moderate"));
  });
});

describe("P03 方向网格：锁定、开关、技能保护与零自由度", () => {
  it("底噪：步长 1 dB、开关同组生效、上限来自约束；空间：风险频段锁住", () => {
    const noise = buildDirectionGrid("noise", {
      base: createDefaultState(),
      limits: { max: 8, step: 1, useSkillDefaults: false },
    });
    expect(noise.points.map((point) => point.value)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(noise.points[4]?.patch).toMatchObject({ "denoise.enabled": true, "denoise.maxReductionDb": 4 });
    expect(noise.points[0]?.patch).toMatchObject({ "denoise.enabled": false, "denoise.maxReductionDb": 0 });
    const risky = measurementFixture({
      channels: 2,
      stereoBand: {
        monoLossDb: 0.2,
        mid: { correlation: 0.2, widthDb: -3, monoLossDb: 1, phaseRisk: true },
        low: { correlation: 0.9, widthDb: -6, monoLossDb: 0, phaseRisk: false },
        high: { correlation: 0.8, widthDb: -2, monoLossDb: 0, phaseRisk: false },
      },
    });
    const space = buildDirectionGrid("space", {
      base: createDefaultState(),
      measurement: risky,
      limits: { useSkillDefaults: true },
    });
    expect(space.points.length).toBeGreaterThan(1);
    for (const point of space.points) {
      expect(point.patch["stereo.midWidth"]).toBeUndefined();
      if (point.value !== 100) expect(point.patch["stereo.highWidth"]).toBe(point.value);
    }
    const mono = buildDirectionGrid("space", {
      base: createDefaultState(),
      measurement: measurementFixture({ channels: 1 }),
      limits: { useSkillDefaults: true },
    });
    expect(mono.points).toHaveLength(1);
    expect(mono.points[0]?.patch).toEqual({});
  });

  it("冲击力受峰值/削波保护限制激进提升；清晰/温暖/耐听尊重只切不加、最大增减与锁定频带", () => {
    const loud = measurementFixture({ crestDb: 6, clipping: { count: 10, longestRun: 3, ratio: 0.002 } });
    const transient = buildDirectionGrid("transient", {
      base: createDefaultState(),
      measurement: loud,
      limits: { useSkillDefaults: true },
    });
    expect(transient.points[transient.points.length - 1]?.value).toBeLessThanOrEqual(1.5);
    const roomy = buildDirectionGrid("transient", {
      base: createDefaultState(),
      measurement: measurementFixture({ crestDb: 12, clipping: { count: 0, longestRun: 0, ratio: 0 } }),
      limits: { useSkillDefaults: true },
    });
    expect(roomy.points[roomy.points.length - 1]?.value).toBeLessThanOrEqual(4);
    const base = createDefaultState();
    const clarity = buildDirectionGrid("clarity", { base, limits: {} });
    expect(clarity.points.map((point) => point.value)).toEqual([0, 0.5, 1, 1.5]);
    const last = clarity.points[3]?.patch["eq.target"] as number[];
    const original = base["eq.target"]!.value as number[];
    expect(last[12]).toBeGreaterThan(original[12]!);
    expect(last[7]).toBeLessThan(original[7]!);
    for (let index = 0; index < 17; index += 1) {
      if ([6, 7, 8, 11, 12, 13].includes(index)) continue;
      expect(last[index]).toBe(original[index]);
    }
    const lockedBase = createDefaultState();
    lockedBase["eq.target"] = { value: [...original], source: "user", reason: null };
    const locked = buildDirectionGrid("clarity", { base: lockedBase, limits: { lockedBands: [12] } });
    expect((locked.points[3]?.patch["eq.target"] as number[])[12]).toBe(original[12]);
    const onlyCutBase = createDefaultState();
    onlyCutBase["eq.onlyCut"] = { value: true, source: "user", reason: null };
    const onlyCut = buildDirectionGrid("clarity", { base: onlyCutBase, limits: {} });
    const cutArray = onlyCut.points[3]?.patch["eq.target"] as number[];
    expect(cutArray[12]).toBe(original[12]!); // 只切不加：不提升存在感
    expect(cutArray[7]).toBeLessThan(original[7]!); // 允许衰减低中频
    const zeroBoostBase = createDefaultState();
    zeroBoostBase["eq.maxBoost"] = {
      value: original.map((_, index) => (index === 12 ? 0 : 4)),
      source: "user",
      reason: null,
    };
    const noBoost = buildDirectionGrid("clarity", { base: zeroBoostBase, limits: {} });
    expect((noBoost.points[3]?.patch["eq.target"] as number[])[12]).toBe(original[12]);
    const warmth = buildDirectionGrid("warmth", { base: createDefaultState(), limits: {} });
    expect((warmth.points[3]?.patch["eq.target"] as number[])[7]).toBeGreaterThan(original[7]!);
    const comfort = buildDirectionGrid("comfort", { base: createDefaultState(), limits: {} });
    expect((comfort.points[3]?.patch["eq.target"] as number[])[14]).toBeLessThan(original[14]!);
  });
});

describe("M04/M07 分布与摘要", () => {
  it("最小摘要仅含方向语义，不含范围/记录 ID/历史；保存分布只从中性重算一次", () => {
    const grid = sibilanceGrid(6);
    const initial = createPreferenceState(grid);
    const voted = vote(reference(initial, grid, 9), grid, "v1", "r1", 9, 3);
    const saved = distributionFromVotes(grid, voted.votes);
    expect(saved.values).toEqual(voted.weights);
    const fresh = createPreferenceState(grid, { saved });
    expect(fresh.priorApplied).toBe(true);
    const neutral = 1 / 13;
    expect(fresh.weights[9]).toBeCloseTo(0.75 * neutral + 0.25 * saved.values[9]!, 9);
    // 重复用同一保存分布初始化不会叠加。
    const again = createPreferenceState(grid, { saved });
    expect(again.weights).toEqual(fresh.weights);
    // 不相容尺度不应用先验。
    const other = sibilanceGrid(2);
    const incompatible = createPreferenceState(other, { saved });
    expect(incompatible.priorApplied).toBe(false);
    expect(incompatible.weights.every((weight) => Math.abs(weight - 1 / 5) < 1e-12)).toBe(true);
    const resolved = resolvePreferences({ mode: "live" }, [
      {
        id: "rec-voice",
        schemaVersion: 1,
        revision: 1,
        kind: "taste",
        scope: "common",
        mode: "studio",
        purpose: null,
        deviceKey: null,
        source: "explicit_statement",
        dimension: "voice_position",
        direction: "more",
        strength: "slight",
        comparisons: 0,
        distribution: null,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
      },
    ]);
    const summary = minimalPreferenceSummary(resolved.hints);
    expect(summary).toBe("人声稍近一点");
    expect(summary).not.toContain("rec");
    expect(summarizeTaste({ dimension: "comfort", direction: "more", strength: "moderate" })).toBe("声音更耐听");
    void vi;
  });
});
