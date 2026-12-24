import { afterEach, expect, it, vi } from "vitest";
import { bufferPacket } from "../../../src/core/live/mix";
import type { Reading } from "../../../src/core/live/analysis";

afterEach(() => vi.unstubAllGlobals());

it("Worker 无后续 PCM 也发送掉线和欠载快照，控制与缓冲归还独立", async () => {
  const readings: Reading[] = [];
  const scope = {
    onmessage: vi.fn(),
    postMessage: (message: { reading?: Reading }) => {
      if (message.reading) readings.push(structuredClone(message.reading));
    },
  };
  const stream = { onmessage: vi.fn(), postMessage: vi.fn() };
  vi.stubGlobal("self", scope);
  await import("../../../src/workers/live/analysis.worker");
  scope.onmessage({ data: { kind: "init", rate: 48000 }, ports: [stream] });
  scope.onmessage({ data: { kind: "trial", step: 0 } });
  scope.onmessage({ data: { kind: "muted", step: 1 } });
  stream.onmessage({ data: { ...bufferPacket(), mask: 1, n: 960 } });
  expect(stream.postMessage).toHaveBeenCalledOnce();
  expect(readings[0]?.progress).toBe(0);
  scope.onmessage({ data: { kind: "device", step: 960 } });
  expect(readings[1]?.alerts[0]).toMatchObject({ id: 2, frame: "960" });
  expect(readings[1]?.meters).toHaveLength(0);
  stream.onmessage({ data: { type: "gap", frame: 960, n: 17 } });
  expect(readings[2]?.alerts.map((item) => item.id)).toEqual([2, 6]);
  expect(readings[2]?.frame).toBe(977);
});
