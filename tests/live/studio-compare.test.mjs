import assert from "node:assert/strict";
import test from "node:test";
import { compare } from "../../scripts/live/studio-compare-check.mjs";

function fixture() {
  return {
    schema: "audiolens-studio-compare.v1",
    rows: [100, 110, 90, 109, 150, 120, 80, 100, 101, 111].map((elapsed, index) => {
      const origin = (index + 1) * 10000;
      return {
        index,
        side: index % 2 ? "candidate" : "baseline",
        pid: index + 1,
        exitCode: 0,
        samplerExitCode: 0,
        heapUsedBytes: 1000000 + index,
        fixtureHash: "02f6fc9f0b6a42618f8da87d0c36dc6a59b8e7f596b61bfb1677ad077340e17d",
        inputHash: "a".repeat(64),
        paramsHash: "b".repeat(64),
        outputHash: "c".repeat(64),
        startNs: String(origin * 100),
        endNs: String((origin + elapsed) * 100),
        frequency: 10000000,
        trace: [
          [origin - 10, origin - 9, 100],
          [origin + 1, origin + 2, index === 3 ? 1100 : 1000],
          [origin + 70, origin + 72, 900],
          [origin + elapsed + 1, origin + elapsed + 3, 100],
        ],
      };
    }),
  };
}

test("v1: inclusive +10% on independent medians and worst private commit, not heap or end sample", () => {
  const result = compare(fixture());
  assert.deepEqual(result.baseline, { medianNs: 10000, peakBytes: 1000 });
  assert.deepEqual(result.candidate, { medianNs: 11000, peakBytes: 1100 });
  assert.equal(result.metrics[0].inside, 2);
  assert.equal(result.withinLimits, true);
});

test("v1: one nanosecond or one byte over is a failure", () => {
  const time = fixture();
  time.rows[1].endNs = "2011001";
  assert.equal(compare(time).withinLimits, false);
  const memory = fixture();
  memory.rows[9].trace[2][2] = 1101;
  assert.equal(compare(memory).withinLimits, false);
});

test("v1: reject incomplete, mismatched or unbounded evidence", () => {
  for (const alter of [
    (raw) => (raw.schema = "v2"),
    (raw) => raw.rows.pop(),
    (_, row) => (row.index = 0),
    (_, row) => (row.side = "baseline"),
    (_, row) => (row.exitCode = 1),
    (_, row) => (row.samplerExitCode = null),
    (_, row) => (row.outputHash = "d".repeat(64)),
    (_, row) => (row.paramsHash = "e".repeat(64)),
    (_, row) => (row.fixtureHash = "f".repeat(64)),
    (_, row) => (row.trace[1][2] = 0),
    (_, row) => (row.startNs = row.endNs),
    (_, row) => (row.frequency = 0),
    (_, row) => (row.trace[0][1] = 20001),
    (_, row) => (row.trace[3][0] = 20109),
    (_, row) => row.trace.splice(1, 2),
    (_, row) => row.trace.reverse(),
  ]) {
    const raw = fixture();
    alter(raw, raw.rows[1]);
    assert.throws(() => compare(raw));
  }
});
