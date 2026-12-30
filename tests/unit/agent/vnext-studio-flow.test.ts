/**
 * vNext Studio 端到端用例（真实调度 + 隔离试听服务 + 受控提交端口）：
 * 离线两版、等响投票、显式整曲一次、局部继续缓存、精确锁、在线工具与记忆。
 */
import { describe, expect, it, vi } from "vitest";
import { createStudioPreviewService } from "../../../src/app/studio-preview";
import { useAgent } from "../../../src/app/useAgent";
import { paramsFingerprint } from "../../../src/core/agent/vnext/candidates";
import type { AudioSource } from "../../../src/core/audio/AudioSource";
import { createOfflineAgentConfig, type AgentGatewayConfig } from "../../../src/core/llm/gateway";
import type { MeasurementResult } from "../../../src/core/measure/types";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { ProcessResult } from "../../../src/core/process/types";
import { measurementFixture } from "./measurement-fixture";

import { usePreferenceLocks } from "./preference-locks";
usePreferenceLocks();
const RATE = 48000;
const seconds = 2;

function fastMeasure(samples: readonly Float32Array[], sampleRate: number): MeasurementResult {
  let sum = 0;
  let peak = 0;
  let frames = 0;
  for (const channel of samples) {
    for (let index = 0; index < channel.length; index += 1) {
      const value = channel[index]!;
      sum += value * value;
      peak = Math.max(peak, Math.abs(value));
      frames += 1;
    }
  }
  const rms = Math.sqrt(sum / Math.max(1, frames));
  const lufs = 20 * Math.log10(Math.max(1e-9, rms)) - 1;
  const peakDb = 20 * Math.log10(Math.max(1e-9, peak));
  return measurementFixture({
    sampleRate,
    channels: samples.length,
    samplesPerChannel: samples[0]?.length ?? 0,
    lufs,
    truePeakDbtp: peakDb,
    peakDb,
    rmsDb: 20 * Math.log10(Math.max(1e-9, rms)),
  });
}

function makeSource(): AudioSource {
  const total = RATE * seconds;
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  for (let index = 0; index < total; index += 1) {
    const t = index / RATE;
    left[index] = 0.18 * Math.sin(2 * Math.PI * 330 * t) + 0.04 * Math.sin(2 * Math.PI * 6500 * t);
    right[index] = 0.16 * Math.sin(2 * Math.PI * 330 * t) + 0.04 * Math.sin(2 * Math.PI * 6500 * t);
  }
  return {
    meta: { sampleRate: RATE, channels: 2, totalSamples: total, name: "fixture.wav" },
    async read(start, count) {
      const s = Math.max(0, Math.min(total, start));
      const len = Math.max(0, Math.min(total - s, count));
      return [left.slice(s, s + len), right.slice(s, s + len)];
    },
    dispose() {},
  };
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function harness(
  options: { gateway?: AgentGatewayConfig; fetchImpl?: typeof fetch; noisy?: boolean; getScope?: () => string } = {},
) {
  const params = createDefaultState();
  params["eq.enabled"] = { value: false, source: "user", reason: null };
  let processCount = 0;
  const source = makeSource();
  const baseMeasurement = fastMeasure([new Float32Array(1024).fill(0.1)], RATE);
  const measurement = options.noisy
    ? {
        ...baseMeasurement,
        repair: { ...baseMeasurement.repair, snrDb: 10, noiseFloorDb: -42 },
      }
    : baseMeasurement;
  const preview = createStudioPreviewService({
    getSource: () => source,
    getSourceVersion: () => "src-1",
    getParams: () => params,
    getChain: () => "product",
    getSelection: () => null,
    process: async (samples, rate, effective): Promise<ProcessResult> => {
      processCount += 1;
      const reduction =
        effective["denoise.enabled"]?.value === true ? Number(effective["denoise.maxReductionDb"]?.value ?? 0) : 0;
      const deEss =
        effective["deEsser.enabled"]?.value === true ? Math.abs(Number(effective["deEsser.rangeDb"]?.value ?? 0)) : 0;
      const scale = 1 - Math.min(0.35, reduction / 30 + deEss / 40);
      const out = samples.map((channel) => channel.map((value) => value * scale));
      return {
        samples: out,
        sampleRate: rate,
        stages: [],
        metricsBefore: fastMeasure(samples, rate),
        metricsAfter: fastMeasure(out, rate),
        warnings: [],
        deterministicFingerprint: `fp-${processCount}`,
      };
    },
    measure: async (samples, rate) => fastMeasure(samples, rate),
  });
  const commits: {
    candidateId: string;
    params: Record<string, { value: unknown }>;
    paramsFingerprint: string;
    expected: { sessionId: number; paramsRevision: number; resultId: number; sourceVersion: string };
  }[] = [];
  let txn = 0;
  const undoSpy = vi.fn(() => ({ ok: true as const, restored: true }));
  const commitPort = {
    commitChosen: vi.fn(
      async (input: {
        candidateId: string;
        params: typeof params;
        paramsFingerprint: string;
        expected: { sessionId: number; paramsRevision: number; resultId: number; sourceVersion: string };
      }) => {
        commits.push({
          candidateId: input.candidateId,
          params: input.params,
          paramsFingerprint: input.paramsFingerprint,
          expected: input.expected,
        });
        txn += 1;
        return {
          ok: true as const,
          receipt: {
            transactionId: `agtxn-${txn}`,
            candidateId: input.candidateId,
            paramsFingerprint: input.paramsFingerprint,
            beforeParams: params,
            afterParams: input.params,
            changeSet: [{ key: "denoise.maxReductionDb", from: 6, to: input.params["denoise.maxReductionDb"]?.value }],
            beforeResultFingerprint: null,
            afterResultFingerprint: `fp-${processCount}`,
            verifyReport: {
              schemaVersion: 1 as const,
              loudnessMatchGainDb: 0,
              overallStatus: "pass" as const,
              metrics: [
                {
                  key: "lufs",
                  label: "综合响度",
                  before: -16,
                  after: -15.9,
                  delta: 0.1,
                  unit: "LUFS",
                  direction: "higher" as const,
                  status: "pass" as const,
                },
              ],
            },
            publishedAt: "2026-12-29T00:00:00.000Z",
            sessionId: input.expected.sessionId,
            paramsRevision: input.expected.paramsRevision + 1,
            resultId: input.expected.resultId + 1,
          },
        };
      },
    ),
    undoCommitted: undoSpy,
    canUndoCommitted: () => true,
    getReceipt: () => null,
  };
  const applySpy = vi.fn(async () => {
    throw new Error("全局 applyParams 不应在试听阶段被调用");
  });
  const agent = useAgent({
    getParams: () => params,
    applyParams: applySpy,
    restoreParams: vi.fn(),
    getResultFingerprint: () => null,
    chain: "product",
    getMeasurement: () => measurement,
    getDiagnosis: () => null,
    getFileName: () => "private-fixture.wav",
    getSelection: () => null,
    getScope: options.getScope ?? (() => "1/1/1"),
    getSourceVersion: () => preview.sourceVersion(),
    getCommitExpectation: () => ({ sessionId: 1, paramsRevision: 1, resultId: 1, sourceVersion: "1/1/1" }),
    studioPreview: preview,
    studioCommit: commitPort,
    canExport: () => true,
    gateway: options.gateway ?? createOfflineAgentConfig(),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    retryDelayMs: 0,
    preferenceStorage: memoryStorage(),
    nextId: (() => {
      let seq = 0;
      return () => `txn-${++seq}`;
    })(),
  });
  return { agent, params, preview, commits, commitPort, applySpy, undoSpy, processCount: () => processCount };
}

describe("vNext Studio 离线两版、选择与唯一全曲写入", () => {
  it("自然偏好走输入入口，确认前零写入，方向不受‘以后’干扰", async () => {
    const { agent, preview } = harness();
    await agent.submit("以后人声近一点");
    expect(agent.memoryCard.value?.summary).toBe("人声稍近一点");
    expect(agent.savedPreferences.value).toHaveLength(0);
    agent.cancelMemory();
    await agent.submit("现在不知道怎么调");
    const reply = agent.session.value.messages.at(-1)!.text;
    expect(reply.match(/你想修复/g)).toHaveLength(1);
    expect(reply).not.toContain("。。");
    await agent.submit("下次人声往后一点");
    expect(agent.memoryCard.value?.draft).toMatchObject({ direction: "less" });
    preview.dispose();
  });

  it("禁止应用全曲仍可先测片段并试听两版，明确只读不新增卡片", async () => {
    const { agent, preview, commits } = harness();
    await agent.submit("先测一下当前片段的响度和真峰值，再把环境声调小，给我两版听听。别动低频，不要直接应用到全曲。");
    expect(agent.rounds.value[0]?.candidates).toHaveLength(2);
    expect(agent.session.value.messages.at(-1)?.text).toMatch(/LUFS.*dBTP/);
    await agent.submit("只解释，别处理，告诉我怎么试听两版，不要直接应用到全曲");
    expect(agent.rounds.value).toHaveLength(1);
    expect(commits).toHaveLength(0);
    preview.dispose();
  });

  it.each(["限制降噪", "改为只读", "停止"])("渲染中连续补充，%s 后不泄漏旧结果", async (action) => {
    const { agent, preview, commits } = harness();
    const render = vi.spyOn(preview, "renderCandidates");
    const run = agent.submit("环境声小一点");
    await vi.waitFor(() => expect(render).toHaveBeenCalled());
    await run;
    expect(agent.rounds.value).toHaveLength(1);
    const original = preview.renderCandidates.bind(preview);
    render.mockImplementationOnce(async (input) => {
      expect(agent.steer("别动低频")).toBe(true);
      if (action === "停止") agent.stop();
      else expect(agent.steer(action === "改为只读" ? "只分析，不要处理" : "降噪最大衰减设为 1 dB")).toBe(true);
      expect(input.signal?.aborted).toBe(true);
      return original(input);
    });
    await agent.submit("环境声小一点");
    expect(agent.rounds.value).toHaveLength(action === "限制降噪" ? 2 : 1);
    if (action === "限制降噪") {
      const candidates = agent.rounds.value.at(-1)!.candidates;
      expect(candidates).toHaveLength(1);
      expect(candidates[0]!.summary.patch["denoise.maxReductionDb"]).toBe(1);
    }
    expect(commits).toHaveLength(0);
    expect(agent.busy.value).toBe(false);
    preview.dispose();
  });
  it("环境声小一点：同段两版、保护尾音、全程零全局写入，选择与显式提交一次", async () => {
    const host = harness();
    await host.agent.submit("环境声小一点，别把尾音吃掉");
    expect(host.agent.error.value).toBeNull();
    expect(host.agent.rounds.value).toHaveLength(1);
    const round = host.agent.rounds.value[0]!;
    for (const { summary } of round.candidates) {
      expect(summary.patch["dynamics.enabled"]).toBeUndefined();
      expect(summary.patch["eq.enabled"]).toBeUndefined();
      expect(summary.patch["filter.autoRepair"]).toBeUndefined();
    }
    expect(round.candidates.filter((candidate) => candidate.status === "ready")).toHaveLength(2);
    expect(round.clipSeconds).toBeLessThanOrEqual(seconds);
    const depths = round.candidates.map((candidate) =>
      Number(candidate.summary.effectiveChanges.find((change) => change.key === "denoise.maxReductionDb")?.after ?? 0),
    );
    expect(Math.max(...depths)).toBeLessThanOrEqual(2);
    expect(depths.every((depth) => depth > 0)).toBe(true);
    expect(new Set(depths).size).toBe(2);
    expect(
      round.candidates.every((candidate) =>
        candidate.summary.effectiveChanges.some((change) => change.key === "denoise.enabled" && change.after === true),
      ),
    ).toBe(true);
    expect(host.agent.session.value.messages.some((message) => message.text.includes("保留尾音"))).toBe(true);
    // 试听阶段不写全局、没有任何事务或确认。
    expect(host.applySpy).not.toHaveBeenCalled();
    expect(host.agent.transactions.value).toHaveLength(0);
    // 等响监听增益均为衰减，且保留 1 dB 真峰余量。
    for (const candidate of round.candidates) {
      expect(candidate.summary.monitorGainDb).toBeLessThanOrEqual(0);
      expect(candidate.summary.remeasure!.variant.truePeakDbtp + candidate.summary.monitorGainDb!).toBeLessThanOrEqual(
        -1 + 1e-6,
      );
    }
    expect(round.originalGainDb).toBeLessThanOrEqual(0);
    // 未听够时长：可以选中但不计成对票。
    const first = round.candidates.find((candidate) => candidate.status === "ready")!;
    const second = round.candidates.find((candidate) => candidate.status === "ready" && candidate.id !== first.id)!;
    expect((await host.agent.commitCandidate(first.id)).ok).toBe(false);
    host.agent.chooseCandidate(first.id);
    expect((await host.agent.commitCandidate(second.id)).ok).toBe(false);
    expect(host.commitPort.commitChosen).not.toHaveBeenCalled();
    expect(host.agent.rounds.value[0]!.selectedId).toBe(first.id);
    expect(host.agent.rounds.value[0]!.voteId).toBeNull();
    // 两版各听够 1 秒后改选，形成有效票且只算一次。
    host.agent.recordListening(first.id, 1.4);
    host.agent.recordListening(second.id, 1.4);
    host.agent.chooseCandidate(second.id);
    expect(host.agent.rounds.value[0]!.selectedId).toBe(second.id);
    expect(host.agent.rounds.value[0]!.voteId).not.toBeNull();
    expect(host.applySpy).not.toHaveBeenCalled();
    // 只有显式点击提交才调用提交端口一次。
    const outcome = await host.agent.commitCandidate(second.id);
    expect(outcome.ok).toBe(true);
    expect(host.commitPort.commitChosen).toHaveBeenCalledTimes(1);
    expect(host.commits).toHaveLength(1);
    const committed = host.commits[0]!;
    expect(committed.candidateId).toBe(second.id);
    expect(committed.paramsFingerprint).toBe(second.paramsFingerprint);
    expect(paramsFingerprint(committed.params as unknown as typeof host.params)).toBe(second.paramsFingerprint);
    expect(host.agent.transactions.value).toHaveLength(1);
    expect(host.agent.transactions.value[0]?.transactionId).toBe("agtxn-1");
    expect(host.applySpy).not.toHaveBeenCalled();
    // 双击/旧卡不能再次提交。
    const again = await host.agent.commitCandidate(second.id);
    expect(again).toMatchObject({ ok: false, code: "AGENT_TRANSACTION_EXPIRED" });
    expect(host.commitPort.commitChosen).toHaveBeenCalledTimes(1);
    // 撤销消费同一事务。
    const undone = host.agent.undoCommitted("agtxn-1");
    expect(undone).toEqual({ ok: true, restored: true });
    expect(host.undoSpy).toHaveBeenCalledWith("agtxn-1");
    expect(host.agent.transactions.value[0]?.undoAvailable).toBe(false);
    host.preview.dispose();
  });

  it("精确数值「降噪最大衰减设为 1 dB」只有一版并锁定目标值", async () => {
    const host = harness();
    await host.agent.submit("降噪最大衰减设为 1 dB");
    const round = host.agent.rounds.value[0]!;
    const ready = round.candidates.filter((candidate) => candidate.status === "ready");
    expect(ready).toHaveLength(1);
    expect(ready[0]?.summary.effectiveChanges.find((change) => change.key === "denoise.maxReductionDb")?.after).toBe(1);
    expect(ready[0]?.summary.effectiveChanges.find((change) => change.key === "denoise.enabled")?.after).toBe(true);
    expect(host.agent.session.value.messages.at(-1)?.text).toContain("锁定为 1 dB");
    host.preview.dispose();
  });

  it("选中较深版本后本地再轻一点：仅渲染新挑战者，参照复用缓存，零模型调用", async () => {
    const host = harness({ noisy: true });
    await host.agent.submit("环境声小一点");
    const round = host.agent.rounds.value[0]!;
    const before = host.processCount();
    // 首轮约 25%/75%：4 dB 与 1 dB（技能上限 5 dB）；选择 4 dB 作为参照。
    const deeper = round.candidates.find((candidate) =>
      candidate.summary.effectiveChanges.some(
        (change) => change.key === "denoise.maxReductionDb" && change.after === 4,
      ),
    )!;
    expect(deeper).toBeDefined();
    host.agent.recordListening(deeper.id, 1.5);
    for (const other of round.candidates) if (other.id !== deeper.id) host.agent.recordListening(other.id, 1.5);
    host.agent.chooseCandidate(deeper.id);
    const handled = await host.agent.continueRound("lighter");
    expect(handled).toBe(true);
    expect(host.agent.rounds.value).toHaveLength(2);
    // 参照版命中缓存，只为新挑战者（3 dB）做 1 次候选 DSP。
    expect(host.processCount() - before).toBe(1);
    const second = host.agent.rounds.value[1]!;
    expect(second.candidates.filter((candidate) => candidate.status === "ready")).toHaveLength(2);
    const depths = second.candidates.map((candidate) =>
      Number(candidate.summary.effectiveChanges.find((change) => change.key === "denoise.maxReductionDb")?.after ?? 0),
    );
    expect(depths).toEqual(expect.arrayContaining([4, 3]));
    // 旧轮失去生效权限，仅回听。
    expect(host.agent.rounds.value[0]!.canCommit).toBe(false);
    expect(host.agent.activeRound.value?.roundId).toBe(second.roundId);
    host.preview.dispose();
  });

  it("都不合适与撤回：不生成错误正票，旧参照保留；偏好保存需确认且可撤销", async () => {
    const host = harness();
    await host.agent.submit("环境声小一点，别把尾音吃掉");
    const round = host.agent.rounds.value[0]!;
    const a = round.candidates[0]!;
    const b = round.candidates.find((candidate) => candidate.id !== a.id)!;
    host.agent.recordListening(a.id, 1.5);
    host.agent.recordListening(b.id, 1.5);
    host.agent.chooseCandidate(a.id);
    expect(host.agent.rounds.value[0]!.voteId).not.toBeNull();
    host.agent.withdrawSelection();
    expect(host.agent.rounds.value[0]!.selectedId).toBeNull();
    expect(host.agent.rounds.value[0]!.voteId).toBeNull();
    await host.agent.rejectRound("none");
    expect(host.agent.rounds.value[0]!.rejected).toBe(true);
    // 记忆：先取消零写，再确认一条本机通用方向（有效比较数 0），再撤销。
    host.agent.previewMemory("以后人声近一点");
    expect(host.agent.memoryCard.value).not.toBeNull();
    host.agent.cancelMemory();
    expect(host.agent.memoryCard.value).toBeNull();
    expect(host.agent.savedPreferences.value).toHaveLength(0);
    host.agent.previewMemory("以后人声近一点");
    host.agent.setMemoryDraft({ scope: "common", dimension: "voice_position", direction: "more", strength: "slight" });
    expect(host.agent.memoryCard.value?.summary).toBe("人声稍近一点");
    expect(host.agent.memoryCard.value?.existingRevision).toBeNull();
    const confirmed = await host.agent.confirmMemory();
    expect(confirmed.ok).toBe(true);
    expect(host.agent.savedPreferences.value).toHaveLength(1);
    const record = host.agent.savedPreferences.value[0]!;
    expect(record).toMatchObject({ kind: "taste", scope: "common", comparisons: 0, dimension: "voice_position" });
    expect(host.applySpy).not.toHaveBeenCalled();
    await host.agent.undoLastSavedPreference();
    expect(host.agent.savedPreferences.value).toHaveLength(0);
    host.preview.dispose();
  });

  it("M02/M05 等待独占锁时取消或改选不写入，双击只保存一次", async () => {
    const { agent, preview, applySpy } = harness();
    agent.previewMemory("以后人声近一点");
    const cancelled = agent.confirmMemory();
    agent.cancelMemory();
    expect((await cancelled).ok).toBe(false);
    expect(agent.memoryCard.value).toBeNull();
    await agent.submit("环境声小一点，别把尾音吃掉");
    agent.previewMemory("以后人声近一点");
    const changed = agent.confirmMemory();
    agent.chooseCandidate(agent.activeRound.value!.candidates[0]!.id);
    expect((await changed).ok).toBe(false);
    expect(agent.savedPreferences.value).toHaveLength(0);
    agent.previewMemory("以后人声近一点");
    const results = await Promise.all([agent.confirmMemory(), agent.confirmMemory()]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(agent.savedPreferences.value).toMatchObject([{ revision: 1, comparisons: 0 }]);
    expect(applySpy).not.toHaveBeenCalled();
    preview.dispose();
  });

  it("M06/M07 只发批准的最小摘要，删除引用后迟到的计划不能渲染", async () => {
    const answer = (content: object) =>
      Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify(content) } }] });
    const fetchImpl = vi.fn<typeof fetch>(async () => answer({ reply: "可以先听听。" }));
    const { agent, preview, processCount } = harness({
      fetchImpl,
      gateway: { ...createOfflineAgentConfig(), enabled: true, model: "custom:11111111-2222-4333-8444-555555555555" },
    });
    agent.previewMemory("以后高频柔和一点");
    agent.setMemoryDraft({ scope: "common", dimension: "high_tone", direction: "less", strength: "slight" });
    expect((await agent.confirmMemory()).ok).toBe(true);
    agent.clear();
    const saved = agent.savedPreferences.value[0]!;
    await agent.submit("想耐听一点");
    const body = (index: number) => String(fetchImpl.mock.calls[index]![1]!.body);
    expect(body(0)).not.toContain("approvedSummary");
    expect(agent.preferenceNotice.value?.hints[0]?.recordId).toBe(saved.id);
    agent.allowPreferenceForModel();
    let release!: (response: Response) => void;
    fetchImpl.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const pending = agent.submit("再柔和一点");
    expect(body(1)).toContain("approvedSummary");
    expect(body(1)).not.toContain(saved.id);
    expect(await agent.deletePreference(saved.id, saved.revision)).toBe(true);
    release(
      answer({
        plan: {
          mode: "tools",
          steps: [
            { tool: "render_preview", args: { present: true, variants: [{ params: { "denoise.enabled": true } }] } },
          ],
        },
      }),
    );
    await pending;
    expect(processCount()).toBe(0);
    expect(agent.rounds.value).toHaveLength(0);
    await agent.submit("想耐听一点");
    expect(body(2)).not.toContain("approvedSummary");
    expect(agent.savedPreferences.value).toHaveLength(0);
    preview.dispose();
  });

  it("M08 交互偏好可重复修改，修改显示不会产生音频写入", async () => {
    const { agent, preview, applySpy } = harness();
    expect(await agent.setInteractionPreference("detail", "concise")).toBe(true);
    expect(await agent.setInteractionPreference("detail", "technical")).toBe(true);
    expect(agent.displayPrefs.value.detail).toBe("technical");
    expect(agent.savedPreferences.value).toMatchObject([{ revision: 2, option: "detail" }]);
    expect(applySpy).not.toHaveBeenCalled();
    preview.dispose();
  });

  it("在线运行中补充只读时取消旧请求，拒绝新回复中的越权工具", async () => {
    const plan = { mode: "tools", steps: [{ tool: "measure_audio", args: { scope: "clip" } }] };
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        choices: [{ message: { role: "assistant", content: JSON.stringify({ reply: "测量", plan }) } }],
      }),
    );
    fetchImpl.mockImplementationOnce(
      async (_, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("取消", "AbortError")), { once: true });
        }),
    );
    const { agent, preview } = harness({
      fetchImpl,
      gateway: { ...createOfflineAgentConfig(), enabled: true, model: "custom:11111111-2222-4333-8444-555555555555" },
    });
    const run = agent.submit("帮我降噪给两版听听");
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    expect(agent.steer("只分析，不要处理")).toBe(true);
    await run;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[1]?.[1]?.body)).not.toContain("render_preview");
    expect(agent.error.value).toBe("READ_ONLY");
    expect(agent.rounds.value).toHaveLength(0);
    expect(agent.toolCards.value.some((c) => c.tool === "measure_audio")).toBe(false);
    preview.dispose();
  });

  it("滤波定义与渲染可用键一致，高通无开关，最终仍传错键时保留告警", async () => {
    const responses = [
      { tool: "get_param_schema", args: { moduleIds: ["filter"] } },
      { tool: "render_preview", args: { present: true, variants: [{ params: { "filter.highPassEnabled": true } }] } },
    ];
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      const plan = { mode: "tools", steps: [responses.shift()] };
      return Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify({ plan }) } }] });
    });
    const { agent, preview, processCount } = harness({
      fetchImpl,
      gateway: {
        ...createOfflineAgentConfig(),
        enabled: true,
        model: "custom:11111111-2222-4333-8444-555555555555",
        maxIterations: 2,
      },
    });
    await agent.submit("低频换一段试听");
    const body = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body));
    const payload = JSON.parse(body.messages.at(-1).content.split("\n\n")[0]);
    const keys = payload.toolResults[0].data.modules[0].keys;
    expect(keys.map((item: { key: string }) => item.key)).toEqual(
      payload.currentState.availableParamKeys.filter((key: string) => key.startsWith("filter.")),
    );
    expect(keys).toContainEqual(expect.objectContaining({ key: "filter.highPassHz", linkedSwitch: null }));
    expect(keys).toContainEqual(
      expect.objectContaining({ key: "filter.lowPassHz", linkedSwitch: "filter.lowPassEnabled" }),
    );
    expect(agent.error.value).toBe("PARAM_UNKNOWN_KEY");
    expect(agent.activeRound.value).toBeNull();
    expect(processCount()).toBe(0);
    preview.dispose();
  });

  it.each([true, false])("高通误传开关后整批拒绝，重试成功才撤销告警（首次 present=%s）", async (present) => {
    const invalid = "filter.highPassEnabled";
    const requests: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
      requests.push(JSON.parse(String(init?.body)).messages.at(-1).content.split("\n\n")[0]);
      const retry = requests.length > 1;
      const variants = [
        { params: { "filter.highPassHz": 24 } },
        { params: { "filter.highPassHz": 18, ...(retry ? {} : { [invalid]: true }) } },
      ];
      const plan = {
        mode: "tools",
        steps: [{ tool: "render_preview", args: { present: retry || present, variants } }],
      };
      return Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify({ plan }) } }] });
    });
    const { agent, preview, commits } = harness({
      fetchImpl,
      gateway: { ...createOfflineAgentConfig(), enabled: true, model: "custom:11111111-2222-4333-8444-555555555555" },
    });
    const render = vi.spyOn(preview, "renderCandidates");
    await agent.submit("你换我选中的这段来试试");
    expect(requests).toHaveLength(2);
    expect(render).toHaveBeenCalledOnce();
    expect(agent.activeRound.value?.candidates).toHaveLength(2);
    expect(commits).toHaveLength(0);
    expect(agent.session.value.toolTrace).toContainEqual(expect.objectContaining({ errorCode: "PARAM_UNKNOWN_KEY" }));
    expect(agent.error.value).toBeNull();
    const keys = JSON.parse(requests[0]!).currentState.availableParamKeys;
    expect(keys).toContain("filter.highPassHz");
    expect(keys).not.toContain(invalid);
    const failure = JSON.parse(requests[1]!).toolResults[0];
    expect(failure).toMatchObject({ code: "PARAM_UNKNOWN_KEY", field: invalid, retryable: true });
    expect(failure.allowed.keys).toEqual(expect.arrayContaining(["filter.highPassHz", "filter.lowPassEnabled"]));
    expect(failure.allowed.keys).not.toContain("filter.deEssEnabled");
    expect(failure.allowed.keys).not.toContain(invalid);
    preview.dispose();
  });

  it("只读转调音、试听无正文和参数修订变化都保留跨轮上下文", async () => {
    let revision = 1;
    const replies = [
      { reply: "建议先控制低频浑浊，同时保留起音。" },
      {
        plan: {
          mode: "tools",
          steps: [
            {
              tool: "render_preview",
              args: {
                present: true,
                variants: [
                  { params: { "transient.enabled": true, "transient.attackDb": 1 } },
                  { params: { "transient.enabled": true, "transient.attackDb": 2 } },
                ],
              },
            },
          ],
        },
      },
      { reply: "我记得你要增强低频厚度和 drop 冲击感。" },
    ];
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify(replies.shift()) } }] }),
    );
    const { agent, preview } = harness({
      fetchImpl,
      getScope: () => `session/1/${revision}`,
      gateway: {
        ...createOfflineAgentConfig(),
        enabled: true,
        model: "custom:11111111-2222-4333-8444-555555555555",
        maxIterations: 3,
      },
    });
    await agent.submit("只分析一下低频问题，先给建议，不要处理");
    await agent.submit("drop冲击感和低音感觉很薄");
    expect(agent.rounds.value).toHaveLength(1);
    expect(agent.session.value.messages.at(-1)?.text.trim().length).toBeGreaterThan(0);
    revision += 1;
    await agent.submit("低频还是不够厚，再调整一下");
    expect(agent.mode.value).toBe("online");
    expect(agent.session.value.messages.at(-1)?.text).toBe("我记得你要增强低频厚度和 drop 冲击感。");
    const last = JSON.parse(String(fetchImpl.mock.calls.at(-1)?.[1]?.body)) as {
      messages: { role: string; content: string }[];
    };
    const text = JSON.stringify(last.messages);
    expect(text).toContain("只分析一下低频问题");
    expect(text).toContain("drop冲击感和低音感觉很薄");
    expect(last.messages.some((m) => m.role === "assistant" && m.content.includes("建议先控制低频浑浊"))).toBe(true);
    preview.dispose();
  });

  it("片段定位类非重试错误不触发盲目多轮重试，并给出明确原因", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({
                plan: {
                  mode: "tools",
                  steps: [
                    {
                      tool: "render_preview",
                      args: { present: true, variants: [{ params: { "transient.enabled": true } }] },
                    },
                  ],
                },
              }),
            },
          },
        ],
      }),
    );
    const { agent, preview } = harness({
      fetchImpl,
      gateway: { ...createOfflineAgentConfig(), enabled: true, model: "custom:11111111-2222-4333-8444-555555555555" },
    });
    vi.spyOn(preview, "prepareClip").mockRejectedValue(
      Object.assign(new Error("还没有可用选段位置"), { code: "CLIP_NEEDS_LOCATION" }),
    );
    await agent.submit("增强 drop 冲击力");
    expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(2);
    expect(agent.session.value.messages.at(-1)?.text).toContain("位置");
    preview.dispose();
  });

  it("模型无工具却声称已生成试听卡时，按真实回执核对一次并实际交付卡片", async () => {
    const replies = [
      { reply: "我已经准备好两版冲击方案，下面是试听卡。" },
      {
        reply: "核对后现在正式渲染两版试听。",
        plan: {
          mode: "tools",
          steps: [
            {
              tool: "render_preview",
              args: {
                present: true,
                variants: [
                  { params: { "transient.enabled": true, "transient.attackDb": 1 } },
                  { params: { "transient.enabled": true, "transient.attackDb": 2 } },
                ],
              },
            },
          ],
        },
      },
    ];
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify(replies.shift()) } }] }),
    );
    const { agent, preview } = harness({
      fetchImpl,
      gateway: {
        ...createOfflineAgentConfig(),
        enabled: true,
        model: "custom:11111111-2222-4333-8444-555555555555",
        maxIterations: 4,
      },
    });
    await agent.submit("给我两版低频冲击试听");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(agent.rounds.value).toHaveLength(1);
    expect(agent.rounds.value[0]!.candidates).toHaveLength(2);
    expect(agent.session.value.messages.at(-1)?.text).toContain("正式渲染");
    preview.dispose();
  });

  it("只读回答提到示例试听卡时不触发工具核对重发", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({ reply: "示例里看到‘下面是试听卡’时，需要在卡片上点选。" }),
            },
          },
        ],
      }),
    );
    const { agent, preview } = harness({
      fetchImpl,
      gateway: { ...createOfflineAgentConfig(), enabled: true, model: "custom:11111111-2222-4333-8444-555555555555" },
    });
    await agent.submit("只解释什么是试听卡");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(agent.rounds.value).toHaveLength(0);
    preview.dispose();
  });

  it("在线模型 tools 计划：直接呈现两版候选；只读请求拒绝执行写计划", async () => {
    const model = "custom:11111111-2222-4333-8444-555555555555";
    const validPlan = JSON.stringify({
      reply: "两版只改降噪深度。",
      plan: {
        mode: "tools",
        steps: [
          {
            tool: "render_preview",
            args: {
              variants: [
                { params: { "denoise.enabled": true, "denoise.maxReductionDb": 1 } },
                { params: { "denoise.enabled": true, "denoise.maxReductionDb": 2 } },
              ],
              present: true,
            },
          },
        ],
      },
    });
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ message: { role: "assistant", content: validPlan } }] }),
    );
    const gateway: AgentGatewayConfig = {
      ...createOfflineAgentConfig(),
      enabled: true,
      model,
      maxRetries: 0,
      maxIterations: 4,
      maxToolCalls: 8,
    };
    const host = harness({ gateway, fetchImpl });
    await host.agent.submit("副歌有点刺，但我只想要柔一点");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const request = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as {
      messages: { role: string; content: string }[];
    };
    expect(request.messages.at(-1)?.content).toContain("render_preview");
    expect(JSON.stringify(request)).not.toContain("private-fixture");
    expect(host.agent.rounds.value).toHaveLength(1);
    expect(host.agent.rounds.value[0]!.candidates.filter((candidate) => candidate.status === "ready")).toHaveLength(2);
    expect(host.agent.mode.value).toBe("online");
    expect(host.applySpy).not.toHaveBeenCalled();
    // 只读请求：模型给出写计划也整批零执行。
    const roundsBefore = host.agent.rounds.value.length;
    const processBefore = host.processCount();
    await host.agent.submit("只解释，不要处理", true);
    expect(host.agent.rounds.value).toHaveLength(roundsBefore);
    expect(host.processCount()).toBe(processBefore);
    expect(host.agent.session.value.messages.at(-1)?.text).toContain("只读");
    host.preview.dispose();
  });
});
