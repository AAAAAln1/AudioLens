/**
 * 离散强度成对偏好估计（验收规范 7.2）：
 *
 * - 冻结基线与方向 → 有限网格 G（≤17 点），均匀先验；
 * - 用户偏好 w 胜过 l：q(z)=1/(1+exp(-6*(|z-l|-|z-w|)))，p(z) 乘 q 后归一化；
 * - 下一轮在合法、未拒绝且未比较的挑战者中选 |Σp(z)q(z,ref,c) − 0.5| 最小者；
 * - 显式“再轻一点/一半”优先于统计提案，且只在更弱方向查找；
 * - 撤回、改选、拒绝与分支回退均由事件日志确定性重放。
 */
import { hashText } from "./candidates";
import type { PreferenceGrid, PreferencePoint } from "./preference-directions";

/** 有效票（仅同一匹配组内的有效同轴对比）。 */
export interface VoteRecord {
  /** 防双击去重 ID。 */
  readonly id: string;
  readonly roundId: string;
  /** 偏好胜者（网格下标）。 */
  readonly winner: number;
  /** 落败者（网格下标）。 */
  readonly loser: number;
  readonly at: number;
}

/** 偏好事件（可重放）。 */
export type PreferenceEvent =
  | { readonly type: "vote"; readonly vote: VoteRecord }
  | { readonly type: "withdraw"; readonly roundId: string }
  | { readonly type: "reject"; readonly roundId: string; readonly points: readonly number[] }
  | { readonly type: "reference"; readonly point: number };

/** 可保存的归一化分布。 */
export interface SavedDistribution {
  readonly directionId: string;
  readonly semanticVersion: string;
  readonly step: number;
  readonly values: readonly number[];
  readonly comparisons: number;
}

/** 偏好状态。 */
export interface PreferenceState {
  readonly directionId: string;
  readonly gridId: string;
  readonly weights: readonly number[];
  readonly logWeights: readonly number[];
  /** 初始化时的对数权重（中性或兼容先验），用于事件重放。 */
  readonly baseLogWeights: readonly number[];
  readonly reference: number | null;
  readonly rejected: readonly number[];
  readonly votes: readonly VoteRecord[];
  readonly comparedPairs: readonly string[];
  readonly events: readonly PreferenceEvent[];
  /** 是否应用过保存分布先验（只初始化一次）。 */
  readonly priorApplied: boolean;
}

export interface CreatePreferenceOptions {
  /** 兼容的已保存分布：0.75 中性 + 0.25 保存分布，仅初始化一次。 */
  readonly saved?: SavedDistribution | null;
}

function sigmoid(x: number): number {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const exp = Math.exp(x);
  return exp / (1 + exp);
}

function pointU(grid: PreferenceGrid, index: number): number {
  return grid.points[index]?.u ?? 0;
}

/**
 * q(z)：理想点 z 偏好 w 胜过 l 的概率。
 *
 * @param winner 胜者归一化坐标
 * @param loser 落败者归一化坐标
 * @param ideal 理想点归一化坐标
 * @returns 概率
 */
export function preferenceLikelihood(winner: number, loser: number, ideal: number): number {
  return sigmoid(6 * (Math.abs(ideal - loser) - Math.abs(ideal - winner)));
}

/**
 * 当前分布在“参照胜过挑战者 c”上的概率。
 *
 * @param grid 网格
 * @param state 当前状态
 * @param reference 参照下标
 * @param challenger 挑战者下标
 * @returns 概率 [0,1]
 */
export function probabilityReferenceWins(
  grid: PreferenceGrid,
  state: PreferenceState,
  reference: number,
  challenger: number,
): number {
  const refU = pointU(grid, reference);
  const chalU = pointU(grid, challenger);
  let total = 0;
  for (let index = 0; index < grid.points.length; index += 1) {
    total += (state.weights[index] ?? 0) * preferenceLikelihood(refU, chalU, grid.points[index]?.u ?? 0);
  }
  return total;
}

function normalize(logWeights: readonly number[]): { weights: number[]; logWeights: number[] } {
  const max = Math.max(...logWeights);
  const shifted = logWeights.map((value) => Math.exp(value - max));
  const sum = shifted.reduce((acc, value) => acc + value, 0) || 1;
  const weights = shifted.map((value) => value / sum);
  const logs = weights.map((value) => Math.log(Math.max(1e-300, value)));
  return { weights, logWeights: logs };
}

function pairKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function initialLogWeights(
  grid: PreferenceGrid,
  options: CreatePreferenceOptions = {},
): { logWeights: number[]; priorApplied: boolean } {
  const n = grid.points.length;
  if (n === 0) return { logWeights: [], priorApplied: false };
  const neutral = 1 / n;
  const saved = options.saved;
  if (
    saved &&
    saved.directionId === grid.directionId &&
    saved.semanticVersion === grid.semanticVersion &&
    saved.step === grid.step &&
    saved.values.length === n &&
    saved.values.every((value) => Number.isFinite(value) && value >= 0) &&
    saved.values.some((value) => value > 0)
  ) {
    const sum = saved.values.reduce((acc, value) => acc + value, 0);
    const mixed = saved.values.map((value) => 0.75 * neutral + 0.25 * (value / sum));
    const normalized = normalize(mixed.map((value) => Math.log(Math.max(1e-300, value))));
    return { logWeights: normalized.logWeights, priorApplied: true };
  }
  return { logWeights: new Array<number>(n).fill(Math.log(neutral)), priorApplied: false };
}

/**
 * 创建初始偏好状态（均匀先验；可选一次兼容分布初始化）。
 *
 * @param grid 方向网格
 * @param options 选项
 * @returns 初始状态
 */
export function createPreferenceState(grid: PreferenceGrid, options: CreatePreferenceOptions = {}): PreferenceState {
  const { logWeights, priorApplied } = initialLogWeights(grid, options);
  return {
    directionId: grid.directionId,
    gridId: grid.id,
    weights: normalize(logWeights).weights,
    logWeights,
    baseLogWeights: [...logWeights],
    reference: null,
    rejected: [],
    votes: [],
    comparedPairs: [],
    events: [],
    priorApplied,
  };
}

function rebuild(
  grid: PreferenceGrid,
  baseLogWeights: readonly number[],
  events: readonly PreferenceEvent[],
  priorApplied: boolean,
): PreferenceState {
  const n = grid.points.length;
  let logWeights = [...baseLogWeights];
  let reference: number | null = null;
  const rejected = new Set<number>();
  const votes: VoteRecord[] = [];
  const compared = new Set<string>();
  const voteByRound = new Map<string, VoteRecord>();
  for (const event of events) {
    if (event.type === "vote") {
      const { vote } = event;
      if (![vote.winner, vote.loser].every((index) => Number.isInteger(index) && index >= 0 && index < n)) continue;
      if (vote.winner === vote.loser) continue;
      if (voteByRound.has(vote.roundId)) continue;
      if (votes.some((entry) => entry.id === vote.id)) continue;
      const winnerU = pointU(grid, vote.winner);
      const loserU = pointU(grid, vote.loser);
      logWeights = logWeights.map(
        (value, index) =>
          value + Math.log(Math.max(1e-300, preferenceLikelihood(winnerU, loserU, grid.points[index]?.u ?? 0))),
      );
      compared.add(pairKey(vote.winner, vote.loser));
      votes.push(vote);
      voteByRound.set(vote.roundId, vote);
    } else if (event.type === "reject") {
      for (const point of event.points) {
        if (Number.isInteger(point) && point >= 0 && point < n) rejected.add(point);
      }
    } else if (event.type === "reference") {
      if (Number.isInteger(event.point) && event.point >= 0 && event.point < n) reference = event.point;
    }
  }
  const normalized = normalize(logWeights);
  return {
    directionId: grid.directionId,
    gridId: grid.id,
    weights: normalized.weights,
    logWeights: normalized.logWeights,
    baseLogWeights: [...baseLogWeights],
    reference,
    rejected: [...rejected].sort((a, b) => a - b),
    votes,
    comparedPairs: [...compared],
    events: [...events],
    priorApplied,
  };
}

/**
 * 应用单条偏好事件（不可变返回新状态）。
 *
 * @param state 当前状态
 * @param grid 网格
 * @param event 事件
 * @returns 新状态
 */
export function applyPreferenceEvent(
  state: PreferenceState,
  grid: PreferenceGrid,
  event: PreferenceEvent,
): PreferenceState {
  const base =
    state.baseLogWeights.length === grid.points.length ? state.baseLogWeights : initialLogWeights(grid).logWeights;
  let events = [...state.events];
  if (event.type === "withdraw") {
    // 撤回该轮投票并允许重新比较该对；参照由 reference 事件单独回退。
    events = events.filter((entry) => !(entry.type === "vote" && entry.vote.roundId === event.roundId));
    return rebuild(grid, base, events, state.priorApplied);
  }
  if (event.type === "vote") {
    if (state.votes.some((vote) => vote.id === event.vote.id)) return state;
    // 同一轮改选：先撤旧票再应用新票。
    events = events.filter((entry) => !(entry.type === "vote" && entry.vote.roundId === event.vote.roundId));
  }
  events.push(event);
  return rebuild(grid, base, events, state.priorApplied);
}

/**
 * 从事件日志重放得到状态（可注入兼容先验，仅初始化一次）。
 *
 * @param grid 网格
 * @param events 事件
 * @param options 选项
 * @returns 状态
 */
export function replayPreferenceEvents(
  grid: PreferenceGrid,
  events: readonly PreferenceEvent[],
  options: CreatePreferenceOptions = {},
): PreferenceState {
  const base = initialLogWeights(grid, options);
  return rebuild(grid, base.logWeights, events, base.priorApplied);
}

/**
 * 仅用有效票从中性先验重算的分布（保存偏好时避免把旧先验重复记为新证据）。
 *
 * @param grid 网格
 * @param votes 有效票
 * @returns 分布
 */
export function distributionFromVotes(grid: PreferenceGrid, votes: readonly VoteRecord[]): SavedDistribution {
  const replayed = replayPreferenceEvents(
    grid,
    votes.map((vote) => ({ type: "vote" as const, vote })),
  );
  return {
    directionId: grid.directionId,
    semanticVersion: grid.semanticVersion,
    step: grid.step,
    values: [...replayed.weights],
    comparisons: votes.length,
  };
}

/**
 * 判断是否达到有效成对票门槛：两版各有至少 min(1 秒, 可听长度) 有效播放且同匹配组同段同轴。
 *
 * @param input 播放与比较事实
 * @returns 是否可写成对票
 */
export function isValidPairVote(input: {
  readonly audibleSeconds: number;
  readonly leftSeconds: number;
  readonly rightSeconds: number;
  readonly matchedGroup: boolean;
  readonly sameClip: boolean;
  readonly sameAxis: boolean;
}): boolean {
  if (!input.matchedGroup || !input.sameClip || !input.sameAxis || !(input.audibleSeconds > 0)) return false;
  const threshold = Math.min(1, input.audibleSeconds);
  return input.leftSeconds >= threshold - 1e-6 && input.rightSeconds >= threshold - 1e-6;
}

function eligibleChallengers(grid: PreferenceGrid, state: PreferenceState, reference: number): number[] {
  const compared = new Set(state.comparedPairs);
  const rejected = new Set(state.rejected);
  const output: number[] = [];
  for (let index = 0; index < grid.points.length; index += 1) {
    if (index === reference || rejected.has(index)) continue;
    if (compared.has(pairKey(index, reference))) continue;
    output.push(index);
  }
  return output;
}

/**
 * 选择下一轮挑战者：|P(ref 胜出) − 0.5| 最小；平局靠近当前分布中位数、更保守、序号小。
 *
 * @param grid 网格
 * @param state 状态
 * @returns 挑战者下标；无可比点时返回 null
 */
export function selectNextChallenger(grid: PreferenceGrid, state: PreferenceState): number | null {
  const reference = state.reference;
  if (reference === null) return null;
  const candidates = eligibleChallengers(grid, state, reference);
  if (candidates.length === 0) return null;
  // 后验中位数。
  let cumulative = 0;
  let medianU = pointU(grid, reference);
  for (let index = 0; index < grid.points.length; index += 1) {
    cumulative += state.weights[index] ?? 0;
    if (cumulative >= 0.5) {
      medianU = grid.points[index]?.u ?? medianU;
      break;
    }
  }
  const scored = candidates.map((index) => ({
    index,
    uncertainty: Math.abs(probabilityReferenceWins(grid, state, reference, index) - 0.5),
    medianDistance: Math.abs((grid.points[index]?.u ?? 0) - medianU),
    u: grid.points[index]?.u ?? 0,
  }));
  scored.sort((a, b) => {
    if (Math.abs(a.uncertainty - b.uncertainty) > 1e-9) return a.uncertainty - b.uncertainty;
    if (Math.abs(a.medianDistance - b.medianDistance) > 1e-9) return a.medianDistance - b.medianDistance;
    if (Math.abs(a.u - b.u) > 1e-9) return a.u - b.u;
    return a.index - b.index;
  });
  return scored[0]?.index ?? null;
}

/**
 * 显式强度调整：再轻一点/再强一点/一半（按原点量化），优先于统计提案。
 *
 * @param grid 网格
 * @param reference 当前参照下标
 * @param mode 调整方式
 * @param options 原点值与已拒绝集合
 * @returns 新下标或 null
 */
export function explicitChallenger(
  grid: PreferenceGrid,
  reference: number,
  mode: "lighter" | "stronger" | "half",
  options: { readonly baseValue?: number; readonly rejected?: readonly number[] } = {},
): number | null {
  const ref = grid.points[reference];
  if (!ref) return null;
  const rejected = new Set(options.rejected ?? []);
  const baseValue = options.baseValue ?? grid.points[0]?.value ?? 0;
  if (mode === "lighter") {
    for (let index = reference - 1; index >= 0; index -= 1) {
      if (!rejected.has(index)) return index;
    }
    return null;
  }
  if (mode === "stronger") {
    for (let index = reference + 1; index < grid.points.length; index += 1) {
      if (!rejected.has(index)) return index;
    }
    return null;
  }
  // 一半：从当前值向原点缩回一半并量化到网格步长，必须严格弱于当前参照。
  const target = (ref.value + baseValue) / 2;
  const step = grid.step;
  const quantized = Math.round(target / step) * step;
  const desired = Math.min(quantized, ref.value - step);
  if (desired < Math.min(ref.value, baseValue) - 1e-9) return null;
  let best: number | null = null;
  let bestDistance = Infinity;
  for (const point of grid.points) {
    if (point.value >= ref.value - 1e-9 || rejected.has(point.index)) continue;
    const distance = Math.abs(point.value - desired);
    if (
      distance < bestDistance - 1e-9 ||
      (Math.abs(distance - bestDistance) <= 1e-9 && best !== null && point.index < best)
    ) {
      bestDistance = distance;
      best = point.index;
    }
  }
  return best;
}

/**
 * “听不出区别”时在同一轴拉大安全间隔：选择比当前差距更远的可比点。
 *
 * @param grid 网格
 * @param state 状态
 * @param currentGap 当前轮两版的距离（归一化或样本）
 * @returns 更远的挑战者或 null（已无可拉开空间）
 */
export function suggestWiderSpacing(grid: PreferenceGrid, state: PreferenceState, currentGap: number): number | null {
  const reference = state.reference;
  if (reference === null) return null;
  const candidates = eligibleChallengers(grid, state, reference);
  const refU = pointU(grid, reference);
  const wider = candidates
    .map((index) => ({ index, gap: Math.abs(pointU(grid, index) - refU) }))
    .filter((entry) => entry.gap > currentGap + 1e-6)
    .sort((a, b) => a.gap - b.gap || a.index - b.index);
  return wider[0]?.index ?? null;
}

/**
 * 首轮两版：约 25% 与 75%，可用已明确提出的合法提案替换最近点，按种子与 roundId 均衡展示顺序。
 *
 * @param grid 网格
 * @param options 选项
 * @returns 展示顺序下的网格下标
 */
export function firstRoundPair(
  grid: PreferenceGrid,
  options: {
    readonly seed?: number;
    readonly roundId?: string;
    readonly proposal?: number;
    readonly rejected?: readonly number[];
  } = {},
): number[] {
  const n = grid.points.length;
  if (n === 0) return [];
  if (n === 1) return [0];
  const rejected = new Set(options.rejected ?? []);
  const pick = (ratio: number): number => {
    const wanted = Math.round(ratio * (n - 1));
    for (let offset = 0; offset <= n; offset += 1) {
      for (const candidate of [wanted - offset, wanted + offset]) {
        if (candidate >= 0 && candidate < n && !rejected.has(candidate)) return candidate;
      }
    }
    return wanted;
  };
  let low = pick(0.25);
  let high = pick(0.75);
  if (low === high) {
    high = Math.min(n - 1, low + 1) === low ? Math.max(0, low - 1) : Math.min(n - 1, low + 1);
  }
  if (options.proposal !== undefined && options.proposal >= 0 && options.proposal < n) {
    if (Math.abs(options.proposal - low) <= Math.abs(options.proposal - high)) low = options.proposal;
    else high = options.proposal;
    if (low === high) {
      // 提案与另一侧重合时保持两个不同点。
      high = options.proposal === n - 1 ? Math.max(0, options.proposal - 1) : Math.min(n - 1, options.proposal + 1);
    }
  }
  const [a, b] = [low, high];
  const seed = `${options.seed ?? 0}:${options.roundId ?? ""}`;
  const flip = hashText(seed).charCodeAt(0) % 2 === 1;
  return flip ? [b, a] : [a, b];
}

/** 中性起点（无偏好/换方向时回到中间强度）。 */
export function neutralPoint(grid: PreferenceGrid): number {
  const n = grid.points.length;
  return n === 0 ? 0 : Math.round((n - 1) / 2);
}

export type { PreferencePoint };
