import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { voiceCopy, voiceLatency, voiceNames, voicePreset } from "../../../src/core/live/voiceCopy";
import { replayVersion } from "../../../src/core/live/replayVersion";
import { createTake, header, SegmentSource } from "../../../src/core/live/segments";
import { defaults } from "../../../src/core/live/parameters";
import legacy from "../../../config/live-legacy-dsp.json";
import current from "../../../config/live-dsp.json";

const bytes = readFileSync("src/workers/live/audiolens_live.wasm");
const module = new WebAssembly.Module(bytes);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
function tone(rate: number, hz = 997) {
  const count = rate + 113;
  const signal = Float32Array.from(
    { length: count * 2 },
    (_, i) => 0.04 * Math.sin((2 * Math.PI * hz * (i >> 1)) / rate) * (i % 2 ? 0.5 : 1),
  );
  return new SegmentSource([new Blob([header(rate, count), signal])], rate, "test");
}

describe("第一路原声的变声副本", () => {
  it("按锁定版本加载历史重放，拒绝非内置内核", () => {
    const t = createTake("take-abc", 48000, 1, 1, [defaults(), defaults(), defaults(), defaults()]);
    t.status = "complete";
    expect(sha(bytes)).toBe(current.sha256);
    expect(WebAssembly.Module.imports(module)).toEqual([]);
    expect(sha(readFileSync("src/workers/live/audiolens_v2_legacy.wasm"))).toBe(legacy.sha256);
    expect(replayVersion(t)).toBe("current");
    expect(replayVersion({ ...t, dspHash: legacy.sha256 })).toBe("legacy");
    expect(replayVersion({ ...t, dspHash: "0".repeat(64) })).toBeNull();
  });
  it.each([44100, 48000, 96000])("%i Hz，干端保留左右声道并精确补偿窗与保护器", async (rate) => {
    const raw = tone(rate),
      p = { ...voicePreset("broadcast"), wet: 0, tail: true, formant: 1.08 };
    const progress: number[] = [];
    const copy = await voiceCopy(module, raw, p, "test", (n) => progress.push(n));
    expect(voiceLatency(p, rate)).toBe(rate === 96000 ? 4128 : 2080);
    expect(progress).toEqual([rate, rate + 113]);
    expect(copy.meta.totalSamples).toBe(rate + 113);
    const file = async (s: SegmentSource) => sha(new Uint8Array(await s.volumes()[0]!.arrayBuffer()));
    expect(await file(copy)).toBe(await file(raw));
  });
  it("八个预设从同一原声得到不同的有限副本，选配尾音保留衰减", async () => {
    const raw = tone(48000, 8000);
    const hashes = new Set<string>();
    const before = sha(new Uint8Array(await raw.volumes()[0]!.arrayBuffer()));
    for (const preset of voiceNames) {
      const options = voicePreset(preset);
      const copy = await voiceCopy(module, raw, options, "take-abc");
      const pcm = (await copy.read(0, copy.meta.totalSamples))[0]!;
      expect(pcm.every((v) => Number.isFinite(v) && Math.abs(v) <= 0.892)).toBe(true);
      if (options.tail) {
        expect(pcm.length).toBeGreaterThan(48113);
        expect(pcm.subarray(48113).some((v) => Math.abs(v) > 1e-6)).toBe(true);
      } else expect(pcm.length).toBe(48113);
      const rendered = sha(new Uint8Array(await copy.volumes()[0]!.arrayBuffer()));
      expect(rendered).not.toBe(before);
      hashes.add(rendered);
      copy.dispose();
    }
    expect(hashes.size).toBe(8);
    expect(sha(new Uint8Array(await raw.volumes()[0]!.arrayBuffer()))).toBe(before);
  });
  it("8 kHz 明亮增益达到冻结的 3 dB，禁用尾音不延长副本", async () => {
    const raw = tone(48000, 8000);
    const copy = await voiceCopy(module, raw, voicePreset("bright"), "bright");
    const power = async (s: SegmentSource) => (await s.read(4800, 38400))[0]!.reduce((sum, v) => sum + v * v, 0);
    expect(10 * Math.log10((await power(copy)) / (await power(raw)))).toBeCloseTo(3, 2);
    const dry = await voiceCopy(module, raw, { ...voicePreset("stage"), tail: false }, "stage");
    expect(dry.meta.totalSamples).toBe(48113);
  });
  it("无效参数与短读直接终止", async () => {
    const s = tone(44100),
      p = voicePreset("tape");
    for (const patch of [
      { semitones: 13 },
      { formant: 0.7 },
      { decay: 0 },
      { wet: 101 },
      { depth: 2 },
      { hz: Infinity },
    ]) {
      await expect(voiceCopy(module, s, { ...p, ...patch }, "test")).rejects.toThrow("INVALID_PARAM");
    }
    s.dispose();
    await expect(voiceCopy(module, s, p, "test")).rejects.toThrow("INCOMPLETE_SESSION");
  });
});
