import assert from "node:assert/strict";
import test from "node:test";
import { selectPeriod, verifyShortPeriod } from "../../scripts/live/native-route.mjs";

const inputId = "a".repeat(64);
const outputId = "b".repeat(64);
const request = { short: true, inputId, outputId };

function endpoint(id, kind, minimum, channels) {
  const mix = { rate: 48000, channels, bits: 32, float32: true, blockAlign: channels * 4, channelMask: null };
  return {
    id,
    kind,
    roles: ["console"],
    reasonCode: null,
    probe: {
      supported: true,
      mix,
      current: { format: { ...mix }, frames: 480 },
      currentError: null,
      periods: { minimum, default: 480, maximum: 960, fundamental: 1 },
    },
  };
}

const devices = () => [endpoint(inputId, "audioinput", 120, 1), endpoint(outputId, "audiooutput", 240, 2)];
const opened = {
  state: "running",
  emergency: false,
  mode: "monitor",
  inputId,
  outputId,
  inputRate: 48000,
  rate: 48000,
  inputChannels: 1,
  callbacks: 2,
  levels: Array.from({ length: 3 }, () => [0, 0, 0, 0]),
  inputPeriodFrames: 240,
  periodFrames: 240,
  bufferFrames: 480,
};

test("short periods require explicit opt-in, not automatic routing", () => {
  assert.deepEqual(selectPeriod({}), { short: false });
  assert.deepEqual(selectPeriod({ short: false }), { short: false });
  for (const patch of [
    { short: 1 },
    { short: null },
    { inputId: outputId },
    { inputId: null },
    { outputId: "default" },
  ])
    assert.throws(() => selectPeriod({ ...request, ...patch }, devices()), { code: "INVALID_PARAM" });
  const [input, output] = devices();
  assert.throws(() => selectPeriod(request, [input, input, output]), { code: "INVALID_PARAM" });
  assert.throws(() => selectPeriod(request, [{ ...input, kind: output.kind }, output]), { code: "INVALID_PARAM" });
  assert.throws(() => selectPeriod(request, [input, { ...output, id: "c".repeat(64) }]), { code: "DEVICE_LOST" });
});

test("plan uses both minima, not current periods, and does not change devices", () => {
  const list = devices();
  assert.deepEqual(selectPeriod(request, list), {
    ...request,
    rate: 48000,
    inputMinimumFrames: 120,
    outputMinimumFrames: 240,
  });
  assert.deepEqual(list, devices());
});

test("reject failed probes, unsupported formats and stale current data on either end", () => {
  for (const index of [0, 1]) {
    const list = devices();
    const device = list[index];
    const { probe } = device;
    device.reasonCode = "DEVICE_BUSY";
    assert.throws(() => selectPeriod(request, list), { code: "DEVICE_BUSY" });
    device.reasonCode = null;
    probe.currentError = "DEVICE_LOST";
    assert.throws(() => selectPeriod(request, list), { code: "DEVICE_LOST" });
    probe.currentError = null;
    for (const patch of [
      { current: null },
      { supported: 1 },
      { current: { frames: 480, format: { ...probe.mix, rate: 44100 } } },
      { periods: { ...probe.periods, fundamental: 0 } },
      { periods: { ...probe.periods, maximum: 200 } },
      ...[0, -1, 241, 1.5, "120", NaN].map((minimum) => ({ periods: { ...probe.periods, minimum } })),
    ]) {
      device.probe = { ...probe, ...patch };
      assert.throws(() => selectPeriod(request, list), { code: "UNSUPPORTED" });
    }
    for (const change of [{ rate: 96000 }, { channels: 3 }, { bits: 16 }, { float32: false }, { blockAlign: 1 }]) {
      const mix = { ...probe.mix, ...change };
      device.probe = { ...probe, mix, current: { frames: 480, format: mix } };
      assert.throws(() => selectPeriod(request, list), { code: "UNSUPPORTED" });
    }
  }
});

test("actual periods at 5 ms qualify independently; a successful preflight cannot mask longer periods", () => {
  const plan = selectPeriod(request, devices());
  assert.equal(verifyShortPeriod(plan), false);
  assert.equal(verifyShortPeriod(opened), true);
  assert.equal(verifyShortPeriod({ ...opened, bufferFrames: 240 }), true);
  for (const key of ["inputPeriodFrames", "periodFrames"]) {
    for (const frames of [undefined, 0, -1, 241, 240.1, "240", Infinity])
      assert.equal(verifyShortPeriod({ ...plan, ...opened, [key]: frames }), false);
  }
});

test("stale or malformed capture, fallback and impossible buffer evidence never qualify", () => {
  assert.equal(verifyShortPeriod(null), false);
  for (const patch of [
    { state: "idle" },
    { mode: "silence", inputId: null },
    { inputId: outputId },
    { outputId: "default" },
    { inputChannels: 0 },
    { inputRate: 44100 },
    { rate: 96000 },
    { emergency: true },
    { callbacks: 0 },
    { fallback: true },
    { reasonCode: "DEVICE_LOST" },
    { levels: null },
    { levels: undefined },
    { levels: [[0, 0, NaN, 0], ...opened.levels.slice(1)] },
    ...[undefined, 0, 239, 480.5, 48001].map((bufferFrames) => ({ bufferFrames })),
  ])
    assert.equal(verifyShortPeriod({ ...opened, ...patch }), false);
});
