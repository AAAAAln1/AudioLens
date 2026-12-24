import {
  EvidenceError,
  requireFiniteNumber,
  requireObject,
  requirePositiveNumber,
  rejectDerivedFields,
} from "./errors.mjs";

const FIXTURE_VERSION = "live-6.3-fixture-v1";

export function recomputeT14(evidence) {
  const root = requireObject(evidence, "evidence");
  rejectDerivedFields(root, "evidence");
  if (root.fixture !== true)
    throw new EvidenceError(
      "INVALID_EVIDENCE",
      "T14 self-test evidence must be explicitly marked fixture",
      "evidence.fixture",
    );
  if (root.version !== FIXTURE_VERSION)
    throw new EvidenceError("INVALID_EVIDENCE", "unsupported or old fixture version", "evidence.version");
  if (root.exitCode !== 0)
    throw new EvidenceError("INVALID_EVIDENCE", "fixture process exit code must be zero", "evidence.exitCode");
  const expectedSampleRateHz = requirePositiveNumber(root.sampleRateHz ?? 48000, "evidence.sampleRateHz");
  if (!Array.isArray(root.records) || root.records.length === 0)
    throw new EvidenceError("INVALID_EVIDENCE", "records are required", "evidence.records");
  const ids = new Set();
  const computed = root.records.map((record, index) => {
    const row = requireObject(record, `records[${index}]`);
    rejectDerivedFields(row, `records[${index}]`);
    if (typeof row.id !== "string" || row.id.length === 0)
      throw new EvidenceError("INVALID_EVIDENCE", "record id is required", `records[${index}].id`);
    if (ids.has(row.id)) throw new EvidenceError("INVALID_EVIDENCE", "duplicate record id", `records[${index}].id`);
    ids.add(row.id);
    if (!Array.isArray(row.rawFiles) || row.rawFiles.length === 0)
      throw new EvidenceError("INVALID_EVIDENCE", "raw source files are required", `records[${index}].rawFiles`);
    if (!Array.isArray(row.rawSamples) || row.rawSamples.length === 0)
      throw new EvidenceError("INVALID_EVIDENCE", "raw samples are required", `records[${index}].rawSamples`);
    if (row.rawSamples.some((sample) => sample === null || typeof sample !== "object" || Array.isArray(sample))) {
      throw new EvidenceError("INVALID_EVIDENCE", "raw sample must be an object", `records[${index}].rawSamples`);
    }
    const sampleCount = row.rawSamples.reduce((count) => {
      return count + 1;
    }, 0);
    if (Object.hasOwn(row, "sampleCount"))
      throw new EvidenceError(
        "INVALID_EVIDENCE",
        "sampleCount must be computed by the judge",
        `records[${index}].sampleCount`,
      );
    if (Object.hasOwn(row, "average") || Object.hasOwn(row, "mean"))
      throw new EvidenceError("INVALID_EVIDENCE", "raw samples cannot be replaced by an average", `records[${index}]`);
    const durationSeconds = requireFiniteNumber(row.durationSeconds, `records[${index}].durationSeconds`);
    if (durationSeconds <= 0)
      throw new EvidenceError(
        "INVALID_EVIDENCE",
        "record duration must be positive",
        `records[${index}].durationSeconds`,
      );
    const sampleRateHz = requirePositiveNumber(row.sampleRateHz, `records[${index}].sampleRateHz`);
    if (sampleRateHz !== expectedSampleRateHz)
      throw new EvidenceError(
        "INVALID_EVIDENCE",
        "record sample rate does not match fixture",
        `records[${index}].sampleRateHz`,
      );
    if (row.roundId === undefined || row.roundId === "")
      throw new EvidenceError("INVALID_EVIDENCE", "round id is required", `records[${index}].roundId`);
    if (row.sourceVersion !== FIXTURE_VERSION)
      throw new EvidenceError(
        "INVALID_EVIDENCE",
        "record source version is stale or invalid",
        `records[${index}].sourceVersion`,
      );
    if (row.expectedSampleCount !== undefined && row.expectedSampleCount !== sampleCount)
      throw new EvidenceError(
        "INVALID_EVIDENCE",
        "sample count does not match raw samples",
        `records[${index}].expectedSampleCount`,
      );
    return { id: row.id, roundId: row.roundId, durationSeconds, sampleRateHz, sampleCount };
  });
  const roundIds = new Set(computed.map((row) => row.roundId));
  if (roundIds.size !== computed.length)
    throw new EvidenceError(
      "INVALID_EVIDENCE",
      "records from different cells cannot share a round id",
      "evidence.records",
    );
  return {
    test: "T14",
    fixture: true,
    units: { sampleCount: "raw samples" },
    records: computed,
    pass: computed.length > 0,
  };
}
