import { expect, vi } from "vitest";
import { processAudio } from "../../../src/app/audio-jobs";
import { createStudioCommitPort } from "../../../src/app/studio-commit";
import { createStudioPreviewService } from "../../../src/app/studio-preview";
import type { useAgent } from "../../../src/app/useAgent";
import { useParamHistory } from "../../../src/app/useParamHistory";
import { usePipeline } from "../../../src/app/usePipeline";
import { MemoryAudioSource } from "../../../src/core/audio/AudioSource";
import { assessCapacity } from "../../../src/core/audio/import-budget";
import { measure } from "../../../src/core/measure";
import type { ParamState } from "../../../src/core/params/types";

type Agent = ReturnType<typeof useAgent>;

// 仅替换文件解码。试听和全曲均通过产品 DSP，发布与撤销共用真实历史。
export async function studioFixture({
  initial = {},
  inputLufs,
  published = false,
}: { initial?: Record<string, unknown>; inputLufs?: number; published?: boolean } = {}) {
  const sampleRate = 16000;
  const totalSamples = inputLufs === undefined ? 4 * sampleRate : sampleRate;
  const samples = [440, 441].map((hz) =>
    Float32Array.from({ length: totalSamples }, (_, i) => {
      const t = (2 * Math.PI * i) / sampleRate;
      return (
        0.08 *
        (i < sampleRate ? 1 : 0.16) *
        (Math.sin((i < sampleRate ? hz : hz + 2700) * t) + 0.22 * Math.sin(3200 * t) + 0.3 * Math.sin(950 * t))
      );
    }),
  );
  if (inputLufs !== undefined) {
    const gain = 10 ** ((inputLufs - measure(samples, sampleRate).lufs) / 20);
    for (const channel of samples) for (let i = 0; i < channel.length; i++) channel[i] = channel[i]! * gain;
  }
  const source = new MemoryAudioSource(samples, sampleRate, "voice.wav");
  const processFull = vi.fn(processAudio);
  const pipeline = usePipeline({
    decodeFile: async () => ({
      samples,
      sampleRate,
      samplesPerChannel: totalSamples,
      channels: 2,
      source,
      mode: "memory",
      longAudio: false,
      verdict: assessCapacity({
        totalSamples,
        channels: 2,
        sampleRate,
        fileBytes: totalSamples * 8,
        streamingAvailable: false,
      }),
    }),
    measure: async (input, rate) => measure(input, rate),
    process: processFull,
  });
  await pipeline.loadFile(new File([], "voice.wav"));
  if (Object.keys(initial).length) pipeline.setParamState(pipeline.mergeParams(initial));
  const getParams = () => pipeline.state.value.params;
  if (published) {
    await pipeline.applyParams({ params: getParams() });
    expect(pipeline.identity.canExport.value).toBe(true);
    processFull.mockClear();
  }
  const restoreParams = vi.fn((previous: ParamState) => pipeline.setParamState(previous));
  const invalidateResult = vi.fn((reason: string) => pipeline.invalidateResult(reason));
  const history = useParamHistory({ getParams, setParams: restoreParams, invalidateResult });
  const record = vi.spyOn(history, "record");
  let seq = 0;
  const studioCommit = createStudioCommitPort({
    pipeline,
    paramHistory: history,
    nextId: () => `studio-${++seq}`,
    now: () => new Date().toISOString(),
  });
  const commitChosen = vi.spyOn(studioCommit, "commitChosen");
  const getCommitExpectation = () => {
    const { sessionId, paramsRevision, resultId } = pipeline.identity;
    return {
      sessionId: sessionId.value,
      paramsRevision: paramsRevision.value,
      resultId: resultId.value,
      sourceVersion: `${sessionId.value}/${paramsRevision.value}/${resultId.value}`,
    };
  };
  const getScope = () => getCommitExpectation().sourceVersion;
  const studioPreview = createStudioPreviewService({
    getSource: () => source,
    getSourceVersion: getScope,
    getParams,
    getChain: () => pipeline.chain,
  });
  const applyParams = vi.fn(async () => {
    throw new Error("禁止旧路径直接写入");
  });
  const deps = {
    canExport: () => pipeline.identity.canExport.value,
    getParams,
    restoreParams,
    applyParams,
    getScope,
    getCommitExpectation,
    getSourceVersion: studioPreview.sourceVersion,
    studioPreview,
    studioCommit,
    chain: pipeline.chain,
    getResultFingerprint: () => pipeline.state.value.processResult?.deterministicFingerprint ?? null,
    getMeasurement: () => pipeline.state.value.measurement,
    getDiagnosis: () => pipeline.state.value.diagnosis,
    retryDelayMs: 0,
  };
  const before = getParams();
  const baseline = getCommitExpectation();
  function expectUnchanged(agent: Agent) {
    expect(applyParams).not.toHaveBeenCalled();
    expect(restoreParams).not.toHaveBeenCalled();
    expect(invalidateResult).not.toHaveBeenCalled();
    expect(commitChosen).not.toHaveBeenCalled();
    expect(processFull).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(getCommitExpectation()).toEqual(baseline);
    expect(getParams()).toBe(before);
    expect(agent.transactions.value).toHaveLength(0);
  }
  function ready(agent: Agent) {
    const round = agent.rounds.value.at(-1);
    expect(
      round,
      JSON.stringify(agent.toolCards.value) + agent.session.value.messages.map((m) => m.text).join("\n"),
    ).toMatchObject({ active: true, canCommit: true });
    const candidate = round!.candidates.find((c) => c.status === "ready")!;
    expect(studioPreview.getCandidate(candidate.id)?.pcm?.[0]?.length).toBeGreaterThan(0);
    expect(candidate.summary.remeasure).toBeTruthy();
    return candidate;
  }
  function preview(agent: Agent) {
    expectUnchanged(agent);
    return ready(agent);
  }
  async function commit(agent: Agent) {
    const candidate = preview(agent);
    agent.chooseCandidate(candidate.id);
    const outcome = await agent.commitCandidate(candidate.id);
    expect(outcome).toMatchObject({ ok: true });
    expect(applyParams).not.toHaveBeenCalled();
    expect(processFull).toHaveBeenCalledTimes(1);
    expect(commitChosen).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(agent.transactions.value).toHaveLength(1);
    const tx = agent.transactions.value[0]!;
    expect(tx.transactionId).toBe(history.peekUndoId());
    expect(tx.afterResultFingerprint).toBe(deps.getResultFingerprint());
    expect(tx.afterParams).toEqual(getParams());
    expect(tx.changeSet.length).toBeGreaterThan(0);
    expect(agent.lastEvaluation.value?.transactionId).toBe(tx.transactionId);
    return tx;
  }
  return {
    deps,
    pipeline,
    history,
    record,
    before,
    applyParams,
    processFull,
    commitChosen,
    restoreParams,
    invalidateResult,
    getParams,
    expectUnchanged,
    ready,
    preview,
    commit,
  };
}
