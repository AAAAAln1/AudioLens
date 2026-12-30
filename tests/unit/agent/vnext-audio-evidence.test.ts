import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { useAgent } from "../../../src/app/useAgent";
import { decodeWav } from "../../../src/core/audio/wav";
import { measure } from "../../../src/core/measure";
import { measureAudio, processAudio } from "../../../src/app/audio-jobs";
import { createStudioPreviewService, type StudioPreviewDeps } from "../../../src/app/studio-preview";
import { metricSummary, pcmFingerprint } from "../../../src/core/agent/vnext/candidates";
import { mergeEffectiveChecked } from "../../../src/core/agent/vnext/param-merge";
import { PreviewCache, pcmBytes } from "../../../src/core/agent/vnext/preview-cache";
import { MemoryAudioSource } from "../../../src/core/audio/AudioSource";
import { createDefaultState } from "../../../src/core/params/defaults";

type Pcm = readonly Float32Array[];

it.each([
  ["先测一下响度和真峰值，再增强起音，给我两版听听。别动低频，不要直接应用到全曲。", 2],
  ["降噪最大衰减设为 1 dB", 1],
] as const)("首次单项调音隔离默认处理，使用真实产品链复测 %s", async (text, count) => {
  const { samples, sampleRate } = decodeWav(readFileSync("tests/fixtures/input/classroom.wav"));
  const source = new MemoryAudioSource(samples, sampleRate, "input.wav");
  const params = createDefaultState();
  const measurement = measure(samples, sampleRate);
  const preview = createStudioPreviewService({
    getSource: () => source,
    getSourceVersion: () => "input",
    getParams: () => params,
    getChain: () => "product",
  });
  const agent = useAgent({
    chain: "product",
    studioPreview: preview,
    getSourceVersion: preview.sourceVersion,
    getParams: () => params,
    getMeasurement: () => measurement,
    getResultFingerprint: () => null,
    applyParams: vi.fn(),
    restoreParams: vi.fn(),
  });
  try {
    await agent.submit(text);
    const candidates = agent.rounds.value[0]?.candidates ?? [];
    expect(candidates).toHaveLength(count);
    for (const { summary } of candidates) {
      expect(summary.patch).toMatchObject({
        "filter.autoRepair": false,
        "eq.enabled": false,
        "dynamics.enabled": false,
      });
      const { dry, variant } = summary.remeasure!;
      expect(variant.harshDb - dry.harshDb).toBeLessThanOrEqual(0.5);
      expect(variant.clippingCount).toBe(0);
      expect(variant.truePeakDbtp).toBeLessThan(0);
    }
    expect(params).toEqual(createDefaultState());
    expect(agent.transactions.value).toHaveLength(0);
  } finally {
    preview.dispose();
  }
});

function report(id: string, data: object) {
  process.stdout.write(
    `AUDIO_EVIDENCE ${JSON.stringify({ id, ...data }, (_, value) => {
      if (typeof value === "number") expect(Number.isFinite(value)).toBe(true);
      return value;
    })}\n`,
  );
}

function signal(rate: number, channels: number, seconds: number, kind: string, pulse: number) {
  const left = new Float32Array(rate * seconds);
  if (kind !== "silence") {
    const scale = kind === "low" ? 0.00001 : 1;
    for (let i = 0; i < left.length; i++) {
      const t = (2 * Math.PI * i) / rate;
      left[i] = scale * (0.15 * Math.sin(80 * t) + 0.09 * Math.sin(330 * t));
    }
    left[pulse] = scale * (kind === "burst" ? 0.99 : 0.8);
  }
  return channels === 1 ? [left] : [left, left.map((v) => v * (kind === "phase" ? -1 : 0.9))];
}

function peakIndices(pcm: Pcm) {
  return pcm.map((channel) => {
    let peak = 0;
    for (let i = 0; i < channel.length; i++) {
      if (!Number.isFinite(channel[i])) throw new Error(`Invalid PCM at ${i}`);
      if (Math.abs(channel[i]!) > Math.abs(channel[peak]!)) peak = i;
    }
    return peak;
  });
}

function difference(a: Pcm, b: Pcm) {
  let maxAbs = 0,
    energy = 0;
  a.forEach((channel, c) => {
    const other = b[c]!;
    for (let i = 0; i < channel.length; i++) {
      const delta = channel[i]! - other[i]!;
      maxAbs = Math.max(maxAbs, Math.abs(delta));
      energy += delta * delta;
    }
  });
  return { maxAbs, rms: Math.sqrt(energy / (a.length * a[0]!.length)) };
}

function setup(input: Float32Array[], rate: number, process?: StudioPreviewDeps["process"]) {
  const source = new MemoryAudioSource(input, rate, "synthetic");
  const reads = vi.spyOn(source, "read");
  const params = createDefaultState();
  // 固定其他可选模块，只比较高通滤波对脉冲和低频的影响。
  for (const key of [
    "eq.enabled",
    "loudness.normalize",
    "filter.autoRepair",
    "filter.lowPassEnabled",
    "dynamics.enabled",
    "stereo.enabled",
    "dynamicEq.enabled",
    "saturation.enabled",
    "transient.enabled",
    "deEsser.enabled",
  ]) {
    params[key] = { value: false, source: "user", reason: null };
  }
  const service = createStudioPreviewService({
    getSource: () => source,
    getSourceVersion: () => "synthetic",
    getParams: () => params,
    getChain: () => "product",
    ...(process ? { process } : {}),
  });
  const base = service.captureBase();
  const variant = (id: string, hz: number, extra: Record<string, number | boolean> = {}) => {
    const patch = { "filter.highPassHz": hz, ...extra };
    const merged = mergeEffectiveChecked(base.params, patch, base.chain);
    if (!merged.ok) throw new Error(JSON.stringify(merged));
    return {
      id,
      parentId: null,
      source: "model" as const,
      target: "filter",
      protections: [],
      patch,
      effective: merged.state,
    };
  };
  return { service, base, variant, reads };
}

async function runSignal(rate: number, channels: number, kind: string) {
  const main = kind === "long";
  const high = kind === "highCache";
  const seconds = main ? 61 : high ? 20 : 0.8;
  const start = main ? 42 * rate : high ? 0 : rate / 10;
  const end = main ? 54 * rate : high ? 20 * rate : Math.round(rate * (kind === "short" ? 0.3 : 0.7));
  const pulse = main ? 45 * rate : rate / 5;
  const input = signal(rate, channels, seconds, kind, pulse);
  const before = pcmFingerprint(input);
  const { service, base, variant, reads } = setup(input, rate);
  const snapshot = await service.prepareClip({ base, explicit: { start, end } });
  const { clipId } = snapshot.clip;
  expect(snapshot.clip).toMatchObject({ start, end });
  const context = main ? [1920000, 2688000] : [0, input[0]!.length];
  expect([snapshot.contextStart, snapshot.contextEnd]).toEqual(context);
  const dry = service.getClipDryPcm(clipId)!;
  const dryHash = pcmFingerprint(dry);
  expect(dryHash).toBe(pcmFingerprint(input.map((c) => c.subarray(start, end))));
  const variants = [variant("a", 50), variant("b", 110)];
  const batch = await service.renderCandidates({ base, clipId, variants });
  expect(batch.dsp).toBe(2);
  const first = service.stats();
  const ready = batch.candidates.filter((c) => c.summary.status === "ready");
  const quiet = ["silence", "low"].includes(kind);
  if (quiet || kind === "short") expect(batch.equalLoudnessGroup).toBe(false);
  else expect(batch.equalLoudnessGroup).toBe(true);
  if (kind === "silence") expect(ready.length).toBeLessThan(2);
  else expect(ready.length).toBe(2);
  const tracks = [
    { id: "dry", pcm: dry, gain: batch.originalGainDb, raw: snapshot.dryMetrics },
    ...ready.map(({ summary, pcm }) => ({
      id: summary.id,
      pcm: pcm!,
      gain: summary.monitorGainDb!,
      raw: summary.remeasure!.variant,
    })),
  ];
  const outputs = [];
  for (const { id, pcm, gain, raw } of tracks) {
    expect(pcm.map((c) => c.length)).toEqual(Array(channels).fill(end - start));
    const peaks = peakIndices(pcm);
    const offsets = kind === "silence" ? [] : peaks.map((peak) => peak - (pulse - start));
    for (const offset of offsets) expect(Math.abs(offset), `${id} peak offset ${offset}`).toBeLessThanOrEqual(1);
    expect(gain).toBeLessThanOrEqual(0);
    // 在独立 PCM 副本上施加监听增益，复测实际输出，避免用 dB 加法代替测量。
    const factor = 10 ** (gain / 20);
    const measurement = await measureAudio(
      pcm.map((c) => c.map((v) => v * factor)),
      rate,
    );
    expect([measurement.lufs, measurement.truePeakDbtp, measurement.peakDb].every(Number.isFinite)).toBe(true);
    const monitored = metricSummary(measurement);
    if (batch.equalLoudnessGroup) expect(monitored.truePeakDbtp).toBeLessThanOrEqual(-1 + 1e-6);
    outputs.push({
      id,
      hash: pcmFingerprint(pcm),
      peaks,
      offsets,
      gainDb: gain,
      raw,
      monitored,
      vsDry: difference(dry, pcm),
    });
  }
  const lufs = outputs.map((o) => o.monitored.lufs);
  const spreadLu = Math.max(...lufs) - Math.min(...lufs);
  if (batch.equalLoudnessGroup) expect(spreadLu).toBeLessThanOrEqual(0.5);
  const diff = ready.length === 2 ? difference(ready[0]!.pcm!, ready[1]!.pcm!) : null;
  if (diff) expect(diff.maxAbs).toBeGreaterThanOrEqual(1e-6);
  if (kind === "phase") expect(snapshot.measurement.correlation).toBeLessThan(-0.99);
  if (main || high) {
    expect(first.bytes).toBe(2 * channels * (end - start) * 4);
    const replay = await service.renderCandidates({ base, clipId, variants });
    expect(replay.dsp).toBe(0);
    expect(replay.candidates.map((c) => pcmFingerprint(c.pcm!))).toEqual(outputs.slice(1).map((o) => o.hash));
    expect(service.stats().hits).toBe(2);
  }
  const readRanges = reads.mock.calls.map(([offset, count]) => [offset, offset + count]);
  expect(readRanges).toEqual([context]);
  const cached = service.stats();
  service.dispose();
  const released = service.stats();
  expect(released).toMatchObject({ bytes: 0, entries: 0, candidates: 0, clips: 0 });
  const after = pcmFingerprint(input);
  expect(after).toBe(before);
  expect(pcmFingerprint(dry)).toBe(dryHash);
  expect(input.map((c) => c.byteLength)).toEqual(Array(channels).fill(seconds * rate * 4));
  report(main ? "S02/S06" : "S04", {
    rate,
    channels,
    kind,
    frames: input[0]!.length,
    audibleFrames: dry[0]!.length,
    correlation: snapshot.measurement.correlation,
    start,
    end,
    pulse: kind === "silence" ? null : pulse,
    readRanges,
    before,
    after,
    contextHash: pcmFingerprint(input.map((c) => c.subarray(...context))),
    patches: variants.map((v) => v.patch),
    status: batch.candidates.map((c) => c.summary.failureCode ?? c.summary.status),
    outputs,
    diff,
    equal: batch.equalLoudnessGroup,
    reason: batch.equalLoudnessReason,
    spreadLu,
    renderer: batch.candidates[0]!.summary.rendererVersion,
    replayDsp: main || high ? cached.dspTotal - first.dspTotal : null,
    first,
    cached,
    released,
  });
}

it("S02/S06 48 kHz 42–54 秒双声道脉冲、两版真实 DSP 和缓存复听", () => runSignal(48000, 2, "long"));
for (const rate of [8000, 44100, 48000, 96000, 192000]) {
  for (const channels of [1, 2]) it(`S04 ${rate} Hz × ${channels}`, () => runSignal(rate, channels, "tone"));
}
it("S04 192 kHz 双声道 20 秒真实渲染、复听及释放", () => runSignal(192000, 2, "highCache"));
for (const kind of ["silence", "low", "burst", "phase", "short"]) it(`S04 ${kind}`, () => runSignal(48000, 2, kind));

for (const fault of ["OVER_PEAK", "NON_FINITE", "LENGTH_MISMATCH", "WORKER_ERROR"]) {
  it(`S06 ${fault} 仅第二版失败，重试复用第一版`, async () => {
    const input = signal(48000, 1, 0.6, "tone", 9600);
    let calls = 0;
    // 在真实产品链返回边界注入一次故障，重试不再干预。
    const { service, base, variant } = setup(input, 48000, async (pcm, rate, params, options) => {
      calls++;
      const result = await processAudio(pcm, rate, params, { ...options, chain: "product" });
      if (calls !== 2) return result;
      if (fault === "WORKER_ERROR") throw Object.assign(new Error("injected"), { code: fault });
      const channel = result.samples[0]!.slice();
      if (fault === "LENGTH_MISMATCH") return { ...result, samples: [channel.subarray(1)] };
      channel[9600] = fault === "OVER_PEAK" ? 1 : Number.NaN;
      return { ...result, samples: [channel] };
    });
    const { clip } = await service.prepareClip({ base, explicit: { start: 0, end: 28800 } });
    const request = { base, clipId: clip.clipId, variants: [variant("a", 50), variant("b", 110)] };
    const initial = await service.renderCandidates(request);
    expect(initial.candidates[1]).toMatchObject({ pcm: null, summary: { status: "failed", failureCode: fault } });
    expect(service.getCandidate("b")).toBeNull();
    const good = service.getCandidate("a")!.pcm!;
    expect(good[0]).toHaveLength(28800);
    const first = service.stats();
    const retry = await service.renderCandidates(request);
    expect(calls).toBe(3);
    expect(retry.dsp).toBe(1);
    expect(retry.candidates[0]!.pcm).toBe(good);
    expect(retry.candidates.map((c) => c.summary.status)).toEqual(["ready", "ready"]);
    const diff = difference(good, retry.candidates[1]!.pcm!);
    expect(diff.maxAbs).toBeGreaterThan(1e-6);
    const cached = service.stats();
    service.dispose();
    report("S06-fault", {
      injected: fault,
      inputHash: pcmFingerprint(input),
      initial: initial.candidates.map((c) => c.summary.failureCode ?? c.summary.status),
      first,
      retryDsp: retry.dsp,
      calls,
      diff,
      outputs: retry.candidates.map((c) => ({ hash: pcmFingerprint(c.pcm!), raw: c.summary.remeasure!.variant })),
      cached,
      released: service.stats(),
    });
  });
}

for (const kind of ["quantized", "samePcm"]) {
  it(`S06 ${kind} 等效候选不可选`, async () => {
    const input = signal(48000, 1, 0.6, "tone", 9600);
    const { service, base, variant } = setup(input, 48000);
    const { clip } = await service.prepareClip({ base, explicit: { start: 0, end: 28800 } });
    // 高通步长为 1 Hz，模拟上游量化后提交。另一组改变未启用的去齿音参数。
    const requested = [50.1, 50.4];
    const variants =
      kind === "quantized"
        ? requested.map((v, i) => variant(String(i), Math.round(v)))
        : [-2, -6].map((v, i) => variant(String(i), 50, { "deEsser.enabled": false, "deEsser.rangeDb": v }));
    const outputs: Pcm[] = [];
    const batch = await service.renderCandidates({
      base,
      clipId: clip.clipId,
      variants,
      onCandidate: ({ pcm }) => {
        if (pcm) outputs.push(pcm);
      },
    });
    expect(batch.dsp).toBe(kind === "quantized" ? 1 : 2);
    expect(batch.duplicates).toEqual(["1"]);
    expect(batch.candidates[1]).toMatchObject({ pcm: null, summary: { failureCode: "EQUIVALENT" } });
    expect(service.getCandidate("1")).toBeNull();
    const diff = difference(outputs[0]!, outputs[1]!);
    expect(diff.maxAbs).toBe(0);
    const cached = service.stats();
    service.dispose();
    report("S06-duplicate", {
      kind,
      requestedHz: kind === "quantized" ? requested : null,
      patches: variants.map((v) => v.patch),
      inputHash: pcmFingerprint(input),
      hashes: outputs.map(pcmFingerprint),
      diff,
      duplicates: batch.duplicates,
      cached,
      released: service.stats(),
    });
  });
}

it("S04 192 kHz 20 秒双声道 PCM 超限淘汰与释放", () => {
  const cache = new PreviewCache<Pcm>();
  const snapshots = [];
  for (let i = 0; i < 4; i++) {
    const pcm = [new Float32Array(3840000).fill(0.1), new Float32Array(3840000).fill(-0.1)];
    expect(pcmBytes(pcm)).toBe(30720000);
    cache.set(String(i), pcm, pcmBytes(pcm), i < 2 ? "old" : "new");
    snapshots.push(cache.stats());
    expect(cache.stats().bytes).toBeLessThanOrEqual(cache.stats().limitBytes);
  }
  expect(cache.has("0")).toBe(false);
  expect(cache.stats()).toMatchObject({ entries: 3, bytes: 92160000, evictions: 1 });
  cache.clear();
  expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0 });
  report("S04-cache", { rate: 192000, channels: 2, seconds: 20, snapshots, released: cache.stats() });
});
