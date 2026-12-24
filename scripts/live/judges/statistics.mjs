import { EvidenceError, requireFiniteNumber } from "./errors.mjs";

export function nearestRankPercentile(values, percentile) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new EvidenceError("INVALID_EVIDENCE", "percentile requires non-empty raw samples", "samples");
  }
  const sorted = values.map((value, index) => requireFiniteNumber(value, `samples[${index}]`)).sort((a, b) => a - b);
  if (!Number.isFinite(percentile) || percentile < 0 || percentile > 1)
    throw new EvidenceError("INVALID_EVIDENCE", "percentile must be 0..1");
  return sorted[Math.max(0, Math.ceil(percentile * sorted.length) - 1)];
}

export function summarize(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new EvidenceError("INVALID_EVIDENCE", "summary requires non-empty raw samples", "samples");
  }
  const sorted = values.map((value, index) => requireFiniteNumber(value, `samples[${index}]`)).sort((a, b) => a - b);
  const percentile = (fraction) => sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];
  return {
    sampleCount: sorted.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    p99_9: percentile(0.999),
    max: sorted[sorted.length - 1],
  };
}
