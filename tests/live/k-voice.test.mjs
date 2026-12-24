import test from "node:test";
import assert from "node:assert/strict";
import {
  vowels,
  vowel,
  limits,
  measure,
  pitchError,
  decay,
  check,
  outcome,
} from "../../scripts/live/k-voice-judge.mjs";

for (const rate of [44100, 48000, 96000]) {
  test(`untreated vowel and shifted pitch controls ${rate}`, () => {
    for (const fixture of vowels) {
      for (const factor of [0.75, 0.9, 1, 1.1, 1.35]) {
        const target = { ...fixture, f1: fixture.f1 * factor, f2: fixture.f2 * factor };
        const measured = measure(vowel(rate, target), rate, true);
        assert.ok(Math.abs(measured.f1 / target.f1 - 1) < 0.02, `${fixture.id} ${factor}: ${measured.f1}`);
        assert.ok(Math.abs(measured.f2 / target.f2 - 1) < 0.02, `${fixture.id} ${factor}: ${measured.f2}`);
      }
      for (const semitones of [-12, -4, 0, 4, 12]) {
        const f0 = fixture.f0 * 2 ** (semitones / 12);
        const shifted = measure(vowel(rate, { ...fixture, f0 }), rate, false);
        assert.ok(shifted.f0 && pitchError(shifted, f0) < 3);
        assert.ok(Math.abs(pitchError(shifted, fixture.f0) - Math.abs(semitones * 100)) < 3);
      }
    }
  });
  test(`decaying sinusoid ${rate}`, () => {
    const pcm = Float32Array.from(
      { length: rate },
      (_, i) => Math.sin((2 * Math.PI * 997 * i) / rate) * 10 ** ((-6 * i) / rate),
    );
    assert.ok(Math.abs(decay(pcm, pcm, rate).rt60 - 0.5) < 0.005);
  });
}
test("silence cannot supply measurements", () => {
  const zero = new Float32Array(48000);
  const m = measure(zero, 48000, true);
  assert.equal(pitchError(m, 120), null);
  assert.equal(m.f1, null);
  assert.equal(m.f2, null);
  assert.equal(decay(zero, zero, 48000).rt60, null);
});
test("inclusive thresholds, unavailable data and retained failures", () => {
  const row = { checks: {}, failures: [], blocked: [] };
  for (const [key, value] of Object.entries(limits)) check(row, key, -value, value);
  assert.equal(outcome([row]).status, "DIAGNOSTIC");
  check(row, "unknown", null, 0.08);
  assert.equal(outcome([row]).exitCode, 2);
  check(row, "drift", 20.1, limits.driftCents);
  assert.equal(outcome([row]).exitCode, 1);
  assert.deepEqual(row.failures, ["drift"]);
});
