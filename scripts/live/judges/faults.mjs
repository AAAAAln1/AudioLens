import { EvidenceError } from "./errors.mjs";

export const FAULT_TYPES = Object.freeze([
  "dropped-block",
  "duplicate-block",
  "channel-swap",
  "clipping",
  "pause-10ms",
  "mute-replacement",
  "truncated-tail",
]);

const EPSILON = 1e-10;

function frameEqual(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => Math.abs(value - right[index]) <= EPSILON)
  );
}

function swappedFrame(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === 2 &&
    right.length === 2 &&
    Math.abs(left[0] - right[1]) <= EPSILON &&
    Math.abs(left[1] - right[0]) <= EPSILON &&
    Math.abs(left[0] - left[1]) > EPSILON
  );
}

function frameIsSilent(frame) {
  return Array.isArray(frame) && frame.every((value) => Math.abs(value) <= EPSILON);
}

function getFrames(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object" && Array.isArray(value.frames)) return value.frames;
  return null;
}

function findMatchingFrame(frames, start, target, limit = 64) {
  const end = Math.min(frames.length, start + limit);
  for (let index = start; index < end; index += 1) if (frameEqual(frames[index], target)) return index;
  return -1;
}

export function detectFaults(input, output, sampleRateHz) {
  const inputFrames = getFrames(input);
  const outputFrames = getFrames(output);
  if (!inputFrames || !outputFrames || inputFrames.length === 0)
    throw new EvidenceError("INVALID_EVIDENCE", "raw input and output frames are required");
  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0)
    throw new EvidenceError("INVALID_EVIDENCE", "sampleRateHz must be positive");
  const channels = inputFrames[0]?.length;
  const valid = (v) => Array.isArray(v) && v.length === channels && v.every(Number.isFinite);
  if (![1, 2].includes(channels) || !inputFrames.every(valid) || !outputFrames.every(valid))
    throw new EvidenceError("INVALID_EVIDENCE", "invalid frame layout or non-finite samples");
  const faults = new Set();
  // 对齐独立标识序列。只计算参考中有声、实测中消失的连续区间。
  const requiredSilentFrames = Math.max(1, Math.round(sampleRateHz * 0.01));
  let silentRun = 0;
  let inputIndex = 0;
  let outputIndex = 0;
  while (inputIndex < inputFrames.length && outputIndex < outputFrames.length) {
    if (frameEqual(inputFrames[inputIndex], outputFrames[outputIndex])) {
      silentRun = 0;
      inputIndex += 1;
      outputIndex += 1;
      continue;
    }
    const inputMatch = findMatchingFrame(inputFrames, inputIndex + 1, outputFrames[outputIndex]);
    if (inputMatch !== -1) {
      faults.add("dropped-block");
      inputIndex = inputMatch;
      continue;
    }
    const outputMatch = findMatchingFrame(outputFrames, outputIndex + 1, inputFrames[inputIndex]);
    if (outputMatch !== -1) {
      faults.add("duplicate-block");
      outputIndex = outputMatch;
      continue;
    }
    if (swappedFrame(inputFrames[inputIndex], outputFrames[outputIndex])) faults.add("channel-swap");
    if (frameIsSilent(outputFrames[outputIndex]) && !frameIsSilent(inputFrames[inputIndex])) {
      faults.add("mute-replacement");
      if (++silentRun >= requiredSilentFrames) faults.add("pause-10ms");
    } else silentRun = 0;
    if (
      inputFrames[inputIndex].some((value) => Math.abs(value) < 1) &&
      outputFrames[outputIndex].some((value) => Math.abs(value) >= 1)
    )
      faults.add("clipping");
    inputIndex += 1;
    outputIndex += 1;
  }

  if (inputIndex < inputFrames.length) faults.add("truncated-tail");
  if (outputIndex < outputFrames.length) faults.add("duplicate-block");
  const timeValues = output?.timestampsNs ?? [];
  if (
    output?.timestampsNs !== undefined &&
    (!Array.isArray(timeValues) || timeValues.length !== outputFrames.length || !timeValues.every(Number.isFinite))
  )
    throw new EvidenceError("INVALID_EVIDENCE", "incomplete frame timestamps");
  for (let index = 1; index < timeValues.length; index += 1) {
    const dt = timeValues[index] - timeValues[index - 1];
    if (dt <= 0) throw new EvidenceError("INVALID_EVIDENCE", "frame clock moved backwards");
    if (dt - 1e9 / sampleRateHz >= 10e6 - 1) faults.add("pause-10ms");
  }
  return [...faults];
}
