import { it, expect, vi } from "vitest";
import { createMonitorLoad } from "../../src/app/monitor-load";
import { TransportController } from "../../src/app/transport";
it("B1 装载迟到不能取得 B2 的播放权，重复装载只排队一次", async () => {
  const c = new TransportController();
  let release = () => {};
  const first = new Promise<void>((done) => {
    release = done;
  });
  const load = vi
    .spyOn(c, "load")
    .mockImplementationOnce(() => first)
    .mockResolvedValue(undefined);
  vi.spyOn(c, "seek").mockImplementation(() => {});
  vi.spyOn(c, "setVolume").mockImplementation(() => {});
  vi.spyOn(c, "setMuted").mockImplementation(() => {});
  vi.spyOn(c, "setRate").mockImplementation(() => {});
  const errors = vi.fn();
  const m = createMonitorLoad(c, () => 552, errors);
  const original = [Float32Array.of(0.2)];
  const source = { original, processed: [Float32Array.of(0.3)], sampleRate: 48000, matchGainDb: 0, urls: null };
  m.replace(source);
  const a = m.ensure();
  await Promise.resolve();
  m.replace({ ...source, processed: [Float32Array.of(0.6)] });
  const b = m.ensure();
  expect(m.ensure()).toBe(b);
  release();
  expect(await a).toBe(false);
  expect(await b).toBe(true);
  expect(load).toHaveBeenCalledTimes(2);
  expect(load.mock.calls[1]?.[1][0]?.[0]).toBeCloseTo(0.6);
  expect(c.seek).toHaveBeenCalledTimes(1);
  expect(c.seek).toHaveBeenCalledWith(552);
  expect(errors).not.toHaveBeenCalled();
  await m.dispose();
});
