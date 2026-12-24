import {
  EvidenceError,
  requireFiniteNumber,
  requireObject,
  requireNonNegativeInteger,
  rejectDerivedFields,
} from "./errors.mjs";

export function recomputeT12(evidence, cell) {
  const root = requireObject(evidence, "evidence");
  rejectDerivedFields(root, "evidence");
  const start = requireFiniteNumber(root.startMonotonicNs, "evidence.startMonotonicNs");
  const end = requireFiniteNumber(root.endMonotonicNs, "evidence.endMonotonicNs");
  const expectedFrames = requireNonNegativeInteger(root.expectedFrames, "evidence.expectedFrames");
  const requiredDurationSeconds = requireFiniteNumber(root.requiredDurationSeconds, "evidence.requiredDurationSeconds");
  if (
    cell &&
    (cell.group !== "X" ||
      cell.input !== "loop" ||
      root.mode !== "physical" ||
      root.cellId !== cell.cellId ||
      root.profile !== cell.graph ||
      root.sampleRateHz !== cell.rate ||
      cell.seconds !== requiredDurationSeconds ||
      expectedFrames !== cell.rate * cell.seconds)
  )
    throw new EvidenceError("INVALID_EVIDENCE", "duration, profile or frames differ from frozen matrix", "cell");
  if (requiredDurationSeconds <= 0 || expectedFrames === 0 || start < 0)
    throw new EvidenceError(
      "INVALID_EVIDENCE",
      "required duration must be positive",
      "evidence.requiredDurationSeconds",
    );
  if (end < start) throw new EvidenceError("INVALID_EVIDENCE", "monotonic clock moved backwards", "evidence");
  if (end === start) throw new EvidenceError("INVALID_EVIDENCE", "duration must be positive", "evidence");

  const ranges = root.frameRanges;
  if (ranges !== undefined && root.frameNumbers !== undefined)
    throw new EvidenceError("INVALID_EVIDENCE", "conflicting frame sources", "frameRanges");
  let actualFrames = 0;
  let gaps = 0;
  let duplicates = 0;
  if (Array.isArray(ranges) && ranges.length > 0) {
    let previousEnd = null;
    ranges.forEach((range, index) => {
      const row = requireObject(range, `frameRanges[${index}]`);
      const startFrame = requireNonNegativeInteger(row.startFrame, `frameRanges[${index}].startFrame`);
      const endFrame =
        row.endFrame !== undefined
          ? requireNonNegativeInteger(row.endFrame, `frameRanges[${index}].endFrame`)
          : startFrame + requireNonNegativeInteger(row.frameCount, `frameRanges[${index}].frameCount`);
      if (
        endFrame <= startFrame ||
        !Number.isSafeInteger(endFrame) ||
        (row.frameCount !== undefined && endFrame - startFrame !== row.frameCount)
      )
        throw new EvidenceError("INVALID_EVIDENCE", "frame range must have positive duration", `frameRanges[${index}]`);
      if (previousEnd !== null) {
        if (startFrame < previousEnd) duplicates += previousEnd - startFrame;
        if (startFrame > previousEnd) gaps += startFrame - previousEnd;
      }
      actualFrames += endFrame - startFrame;
      requireNonNegativeInteger(actualFrames, "actualFrames");
      previousEnd = Math.max(previousEnd ?? endFrame, endFrame);
    });
  } else if (
    Array.isArray(root.frameNumbers) &&
    root.frameNumbers.length > 0 &&
    root.frameNumbers.length <= 1_000_000
  ) {
    const normalized = root.frameNumbers.map((frame, index) =>
      requireNonNegativeInteger(frame, `frameNumbers[${index}]`),
    );
    for (let index = 1; index < normalized.length; index += 1) {
      const delta = normalized[index] - normalized[index - 1];
      if (delta <= 0) duplicates += 1;
      if (delta > 1) gaps += delta - 1;
    }
    actualFrames = normalized.length;
  } else {
    throw new EvidenceError("INVALID_EVIDENCE", "raw frame intervals are required", "evidence.frameRanges");
  }
  const durationSeconds = (end - start) / 1e9;
  const pass =
    durationSeconds >= requiredDurationSeconds && actualFrames === expectedFrames && gaps === 0 && duplicates === 0;
  return {
    test: "T12",
    units: { duration: "seconds monotonic", frames: "contiguous frame intervals" },
    durationSeconds,
    requiredDurationSeconds,
    expectedFrames,
    actualFrames,
    gaps,
    duplicates,
    thresholds: { durationSeconds: requiredDurationSeconds, frameDifference: 0, gaps: 0, duplicates: 0 },
    pass,
  };
}
