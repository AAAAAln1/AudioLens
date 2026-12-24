import {
  EvidenceError,
  requireFiniteNumber,
  requireNonNegativeInteger,
  requireObject,
  requirePositiveNumber,
  rejectDerivedFields,
} from "./errors.mjs";
import { summarize } from "./statistics.mjs";

const PATH_LIMITS_MS = Object.freeze({
  ndShortP0P1: { p95: 15, p99: 20, max: 30 },
  wP0P1: { p95: 45, p99: 60, max: 80 },
  ndP2: { p95: 30, p99: 40, max: 60 },
  wP2: { p95: 60, p99: 80, max: 100 },
  ndP3P4: { p95: 80, p99: 100, max: 130 },
  wP3P4: { p95: 110, p99: 140, max: 180 },
});
const MIN_CONFIDENCE = 0.9;
const MUTE_PEAK = 10 ** (-90 / 20);
const KINDS = ["gain", "mute", "query", "write"];

function invalid(path, message) {
  throw new EvidenceError("INVALID_EVIDENCE", message, path);
}

function raw(value, path) {
  const row = requireObject(value, path);
  rejectDerivedFields(row, path);
  return row;
}

function samples(values, path, minimum) {
  if (!Array.isArray(values) || values.length < minimum) invalid(path, `need at least ${minimum} samples`);
  for (let i = 0; i < values.length; i += 1) {
    if (!Number.isFinite(values[i])) invalid(`${path}[${i}]`, "expected a finite sample");
  }
  return values;
}

// 仅比较完整探测序列，去掉直流分量，不能用尾部局部重叠或指定搜索上限挑峰。
function locate(probe, waveform, path) {
  const n = probe.length;
  samples(waveform, path, n);
  const mean = probe.reduce((sum, x) => sum + x, 0) / n;
  const centered = probe.map((x) => x - mean);
  const energy = centered.reduce((sum, x) => sum + x * x, 0);
  if (!(energy > 0) || !Number.isFinite(energy)) invalid(path, "invalid probe energy");
  let best = -1;
  let second = -1;
  let frame = 0;
  for (let start = 0; start <= waveform.length - n; start += 1) {
    let sum = 0;
    let squares = 0;
    let dot = 0;
    for (let i = 0; i < n; i += 1) {
      const x = waveform[start + i];
      sum += x;
      squares += x * x;
      dot += centered[i] * x;
    }
    const variance = squares - (sum * sum) / n;
    if (!Number.isFinite(variance)) invalid(path, "invalid waveform energy");
    if (variance <= 0) continue;
    const score = dot / Math.sqrt(energy) / Math.sqrt(variance);
    if (!Number.isFinite(score) || Math.abs(score) > 1 + 1e-8) invalid(path, "unstable correlation");
    if (score > best) {
      second = best;
      best = score;
      frame = start;
    } else second = Math.max(second, score);
  }
  if (best < MIN_CONFIDENCE) invalid(path, "insufficient correlation confidence");
  if (best - second <= 1e-8) invalid(path, "ambiguous correlation peak");
  return { frame, confidence: Math.min(1, best) };
}

function channelDifference(row, path) {
  const probe = samples(row.probeWaveform, `${path}.probeWaveform`, 3);
  if (row.referenceWaveform?.length !== row.outputWaveform?.length) invalid(path, "unequal capture lengths");
  const reference = locate(probe, row.referenceWaveform, `${path}.referenceWaveform`);
  const output = locate(probe, row.outputWaveform, `${path}.outputWaveform`);
  return {
    frames: output.frame - reference.frame,
    confidence: Math.min(reference.confidence, output.confidence),
  };
}

function physical(root, counts) {
  const calibration = raw(root.calibration, "calibration");
  const rate = requirePositiveNumber(calibration.sampleRateHz, "calibration.sampleRateHz");
  const offset = channelDifference(calibration, "calibration");
  const rows = root.delayMarkers;
  if (!Array.isArray(rows) || rows.length < 1000 || rows.length !== counts.delay)
    invalid("delayMarkers", "expected all planned markers, at least 1000");
  const frames = [];
  const markerConfidence = [];
  const probes = new Set([JSON.stringify(calibration.probeWaveform)]);
  for (const [index, value] of rows.entries()) {
    const path = `delayMarkers[${index}]`;
    const row = raw(value, path);
    if (row.markerId !== index + 1) invalid(`${path}.markerId`, "expected consecutive unique IDs starting at 1");
    if (row.sampleRateHz !== rate) invalid(`${path}.sampleRateHz`, "calibration sample rate mismatch");
    const measured = channelDifference(row, path);
    const key = JSON.stringify(row.probeWaveform);
    if (probes.has(key)) invalid(`${path}.probeWaveform`, "duplicate probe");
    probes.add(key);
    // 保留通道差的符号，只扣除直连测得的采集偏差。
    const corrected = measured.frames - offset.frames;
    if (corrected < 0) invalid(path, "negative calibrated delay");
    frames.push(corrected);
    markerConfidence.push(measured.confidence);
  }
  const stats = summarize(frames);
  const limitMs = { ndShortP0P1: 5, wP0P1: 15 }[root.path] ?? null;
  return {
    calibration: { ...offset, sampleRateHz: rate },
    markerCount: frames.length,
    markerConfidence,
    delay: summarize(frames.map((value) => (value * 1000) / rate)),
    jitter: { p99MinusP50Ms: ((stats.p99 - stats.p50) * 1000) / rate, limitMs },
  };
}

function muteDelay(row, path) {
  const rate = requirePositiveNumber(row.sampleRateHz, `${path}.sampleRateHz`);
  const firstFrame = requireNonNegativeInteger(row.firstFrameMonotonicNs, `${path}.firstFrameMonotonicNs`);
  const alignmentNs = firstFrame - row.requestMonotonicNs;
  if (alignmentNs < 0 || alignmentNs >= 1e9 / rate) invalid(path, "expected first digital frame after request");
  const peaks = samples(row.digitalPeaks, `${path}.digitalPeaks`, Math.ceil(rate * 0.03) + 1);
  if (requireFiniteNumber(row.preMutePeak, `${path}.preMutePeak`) <= MUTE_PEAK)
    invalid(path, "output was already silent");
  // 保留请求到首帧的间隔。取最后一个超限帧之后的静音，避免过零点和短暂回落。
  let firstSilent = 0;
  for (const [index, peak] of peaks.entries()) {
    if (peak < 0) invalid(`${path}.digitalPeaks[${index}]`, "negative absolute peak");
    if (peak > MUTE_PEAK) firstSilent = index + 1;
  }
  if (firstSilent === peaks.length) invalid(path, "no sustained digital output at or below -90 dBFS");
  return alignmentNs / 1e6 + (firstSilent * 1000) / rate;
}

function controls(rows, counts) {
  if (!Array.isArray(rows)) invalid("controlMarkers", "raw controls required");
  const groups = { gain: [], mute: [], query: [], write: [] };
  let lastInput = -1;
  let lastApplied = -1;
  let lastGain;
  for (const [index, value] of rows.entries()) {
    const path = `controlMarkers[${index}]`;
    const row = raw(value, path);
    if (row.controlId !== index + 1) invalid(`${path}.controlId`, "expected consecutive unique IDs starting at 1");
    if (!KINDS.includes(row.kind)) invalid(`${path}.kind`, "unknown control kind");
    const time = (key) => requireNonNegativeInteger(row[key], `${path}.${key}`);
    const start = time(row.kind === "gain" ? "inputMonotonicNs" : "requestMonotonicNs");
    if (row.kind === "mute") {
      groups.mute.push(muteDelay(row, path));
      continue;
    }
    let end;
    if (row.kind === "gain") {
      end = time("outputChangeMonotonicNs");
      const applied = time("appliedMonotonicNs");
      const before = requireFiniteNumber(row.beforeDb, `${path}.beforeDb`);
      const after = requireFiniteNumber(row.afterDb, `${path}.afterDb`);
      if (
        before === after ||
        (lastGain !== undefined && lastGain !== before) ||
        ![before, after].every((v) => Math.abs(v) <= 24 && Math.abs(Math.round(v * 10) - v * 10) < 1e-6)
      )
        invalid(path, "invalid gain transition");
      // 驱动回执和外部包络存在不同的延迟。两者均已到达才可计入下一次独立更改。
      if (start <= lastInput || start < lastApplied || applied < start)
        invalid(path, "gain must wait for previous application");
      lastInput = start;
      lastApplied = Math.max(applied, end);
      lastGain = after;
    } else {
      end = time("acceptedMonotonicNs");
    }
    if (end < start) invalid(path, "control clock moved backwards");
    groups[row.kind].push((end - start) / 1e6);
  }
  return Object.fromEntries(
    KINDS.map((kind) => {
      const values = groups[kind];
      if (values.length !== counts[kind] || values.length < 1 || (kind === "gain" && values.length !== 10000))
        invalid(`controlMarkers.${kind}`, "missing or unexpected control count");
      return [kind, summarize(values)];
    }),
  );
}

export function recomputeT02(evidence) {
  const root = raw(evidence, "evidence");
  if (typeof root.path !== "string" || !Object.hasOwn(PATH_LIMITS_MS, root.path))
    invalid("evidence.path", "unknown T02 path");
  const thresholds = { ...PATH_LIMITS_MS[root.path] };
  const counts = raw(root.expectedCounts, "expectedCounts");
  const measured = physical(root, counts);
  const { delay, jitter } = measured;
  const controlByKind = controls(root.controlMarkers, counts);
  const { gain, mute, query, write } = controlByKind;
  return {
    test: "T02",
    ...(root.mode === "fixture" ? { mode: "fixture" } : {}),
    units: { delay: "milliseconds", control: "milliseconds" },
    ...measured,
    controlByKind,
    thresholds: {
      physical: thresholds,
      gain: { p95: 50, p99: 80 },
      emergencyMuteMax: 30,
      queryP99: 100,
      writeP99: 100,
    },
    pass:
      delay.p95 <= thresholds.p95 &&
      delay.p99 <= thresholds.p99 &&
      delay.max <= thresholds.max &&
      (jitter.limitMs === null || jitter.p99MinusP50Ms <= jitter.limitMs) &&
      gain.p95 <= 50 &&
      gain.p99 <= 80 &&
      mute.max <= 30 &&
      query.p99 <= 100 &&
      write.p99 <= 100,
  };
}
