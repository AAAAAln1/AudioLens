import test from "node:test";
import assert from "node:assert/strict";
import { aggregateCoverage, makeReport, parseCoverageExport } from "../../scripts/live/rust-coverage.mjs";

test("parses LLVM line and branch summaries only for native sources", () => {
  const payload = {
    data: [
      {
        files: [
          {
            filename: "F:/trae_comp/AudioLens/native/dsp/src/lib.rs",
            summary: { lines: { count: 10, covered: 10 }, branches: { count: 4, covered: 4 } },
          },
          {
            filename: "F:/trae_comp/AudioLens/src/App.vue",
            summary: { lines: { count: 100, covered: 100 }, branches: { count: 1, covered: 1 } },
          },
          {
            filename: "F:/trae_comp/AudioLens/native/dsp/tests/filter.rs",
            summary: { lines: { count: 20, covered: 20 }, branches: { count: 2, covered: 2 } },
          },
        ],
      },
    ],
  };
  const files = parseCoverageExport(payload, "F:/trae_comp/AudioLens/native");
  assert.equal(files.length, 1);
  assert.deepEqual(files[0].lines, { count: 10, covered: 10 });
  assert.deepEqual(files[0].branches, { count: 4, covered: 4 });
});

test("aggregates duplicate source summaries without losing branch totals", () => {
  const coverage = aggregateCoverage([
    { file: "native/a.rs", lines: { count: 8, covered: 6 }, branches: { count: 2, covered: 1 } },
    { file: "native/a.rs", lines: { count: 4, covered: 4 }, branches: { count: 4, covered: 4 } },
    { file: "native/b.rs", lines: { count: 2, covered: 1 }, branches: null },
  ]);
  assert.deepEqual(coverage.lines, { count: 14, covered: 11 });
  assert.deepEqual(coverage.branches, { count: 6, covered: 5 });
  assert.equal(coverage.files.length, 2);
});

test("blocks when llvm-cov has no branch summary", () => {
  const report = makeReport({
    runId: "rust-coverage-fixture",
    commands: [],
    packages: ["fixture"],
    binaries: ["fixture.exe"],
    coverage: {
      files: [{ file: "native/lib.rs", lines: { count: 20, covered: 20 }, branches: null }],
      lines: { count: 20, covered: 20 },
      branches: null,
    },
    toolVersions: { llvm: "fixture" },
  });
  assert.equal(report.status, "BLOCKED");
  assert.match(report.blockedReasons.join(" "), /分支覆盖/);
});

test("fails below the frozen T13 thresholds", () => {
  const report = makeReport({
    runId: "rust-coverage-fixture",
    commands: [],
    packages: ["fixture"],
    binaries: ["fixture.exe"],
    coverage: { files: [], lines: { count: 100, covered: 94 }, branches: { count: 100, covered: 90 } },
    toolVersions: { llvm: "fixture" },
  });
  assert.equal(report.status, "FAIL");
  assert.equal(report.totals.lines.ratio, 0.94);
  assert.equal(report.totals.branches.ratio, 0.9);
});
