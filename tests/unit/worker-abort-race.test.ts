/**
 * 处理 Worker 中止竞态：处理已返回但中止信号已置位时，仍只返回 aborted。
 */
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveProcess: null as null | (() => void),
}));

vi.mock("../../src/core/process/chain", () => ({
  process: vi.fn(
    () =>
      new Promise((resolve) => {
        mocks.resolveProcess = () => {
          resolve(undefined as unknown as import("../../src/core/process/types").ProcessResult);
        };
      }),
  ),
}));

import { ProcessWorkerSession, type ProcessWorkerResponse } from "../../src/workers/process.worker";
import type { ParamState } from "../../src/core/params/types";

describe("处理 Worker 中止竞态", () => {
  it("处理完成前收到 abort，只返回一次 aborted 且不返回 result", async () => {
    mocks.resolveProcess = null;
    const events: ProcessWorkerResponse[] = [];
    const session = new ProcessWorkerSession((message) => events.push(message));
    const running = session.handle({
      type: "process",
      requestId: "race-1",
      samples: [new Float32Array(8)],
      sampleRate: 48000,
      params: {} as ParamState,
    });
    await Promise.resolve();
    expect(mocks.resolveProcess).not.toBeNull();
    await session.handle({ type: "abort", requestId: "race-1" });
    mocks.resolveProcess?.();
    await running;
    const aborted = events.filter((event) => event.type === "aborted");
    expect(aborted).toHaveLength(1);
    expect(aborted[0]?.requestId).toBe("race-1");
    expect(events.some((event) => event.type === "result")).toBe(false);
  });

  it("处理完成后正常返回 result", async () => {
    mocks.resolveProcess = null;
    const events: ProcessWorkerResponse[] = [];
    const session = new ProcessWorkerSession((message) => events.push(message));
    const running = session.handle({
      type: "process",
      requestId: "race-2",
      samples: [new Float32Array(8)],
      sampleRate: 48000,
      params: {} as ParamState,
    });
    await Promise.resolve();
    mocks.resolveProcess?.();
    await running;
    expect(events.some((event) => event.type === "result" && event.requestId === "race-2")).toBe(true);
    expect(events.some((event) => event.type === "aborted")).toBe(false);
  });
});
