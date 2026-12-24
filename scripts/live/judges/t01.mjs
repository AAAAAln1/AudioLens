import {
  EvidenceError,
  requireFiniteNumber,
  requireObject,
  requirePositiveNumber,
  requireNonNegativeInteger,
  rejectDerivedFields,
} from "./errors.mjs";
import { summarize } from "./statistics.mjs";
import { detectFaults } from "./faults.mjs";

const LIMITS = Object.freeze({
  p0: { p99: 0.4, p99_9: 0.6 },
  p1: { p99: 0.4, p99_9: 0.6 },
  p2: { p99: 0.4, p99_9: 0.6 },
  p3: { p99: 0.6, p99_9: 0.8 },
  p4: { p99: 0.6, p99_9: 0.8 },
});

function rawRatio(sample, index) {
  const row = requireObject(sample, `samples[${index}]`);
  rejectDerivedFields(row, `samples[${index}]`);
  const start = requireFiniteNumber(row.startMonotonicNs, `samples[${index}].startMonotonicNs`);
  const end = requireFiniteNumber(row.endMonotonicNs, `samples[${index}].endMonotonicNs`);
  const frames = requireNonNegativeInteger(row.frameCount, `samples[${index}].frameCount`);
  const rate = requirePositiveNumber(row.sampleRateHz, `samples[${index}].sampleRateHz`);
  if (start < 0 || end <= start || end > Number.MAX_SAFE_INTEGER)
    throw new EvidenceError("INVALID_EVIDENCE", "invalid callback time interval", `samples[${index}]`);
  const budgetSeconds = frames / rate;
  if (budgetSeconds === 0)
    throw new EvidenceError("INVALID_EVIDENCE", "frameCount cannot be zero for a callback ratio", `samples[${index}]`);
  const elapsedSeconds = (end - start) / 1e9;
  return {
    ratio: elapsedSeconds / budgetSeconds,
    elapsedSeconds,
    budgetSeconds,
    deadlineMiss: elapsedSeconds >= budgetSeconds,
  };
}

const counters = [
  "underflows",
  "overflows",
  "unexpectedSilence",
  "droppedFrames",
  "duplicatedFrames",
  "nonFinite",
  "lostTraceEvents",
  "rtAllocations",
  "rtLockWaits",
  "missedSubmissions",
];
function check(test, path) {
  if (!test) throw new EvidenceError("INVALID_EVIDENCE", "missing or inconsistent callback evidence", path);
}

// 正式格逐秒核对外部监测覆盖，空异常数组不能代替外部记录或线程计数。
function checkCell(root, cell) {
  check(root.mode === "physical" && root.profile === cell.graph && root.cellId === cell.cellId, "cell");
  const seconds = cell.seconds;
  const start = requireNonNegativeInteger(root.startMonotonicNs, "startMonotonicNs");
  const end = requireNonNegativeInteger(root.endMonotonicNs, "endMonotonicNs");
  check(Number.isSafeInteger(seconds) && seconds > 0 && end - start >= seconds * 1e9, "duration");
  const warmup = cell.group === "S" ? 60 : 0;
  check(warmup === 0 || seconds === 660, "S.duration");
  check(Array.isArray(root.continuity) && root.continuity.length >= seconds, "continuity");
  const counts = Object.fromEntries(counters.map((key) => [key, 0]));
  for (const [i, row] of root.continuity.entries()) {
    requireObject(row, `continuity[${i}]`);
    rejectDerivedFields(row, `continuity[${i}]`);
    check(row.second === i && requireNonNegativeInteger(row.externalFrames, "externalFrames") > 0, `continuity[${i}]`);
    for (const key of counters) counts[key] += requireNonNegativeInteger(row[key], `continuity[${i}].${key}`);
  }
  let expected,
    first,
    warmFrames = 0,
    measured = 0;
  const boundary = start + warmup * 1e9;
  for (const [i, s] of root.samples.entries()) {
    check(
      s.sampleRateHz === cell.rate && s.startMonotonicNs >= start && s.endMonotonicNs <= end,
      `samples[${i}].clock`,
    );
    check(typeof s.graphFrame === "string" && /^(0|[1-9]\d{0,19})$/.test(s.graphFrame), `samples[${i}].graphFrame`);
    const offset = BigInt(s.graphFrame);
    check((expected === undefined || offset === expected) && offset <= 0xffffffffffffffffn, `samples[${i}].position`);
    expected = offset + BigInt(s.frameCount);
    if (s.startMonotonicNs < boundary) warmFrames += s.frameCount;
    else {
      first ??= i;
      measured += s.frameCount;
    }
  }
  check(first !== undefined && (!warmup || warmFrames > 0), "warmup");
  check(
    warmFrames + measured >= seconds * cell.rate &&
      measured + root.samples[first].frameCount >= (seconds - warmup) * cell.rate,
    "frames",
  );
  return { first, warmFrames, measured, counts };
}

export function recomputeT01(evidence, cell) {
  const root = requireObject(evidence, "evidence");
  rejectDerivedFields(root, "evidence");
  const profile = String(root.profile ?? "").toLowerCase();
  const limits = LIMITS[profile];
  if (!Object.hasOwn(LIMITS, profile))
    throw new EvidenceError("INVALID_EVIDENCE", "profile must be P0..P4", "evidence.profile");
  if (!Array.isArray(root.samples) || root.samples.length === 0)
    throw new EvidenceError("INVALID_EVIDENCE", "raw callback samples are required", "evidence.samples");
  let previous = -1;
  const computed = root.samples.map((row, i) => {
    const item = rawRatio(row, i);
    check(row.startMonotonicNs >= previous && Number.isSafeInteger(row.sampleRateHz), `samples[${i}].order`);
    previous = row.endMonotonicNs;
    return item;
  });
  const coverage = cell ? checkCell(root, cell) : null;
  const ratios = computed.slice(coverage?.first ?? 0).map((item) => item.ratio);
  const stats = summarize(ratios);
  const discontinuities = root.discontinuities;
  if (!Array.isArray(discontinuities))
    throw new EvidenceError("INVALID_EVIDENCE", "discontinuity evidence is required", "evidence.discontinuities");
  const failures = computed.filter((item) => item.deadlineMiss).length;
  let detectedFaults = [];
  if (root.markerInput !== undefined || root.markerOutput !== undefined) {
    check(root.markerInput && root.markerOutput, "markers");
    detectedFaults = detectFaults(root.markerInput, root.markerOutput, root.markerSampleRateHz ?? 48000);
  }
  const reportedFaultCount = discontinuities.length + detectedFaults.length;
  const pass =
    stats.p99 <= limits.p99 &&
    stats.p99_9 <= limits.p99_9 &&
    stats.max < 1 &&
    failures === 0 &&
    reportedFaultCount === 0 &&
    (!coverage || Object.values(coverage.counts).every((n) => n === 0));
  return {
    test: "T01",
    scope: coverage ? "cell" : "callback-only",
    coverage,
    units: { ratio: "unitless", elapsed: "seconds", frameCount: "frames", clock: "nanoseconds monotonic" },
    statistics: stats,
    deadlineFailures: failures,
    discontinuityCount: reportedFaultCount,
    detectedFaults,
    thresholds: { ...limits, max: 1, deadlineFailures: 0, discontinuityCount: 0 },
    pass,
  };
}
