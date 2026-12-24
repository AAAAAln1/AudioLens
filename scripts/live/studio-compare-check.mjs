import assert from "node:assert/strict";

export const schema = "audiolens-studio-compare.v1";
export const fixture = "tests/fixtures/input/classroom.wav";
export const fixtureHash = "02f6fc9f0b6a42618f8da87d0c36dc6a59b8e7f596b61bfb1677ad077340e17d";
export const order = Array.from({ length: 10 }, (_, i) => (i % 2 ? "candidate" : "baseline"));

function positive(value) {
  assert.ok(Number.isSafeInteger(value) && value > 0, "invalid counter");
  return value;
}

// Windows libuv hrtime 与 Stopwatch 均来自系统 QPC。保留查询前后边界，拒绝仅有结束时快照的记录。
function measure(row) {
  const { startNs, endNs, pid, trace } = row;
  positive(pid);
  positive(row.heapUsedBytes);
  assert.match(startNs, /^\d+$/);
  assert.match(endNs, /^\d+$/);
  const start = BigInt(startNs);
  const end = BigInt(endNs);
  const elapsedNs = positive(Number(end - start));
  const frequency = positive(row.frequency);
  const ns = (ticks) => (BigInt(positive(ticks)) * 1000000000n) / BigInt(frequency);
  let last = 0n;
  let maxGapNs = 0;
  let inside = 0;
  let peakBytes = 0;
  assert.ok(trace.length >= 4, "insufficient samples");
  for (const [before, after, bytes] of trace) {
    const from = ns(before);
    const to = ns(after);
    assert.ok(from > last && to >= from, "unordered QPC");
    if (!last) assert.ok(to <= start, "missing opening bound");
    else maxGapNs = Math.max(maxGapNs, Number(to - last));
    if (from >= start && to <= end) inside++;
    peakBytes = Math.max(peakBytes, positive(bytes));
    last = to;
  }
  assert.ok(ns(trace.at(-1)[0]) >= end && inside >= 2, "insufficient render coverage");
  return { elapsedNs, peakBytes, inside, maxGapNs };
}

function summarize(values) {
  const times = values.map((x) => x.elapsedNs).sort((a, b) => a - b);
  return { medianNs: times[2], peakBytes: Math.max(...values.map((x) => x.peakBytes)) };
}

// 不使用已写入的汇总值；五轮取耗时中位数、私有提交全局最大值。整数交叉乘法避免边界舍入。
export function compare(raw) {
  assert.equal(raw.schema, schema);
  assert.equal(raw.rows.length, 10);
  const metrics = raw.rows.map((row, index) => {
    assert.equal(row.side, order[index]);
    assert.equal(row.index, index);
    assert.equal(row.exitCode, 0);
    assert.equal(row.samplerExitCode, 0);
    assert.equal(row.fixtureHash, fixtureHash);
    for (const key of ["inputHash", "paramsHash", "outputHash"]) {
      assert.match(row[key], /^[a-f0-9]{64}$/);
      assert.equal(row[key], raw.rows[0][key], `${key} mismatch at ${index}`);
    }
    if (index) assert.ok(BigInt(row.startNs) > BigInt(raw.rows[index - 1].endNs), "overlap");
    return measure(row);
  });
  const baseline = summarize(metrics.filter((_, i) => i % 2 === 0));
  const candidate = summarize(metrics.filter((_, i) => i % 2 === 1));
  const bound = (key) => ({
    increaseRatio: (candidate[key] - baseline[key]) / baseline[key],
    withinLimit: BigInt(candidate[key]) * 10n <= BigInt(baseline[key]) * 11n,
  });
  const time = bound("medianNs");
  const memory = bound("peakBytes");
  return { metrics, baseline, candidate, time, memory, withinLimits: time.withinLimit && memory.withinLimit };
}
