/**
 * S01/S07/S08/S09 全曲提交端口：显式确认、暂存发布、失败不发布、共享事务撤销。
 */
import { describe, expect, it, vi } from "vitest";
import { assessCapacity } from "../../../src/core/audio/import-budget";
import { MemoryAudioSource } from "../../../src/core/audio/AudioSource";
import { AudioLensError } from "../../../src/core/errors";
import { measure } from "../../../src/core/measure/index";
import { paramsFingerprint } from "../../../src/core/agent/vnext/candidates";
import type { ProcessFn } from "../../../src/app/audio-jobs";
import { createStudioCommitPort, type CommitExpectation } from "../../../src/app/studio-commit";
import { useParamHistory } from "../../../src/app/useParamHistory";
import { usePipeline } from "../../../src/app/usePipeline";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { ParamState } from "../../../src/core/params/types";
import type { ProcessResult } from "../../../src/core/process/types";

const SR = 48000;
function channels(frames = 4800): Float32Array[] {
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let index = 0; index < frames; index += 1) {
    const value = 0.2 * Math.sin((2 * Math.PI * 440 * index) / SR);
    left[index] = value;
    right[index] = -value;
  }
  return [left, right];
}

async function setup(
  processOverride?: (params: ParamState, signal?: AbortSignal, call: number) => Promise<ProcessResult> | ProcessResult,
) {
  const samples = channels();
  const metrics = measure(samples, SR);
  let calls = 0;
  const processFn = vi.fn<ProcessFn>(async (input, sampleRate, params, options) => {
    calls += 1;
    if (processOverride) return processOverride(params, options?.signal, calls);
    const output = input.map((channel) => channel.map((value) => value * 0.8));
    return {
      samples: output,
      sampleRate,
      stages: [],
      metricsBefore: metrics,
      metricsAfter: measure(output, sampleRate),
      warnings: [],
      deterministicFingerprint: `fp-${calls}`,
    };
  });
  const pipeline = usePipeline({
    decodeFile: async () => ({
      samples,
      sampleRate: SR,
      samplesPerChannel: samples[0]!.length,
      channels: 2,
      source: new MemoryAudioSource(samples, SR, "voice.wav"),
      mode: "memory",
      longAudio: false,
      verdict: assessCapacity({
        totalSamples: samples[0]!.length,
        channels: 2,
        sampleRate: SR,
        fileBytes: 4800,
        streamingAvailable: false,
      }),
    }),
    measure: async (input, rate) => measure(input, rate),
    process: processFn,
  });
  await pipeline.loadFile(new File(["test"], "voice.wav"));
  // 先形成一份可导出的基线结果与手调参数。
  const baselineParams = pipeline.mergeParams({ "loudness.targetLufs": -16 });
  await pipeline.applyParams({ params: baselineParams });
  expect(pipeline.state.value.stage).toBe("done");
  expect(pipeline.identity.canExport.value).toBe(true);
  const paramHistory = useParamHistory({
    getParams: () => pipeline.state.value.params,
    setParams: (next) => pipeline.setParamState(next),
    invalidateResult: (reason) => pipeline.invalidateResult(reason),
    now: () => "2026-12-29T00:00:00.000Z",
  });
  let seq = 0;
  const port = createStudioCommitPort({
    pipeline,
    paramHistory,
    nextId: () => `agtxn-${++seq}`,
    now: () => "2026-12-29T01:00:00.000Z",
  });
  const expectation = (): CommitExpectation => ({
    sessionId: pipeline.identity.sessionId.value,
    paramsRevision: pipeline.identity.paramsRevision.value,
    resultId: pipeline.identity.resultId.value,
    sourceVersion: `${pipeline.identity.sessionId.value}/${pipeline.identity.paramsRevision.value}/${pipeline.identity.resultId.value}`,
  });
  const candidateParams = pipeline.mergeParams({ "deEsser.enabled": true, "deEsser.rangeDb": -3 });
  return { pipeline, processFn, paramHistory, port, expectation, candidateParams, metrics };
}

function spyNoGlobalWrites(pipeline: ReturnType<typeof usePipeline>) {
  const stateBefore = pipeline.state.value;
  const payloadBefore = stateBefore.processResult;
  return {
    expectUntouched() {
      const live = pipeline.state.value;
      expect(live.params).toBe(stateBefore.params);
      expect(live.processResult).toBe(payloadBefore);
      expect(live.verifyReport).toBe(stateBefore.verifyReport);
      expect(live.stage).toBe("done");
      expect(live.resultStale).toBe(stateBefore.resultStale);
      expect(pipeline.identity.resultId.value).toBe(1);
    },
  };
}

describe("S07 全曲应用唯一写入路径", () => {
  it("暂存渲染期间不写全局；无 await 发布段一次切换参数、结果、报告、identity 与一条历史", async () => {
    let hostRef: Awaited<ReturnType<typeof setup>> | null = null;
    const host = await setup(async (_params, _signal, call) => {
      if (call === 2 && hostRef) {
        // 渲染期间：参数、旧结果、旧报告、identity 都保持不变。
        const live = hostRef.pipeline.state.value;
        expect(live.stage).toBe("processing");
        expect(live.params["deEsser.enabled"]?.value).toBe(false);
        expect(live.processResult).not.toBeNull();
        expect(live.verifyReport).not.toBeNull();
        expect(hostRef.pipeline.identity.canExport.value).toBe(false);
      }
      const samples = channels();
      return {
        samples,
        sampleRate: SR,
        stages: [],
        metricsBefore: measure(samples, SR),
        metricsAfter: measure(samples, SR),
        warnings: [],
        deterministicFingerprint: `fp-${call}`,
      };
    });
    hostRef = host;
    const fingerprint = paramsFingerprint(host.candidateParams);
    const outcome = await host.port.commitChosen({
      candidateId: "c1",
      params: host.candidateParams,
      paramsFingerprint: fingerprint,
      expected: host.expectation(),
      summary: "应用助手方案（c1）到全曲",
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(host.processFn).toHaveBeenCalledTimes(2); // 基线 1 次 + 提交 1 次
    const live = host.pipeline.state.value;
    expect(live.stage).toBe("done");
    expect(live.params["deEsser.enabled"]?.value).toBe(true);
    expect(live.params["deEsser.rangeDb"]?.value).toBe(-3);
    expect(live.processResult?.deterministicFingerprint).toBe("fp-2");
    expect(live.verifyReport).not.toBeNull();
    expect(live.resultStale).toBe(false);
    expect(host.pipeline.identity.canExport.value).toBe(true);
    expect(host.paramHistory.peekUndoId()).toBe(outcome.receipt.transactionId);
    expect(outcome.receipt).toMatchObject({
      candidateId: "c1",
      paramsFingerprint: fingerprint,
      afterResultFingerprint: "fp-2",
      beforeResultFingerprint: "fp-1",
      transactionId: "agtxn-1",
    });
    expect(outcome.receipt.changeSet.map((entry) => entry.key)).toEqual(
      expect.arrayContaining(["deEsser.enabled", "deEsser.rangeDb"]),
    );
    // 正式处理链真实复测结果写入验证报告（不是片段测量）。
    expect(outcome.receipt.verifyReport.metrics.length).toBeGreaterThan(0);
  });

  it("旧令牌、双击与重复提交只生效一次；参数快照不符直接拒绝", async () => {
    const host = await setup();
    const expected = host.expectation();
    const fingerprint = paramsFingerprint(host.candidateParams);
    const first = await host.port.commitChosen({
      candidateId: "c1",
      params: host.candidateParams,
      paramsFingerprint: fingerprint,
      expected,
    });
    expect(first.ok).toBe(true);
    const callsAfterFirst = host.processFn.mock.calls.length;
    const second = await host.port.commitChosen({
      candidateId: "c1",
      params: host.candidateParams,
      paramsFingerprint: fingerprint,
      expected,
    });
    expect(second).toMatchObject({ ok: false, code: "AGENT_TRANSACTION_EXPIRED" });
    expect(host.processFn.mock.calls.length).toBe(callsAfterFirst);
    expect(host.paramHistory.peekUndoId()).toBe("agtxn-1");
    // 当前身份上的新尝试若参数指纹不符也拒绝。
    const wrong = await host.port.commitChosen({
      candidateId: "c1",
      params: host.candidateParams,
      paramsFingerprint: "bad-fingerprint",
      expected: host.expectation(),
    });
    expect(wrong).toMatchObject({ ok: false, code: "AGENT_TRANSACTION_EXPIRED" });
  });

  it("对话或草稿编辑期间拒绝提交", async () => {
    const host = await setup();
    host.pipeline.identity.draft.value = true;
    const outcome = await host.port.commitChosen({
      candidateId: "c1",
      params: host.candidateParams,
      paramsFingerprint: paramsFingerprint(host.candidateParams),
      expected: host.expectation(),
    });
    expect(outcome).toMatchObject({ ok: false, conflict: true });
    expect(host.processFn).toHaveBeenCalledTimes(1);
  });
});

describe("S08 取消、失败与并发覆盖不发布", () => {
  it("渲染失败：不发布、不增历史、回到原可导出结果", async () => {
    const host = await setup((_params, _signal, call) => {
      if (call === 2) throw new AudioLensError("WORKER_ERROR", "模拟渲染失败");
      const samples = channels();
      return {
        samples,
        sampleRate: SR,
        stages: [],
        metricsBefore: measure(samples, SR),
        metricsAfter: measure(samples, SR),
        warnings: [],
        deterministicFingerprint: `fp-${call}`,
      };
    });
    const before = host.pipeline.state.value;
    const outcome = await host.port.commitChosen({
      candidateId: "c1",
      params: host.candidateParams,
      paramsFingerprint: paramsFingerprint(host.candidateParams),
      expected: host.expectation(),
    });
    expect(outcome).toMatchObject({ ok: false, code: "WORKER_ERROR" });
    const live = host.pipeline.state.value;
    expect(live.params).toBe(before.params);
    expect(live.processResult).toBe(before.processResult);
    expect(live.verifyReport).toBe(before.verifyReport);
    expect(live.stage).toBe("done");
    expect(host.pipeline.identity.canExport.value).toBe(true);
    expect(host.paramHistory.canUndo.value).toBe(false);
    expect(host.pipeline.identity.resultId.value).toBe(1);
  });

  it("处理中取消：保留旧结果与可导出状态", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = await setup(async (_params, signal, call) => {
      if (call === 2) {
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
          void gate.then(resolve);
        });
        throw new AudioLensError("PROCESS_ABORTED", "已取消");
      }
      const samples = channels();
      return {
        samples,
        sampleRate: SR,
        stages: [],
        metricsBefore: measure(samples, SR),
        metricsAfter: measure(samples, SR),
        warnings: [],
        deterministicFingerprint: "fp-1",
      };
    });
    const controller = new AbortController();
    const pending = host.port.commitChosen({
      candidateId: "c1",
      params: host.candidateParams,
      paramsFingerprint: paramsFingerprint(host.candidateParams),
      expected: host.expectation(),
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    release();
    const outcome = await pending;
    expect(outcome).toMatchObject({ ok: false, code: "PROCESS_ABORTED" });
    const live = host.pipeline.state.value;
    expect(live.stage).toBe("done");
    expect(live.params["deEsser.enabled"]?.value).toBe(false);
    expect(host.pipeline.identity.canExport.value).toBe(true);
    expect(host.paramHistory.canUndo.value).toBe(false);
  });

  it("渲染期间发生手调或换源：发布拒绝，新状态不被旧快照覆盖", async () => {
    const host = await setup(async (_params, _signal, call) => {
      if (call === 2) {
        // 模拟渲染期间用户手调。
        host.pipeline.updateParam("deEsser.enabled", false);
        host.pipeline.updateParam("eq.enabled", false);
      }
      const samples = channels();
      return {
        samples,
        sampleRate: SR,
        stages: [],
        metricsBefore: measure(samples, SR),
        metricsAfter: measure(samples, SR),
        warnings: [],
        deterministicFingerprint: `fp-${call}`,
      };
    });
    const outcome = await host.port.commitChosen({
      candidateId: "c1",
      params: host.candidateParams,
      paramsFingerprint: paramsFingerprint(host.candidateParams),
      expected: host.expectation(),
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(["PROCESS_ABORTED", "AGENT_TRANSACTION_EXPIRED"]).toContain(outcome.code);
    const live = host.pipeline.state.value;
    expect(live.params["eq.enabled"]?.value).toBe(false);
    expect(live.params["deEsser.enabled"]?.value).toBe(false);
    expect(live.stage).toBe("ready");
    expect(host.paramHistory.canUndo.value).toBe(false);
  });
});

describe("S09 共享逻辑事务的撤销", () => {
  it("助手撤销与全局历史消费同一次修改，禁止重复撤销", async () => {
    const host = await setup();
    const beforeValues = Object.fromEntries(
      Object.entries(host.pipeline.state.value.params).map(([key, entry]) => [key, entry.value]),
    );
    const outcome = await host.port.commitChosen({
      candidateId: "c1",
      params: host.candidateParams,
      paramsFingerprint: paramsFingerprint(host.candidateParams),
      expected: host.expectation(),
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const id = outcome.receipt.transactionId;
    expect(host.port.canUndoCommitted(id)).toBe(true);
    const undone = host.port.undoCommitted(id);
    expect(undone).toEqual({ ok: true, restored: true });
    const live = host.pipeline.state.value;
    for (const [key, value] of Object.entries(beforeValues)) {
      expect(live.params[key]?.value).toEqual(value);
    }
    expect(live.resultStale).toBe(true);
    expect(live.processResult).toBeNull();
    expect(host.pipeline.identity.canExport.value).toBe(false);
    expect(host.paramHistory.canUndo.value).toBe(false);
    expect(host.port.undoCommitted(id)).toMatchObject({ ok: false, code: "AGENT_TRANSACTION_EXPIRED" });
  });

  it("先走全局历史撤销后，助手卡旧撤销失效；手动覆盖也使其失效", async () => {
    const host = await setup();
    const first = await host.port.commitChosen({
      candidateId: "c1",
      params: host.candidateParams,
      paramsFingerprint: paramsFingerprint(host.candidateParams),
      expected: host.expectation(),
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(host.paramHistory.undo()).toBe(true);
    expect(host.port.undoCommitted(first.receipt.transactionId)).toMatchObject({
      ok: false,
      code: "AGENT_TRANSACTION_EXPIRED",
    });
    // 再提交一次后手动覆盖参数：旧撤销不可用。
    await host.pipeline.applyParams({ params: host.candidateParams });
    const second = await host.port.commitChosen({
      candidateId: "c2",
      params: host.pipeline.mergeParams({ "deEsser.rangeDb": -4.5 }),
      paramsFingerprint: paramsFingerprint(host.pipeline.mergeParams({ "deEsser.rangeDb": -4.5 })),
      expected: host.expectation(),
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    host.pipeline.updateParam("eq.enabled", false);
    expect(host.port.canUndoCommitted(second.receipt.transactionId)).toBe(false);
    expect(host.port.undoCommitted(second.receipt.transactionId)).toMatchObject({ ok: false });
  });

  it("默认参数合并包含显式整曲设置，不附加预设或自动改强", async () => {
    const host = await setup();
    const desired = host.pipeline.mergeParams({ "deEsser.enabled": true, "deEsser.rangeDb": -1.5 });
    const outcome = await host.port.commitChosen({
      candidateId: "c1",
      params: desired,
      paramsFingerprint: paramsFingerprint(desired),
      expected: host.expectation(),
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const live = host.pipeline.state.value;
    // 提交后的参数与所选完整有效状态逐项相同，没有被预设或自动调强覆盖。
    for (const [key, entry] of Object.entries(desired)) {
      expect(live.params[key]?.value).toEqual(entry.value);
    }
    expect(live.params["deEsser.rangeDb"]?.value).toBe(-1.5);
    expect(createDefaultState()["deEsser.enabled"]?.value).toBe(false);
  });
});

describe("S01 隔离写守卫（反例基础）", () => {
  it("仅暂存/取消时不触碰全局状态（捕获先写再还原的旧路径）", async () => {
    const host = await setup();
    const guard = spyNoGlobalWrites(host.pipeline);
    const prepared = await host.pipeline.prepareCommit({ params: host.candidateParams });
    // 暂存结束：仍未发布。
    expect(host.pipeline.state.value.stage).toBe("verifying");
    expect(host.pipeline.state.value.params["deEsser.enabled"]?.value).toBe(false);
    prepared.cancel();
    guard.expectUntouched();
  });
});
