import test from "node:test";
import assert from "node:assert/strict";
import { fixture, levels, measure, evaluate, targets, bands } from "../../scripts/live/k-listening-judge.mjs";

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);
const six = 20 * Math.log10(2);
test("1 kHz normalization removes uniform gain; cut and boost use opposite signs", () => {
  const windows = { 1000: [0, 1, 1], 2500: [1, 2, 1], 150: [2, 3, 1] };
  const dry = [1, 1, 1, 1, 1, 1],
    wet = [2, 2, 4, 4, 1, 1];
  close(measure(dry, wet, windows, "pop").primaryDb, six);
  close(measure(dry, wet, windows, "vocal").primaryDb, six);
  close(
    measure(
      dry,
      dry.map((x) => x * 3),
      windows,
      "pop",
    ).primaryDb,
    0,
  );
});
test("recover orthogonal mid and side energies from a single stereo mix", () => {
  const windows = { 1000: [0, 1, 1], dialogue: [1, 2, 1], background: [1, 2, -1], side: [1, 2, -1] };
  const dry = [1, 1, 3, 1],
    wet = [1, 1, 10, 6];
  close(measure(dry, wet, windows, "film").primaryDb, six);
  close(measure(dry, wet, windows, "concert").primaryDb, six);
});
test("night is change in level gap, not absolute makeup gain", () => {
  const windows = { 1000: [0, 1, 1], quiet: [1, 2, 1], explosion: [2, 3, 1] };
  const dry = [1, 1, 1, 1, 8, 8];
  close(measure(dry, [2, 2, 2, 2, 4, 4], windows, "night").primaryDb, 2 * six);
  close(
    measure(
      dry,
      dry.map((x) => x * 2),
      windows,
      "night",
    ).primaryDb,
    0,
  );
});
test("reject silent, non-finite, truncated and non-identical P0", () => {
  const windows = { 1000: [0, 1, 1] };
  assert.throws(() => levels([0, 0], windows));
  assert.throws(() => levels([1, 1, NaN], windows));
  assert.throws(() => measure([1, 1], [1], windows, "flat"));
  assert.throws(() => measure([1, 1], [1, 0.999999], windows, "flat"), /channel=1/);
  assert.equal(measure([1, 1], [1, 1], windows, "flat").identicalSamples, 2);
});
test("all nine minima are inclusive, adjacent order strict and missing data rejected", () => {
  for (const [id, min] of Object.entries({
    pop: 1,
    electronic: 3,
    concert: 1,
    vocal: 2,
    film: 2,
    night: 4,
    lesson: 2,
    game: 2,
    rest: 1,
  })) {
    assert.equal(targets[id][2], min);
    assert.deepEqual(evaluate(id, "standard", min, min - 1).failures, []);
    assert.deepEqual(evaluate(id, "standard", min - 0.1, min - 1).failures, ["minimumDb"]);
    assert.deepEqual(evaluate(id, "strong", min, min).failures, ["strictOrder"]);
    assert.deepEqual(evaluate(id, "standard", min).failures, ["missingPrevious"]);
    assert.deepEqual(evaluate(id, "light", min - 0.1).failures, ["night", "lesson"].includes(id) ? ["minimumDb"] : []);
  }
  assert.throws(() => evaluate("film", "standard", NaN, 1));
});
test("fixture has equal input band RMS, matched dialogue/background and fixed dynamic gap", () => {
  for (const rate of [44100, 48000, 96000]) {
    const { pcm, windows } = fixture(rate);
    const { dbfs } = levels(pcm, windows);
    for (const name of [...Object.keys(bands), "dialogue", "background", "quiet"]) close(dbfs[name], -54);
    close(dbfs.explosion - dbfs.quiet, 32);
    for (const [a, b] of Object.values(targets)) assert.ok(windows[a] && windows[b]);
  }
});
