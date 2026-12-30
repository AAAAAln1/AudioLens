import { vi } from "vitest";
import { createStudioPreviewService } from "../../../src/app/studio-preview";
import type { CommitChosenInput, CommitOutcome } from "../../../src/app/studio-commit";
import { createDefaultState } from "../../../src/core/params/defaults";
import type { ProcessResult } from "../../../src/core/process/types";
import { measurementFixture } from "./measurement-fixture";

/** 使用真实片段服务与受控 DSP，在整曲端口单独记录提交与撤销。 */
export function studioFixture(wait?: () => Promise<ProcessResult>) {
  const params = createDefaultState();
  const sampleRate = 48000;
  const pcm = Float32Array.from({ length: sampleRate * 2 }, (_, i) => 0.15 * Math.sin(i * 0.1));
  const source = {
    meta: { sampleRate, channels: 2, totalSamples: pcm.length, name: "classroom.wav" },
    async read(start: number, count: number) {
      return [pcm.slice(start, start + count), pcm.slice(start, start + count)];
    },
    dispose() {},
  };
  const measurement = measurementFixture({ sampleRate, samplesPerChannel: pcm.length, lufs: -18, truePeakDbtp: -12 });
  const process = vi.fn(async (samples: readonly Float32Array[]) => {
    if (wait) await wait();
    return {
      samples: samples.map((channel) => channel.map((value) => value * 0.9)),
      sampleRate,
      stages: [],
      metricsBefore: measurement,
      metricsAfter: measurement,
      warnings: [],
      deterministicFingerprint: "preview",
    };
  });
  const previewService = createStudioPreviewService({
    getSource: () => source,
    getSourceVersion: () => "1/1/1",
    getParams: () => params,
    getChain: () => "product",
    getSelection: () => null,
    process,
    measure: async () => measurement,
  });
  const commitChosen = vi.fn(
    async (input: CommitChosenInput): Promise<CommitOutcome> => ({
      ok: true,
      receipt: {
        transactionId: "txn-1",
        candidateId: input.candidateId,
        paramsFingerprint: input.paramsFingerprint,
        beforeParams: params,
        afterParams: input.params,
        changeSet: [],
        beforeResultFingerprint: null,
        afterResultFingerprint: "whole",
        verifyReport: { schemaVersion: 1, loudnessMatchGainDb: 0, overallStatus: "pass", metrics: [] },
        publishedAt: new Date().toISOString(),
        sessionId: 1,
        paramsRevision: 2,
        resultId: 2,
      },
    }),
  );
  const undoCommitted = vi.fn(() => ({ ok: true as const, restored: true }));
  const commitPort = {
    commitChosen,
    undoCommitted,
    canUndoCommitted: () => !undoCommitted.mock.calls.length,
    getReceipt: () => null,
  };
  return {
    process,
    commitChosen,
    undoCommitted,
    props: {
      params,
      measurement,
      previewService,
      commitPort,
      getSourceVersion: () => previewService.sourceVersion(),
      getCommitExpectation: () => ({ sessionId: 1, paramsRevision: 1, resultId: 1, sourceVersion: "1/1/1" }),
    },
  };
}
