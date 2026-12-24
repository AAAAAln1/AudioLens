import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLcov, audit } from "../../scripts/live/coverage.mjs";

const raw =
  "TN:\nSF:src\\live.ts\nDA:3,1\nDA:4,0\nLF:2\nLH:1\nBRDA:4,0,0,1\nBRDA:4,0,1,-\nBRF:2\nBRH:1\nend_of_record\n";
test("LCOV 从命中记录计算分母和漏测行，不能用小文件均值抵消大文件遗漏", () => {
  const more = raw.replace("live.ts", "second.ts").replace("DA:4,0\nLF:2", "LF:1");
  const entries = parseLcov(raw + more);
  assert.deepEqual(entries.get("src/live.ts").lines.missed, ["4"]);
  const metrics = audit(entries, ["src/live.ts", "src/second.ts"], { line: 0.95, branch: 0.9 });
  assert.equal(metrics.lines.ratio, 2 / 3);
  assert.equal(metrics.branches.ratio, 1 / 2);
  assert.equal(metrics.lines.within, false);
  assert.equal(metrics.branches.within, false);
  assert.throws(() => audit(entries, ["src/missing.ts"], { line: 0.95, branch: 0.9 }), /遗漏文件/);
});
test("拒绝伪造计数、空输入、重复文件与截断的 LCOV", () => {
  for (const invalid of [
    "",
    raw + raw,
    raw.replace("LH:1", "LH:2"),
    raw.replace("BRH:1", "BRH:2"),
    raw.replace("DA:4", "DA:3"),
    raw.replace("end_of_record", ""),
  ])
    assert.throws(() => parseLcov(invalid));
});
